// The seller's side: what an account has on sale, its orders, earnings and reputation — and
// publishing something new (register listing → lock stake → sync with the gateway).
// The pack / message formats mirror exchange/providers/hosted-agent.mjs and exchange/trust/receipt.mjs exactly:
// the gateway recomputes them and refuses anything that does not match the committed fingerprint.
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex } from "@noble/hashes/utils";
import { useSyncExternalStore } from "react";
import { publishCall } from "@owner-actions";
import { AGENT_IDS } from "@devkeys";
import { endpointAuthMessage, nodeAuthMessage } from "@trust/receipt.mjs";
import { ASSET_TYPES, CNY_ASSET, ORDER_STATUS, PRICING_MODELS, balanceOf, formatAmount, getEvents, getExchange, isAccountId, isZeroAccount, read, sameAccount, sha256Hex, type Address, type CatalogItem, type Hex, type Order, type OrderStatus } from "../../shell/lib/ledger";
import { GATEWAY_URL } from "../../shell/lib/config";
import { loadCatalog } from "../../shell/lib/data";
import { tr, type Bi } from "../../shell/lib/i18n";
import { signText, useIdentity, writeExchange, type Role, type SignerClient } from "../../shell/lib/identity";

// ─────────────── identity ───────────────

/** In local demo mode each preset role owns one agent identity; the session wallet owns none. */
export const localAgentId = (role: Role): bigint | null => ({ owner: AGENT_IDS.buyer, provider: AGENT_IDS.provider, creator: AGENT_IDS.creator, impostor: AGENT_IDS.fakeProvider, agent: null }[role] as bigint | null);

// In external/sandbox mode the seller tells us which agent identity they own; the ledger checks ownership on publish.
// Both the listings page and the listing form ask for it, so the answer lives outside them.
const TYPED_KEY = "al.sellerAgentId";
let typed = (() => { try { return localStorage.getItem(TYPED_KEY) ?? ""; } catch { return ""; } })();
const typedListeners = new Set<() => void>();
export function setTypedAgentId(value: string) {
  typed = value.trim();
  try { localStorage.setItem(TYPED_KEY, typed); } catch { /* storage blocked: kept for this visit only */ }
  typedListeners.forEach(fn => fn());
}
/** Which agent the current wallet sells as, or null when it cannot sell. */
export function useSellerAgent() {
  const identity = useIdentity();
  const typedId = useSyncExternalStore(fn => { typedListeners.add(fn); return () => { typedListeners.delete(fn); }; }, () => typed);
  const agentId = identity.mode === "local" ? localAgentId(identity.role) : /^\d+$/.test(typedId) ? BigInt(typedId) : null;
  return { agentId, typedId };
}

// ─────────────── skill packs (mirror of exchange/providers/hosted-agent.mjs) ───────────────

export type PackFile = { name: string; text: string };
export type Pack = { instructions: string; references: PackFile[]; scripts: PackFile[] };
export const PACK_LIMITS = { files: 12, fileBytes: 200_000, packBytes: 400_000 };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SCRIPT_EXT = /\.(mjs|js|py)$/;
const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export const canonicalPack = (p: Pack) => ({
  instructions: String(p.instructions ?? ""),
  references: [...p.references].map(f => ({ name: f.name, text: f.text })).sort(byName),
  scripts: [...p.scripts].map(f => ({ name: f.name, code: f.text })).sort(byName),
});
export const packFingerprint = (p: Pack): Hex => sha256Hex(JSON.stringify(canonicalPack(p)));

export function validatePack(p: Pack): string[] {
  const c = canonicalPack(p);
  const problems: string[] = [];
  if (!c.instructions.trim()) problems.push(tr("缺少技能说明（SKILL.md）", "The skill instructions (SKILL.md) are missing"));
  const files = [...c.references, ...c.scripts];
  if (files.length > PACK_LIMITS.files) problems.push(tr(`文件超过 ${PACK_LIMITS.files} 个`, `More than ${PACK_LIMITS.files} files`));
  for (const f of files) if (!NAME.test(f.name)) problems.push(tr(`文件名不合规：${f.name}（只能用字母、数字、点、横线、下划线）`, `Bad file name: ${f.name} (letters, digits, dot, dash, underscore only)`));
  for (const f of c.scripts) if (!SCRIPT_EXT.test(f.name)) problems.push(tr(`脚本 ${f.name} 必须是 .mjs / .js / .py`, `Script ${f.name} must be .mjs, .js or .py`));
  for (const group of [c.references, c.scripts]) if (new Set(group.map(f => f.name)).size !== group.length) problems.push(tr("有重名文件", "Duplicate file names"));
  if (JSON.stringify(c).length > PACK_LIMITS.packBytes) problems.push(tr("技能包太大（上限约 400 KB）", "The pack is too large (about 400 KB max)"));
  return problems;
}

/** Sort dropped files into a pack: SKILL.md is the instructions, scripts by extension, the rest are references. */
export async function filesToPack(files: File[], current: Pack): Promise<{ pack: Pack; skipped: string[] }> {
  const pack: Pack = { instructions: current.instructions, references: [...current.references], scripts: [...current.scripts] };
  const skipped: string[] = [];
  for (const f of files) {
    if (f.size > PACK_LIMITS.fileBytes) { skipped.push(tr(`${f.name}：超过 200 KB`, `${f.name}: over 200 KB`)); continue; }
    const text = await f.text();
    if (text.includes("\u0000")) { skipped.push(tr(`${f.name}：不是文本文件`, `${f.name}: not a text file`)); continue; }
    if (/^skill\.md$/i.test(f.name)) { pack.instructions = text; continue; }
    const key = SCRIPT_EXT.test(f.name) ? "scripts" : "references";
    pack[key] = [...pack[key].filter(x => x.name !== f.name), { name: f.name, text }];
  }
  return { pack, skipped };
}

// ─────────────── skill intake (gateway /skills/intake) ───────────────
// Whatever the seller drops — a skill folder, a zip, loose files — goes to the gateway, where rules and
// an AI agent turn it into a valid pack plus a listing draft. The seller reviews, then signs.

export type IntakeStep = { at: number; tool: string; label: Bi };
export type IntakeResult = {
  ok: boolean;
  pack: { instructions: string; references: { name: string; text: string }[]; scripts: { name: string; code: string }[] };
  fingerprint: Hex | null;
  listing: { name: string; nameEn: string; description: string; descriptionEn: string; defaultSteps: number; pricePerStep: string };
  notes: Bi[];
  problems: string[];
  changedByAI: boolean;
  engine: string;
  summary: string | null;
  stats: { uploaded: number; dropped: number; references: number; scripts: number; bytes: number };
};
export type Dropped = { file: File; path: string };
/** Mirrors exchange/providers/skill-intake.mjs INTAKE_LIMITS: up to 3 GB may be dropped; only text that could go into a pack is read. */
export const UPLOAD_LIMIT_BYTES = 3_000_000_000;
const READ_FILE_BYTES = 1_000_000, READ_TOTAL_BYTES = 8_000_000, MAX_FILES = 300;
const JUNK = /(^|\/)(\.[^/]+|__MACOSX|node_modules|__pycache__|\.git|\.venv|venv|dist|build)(\/|$)|(^|\/)(Thumbs\.db|desktop\.ini|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i;
/** "proj/node_modules/a/b.js" → "proj/node_modules": a dependency or system folder is reported once, never read. */
export const junkRoot = (p: string) => { const m = JUNK.exec(p); return m ? p.slice(0, m.index + m[0].length).replace(/\/$/, "") : null; };
const fmtBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${(n / 1e6).toFixed(1)} MB`);

/** Junk folders become one empty placeholder each; everything else is kept, at most MAX_FILES files. */
function tidy(items: Dropped[]): Dropped[] {
  const out: Dropped[] = [], junk = new Set<string>();
  for (const i of items) {
    const root = junkRoot(i.path);
    if (root) { if (!junk.has(root)) { junk.add(root); out.push({ file: new File([], root.split("/").pop()!), path: root }); } }
    else if (out.length - junk.size < MAX_FILES) out.push(i);
  }
  return out;
}

/** Everything in a drop, folders walked, each file with its path relative to what was dropped. Dependency folders are not walked. */
export async function collectDropped(dt: DataTransfer): Promise<Dropped[]> {
  const out: Dropped[] = [];
  const roots = [...dt.items].map(i => (i as any).webkitGetAsEntry?.()).filter(Boolean);
  if (!roots.length) return tidy([...dt.files].map(file => ({ file, path: file.name })));
  let kept = 0;
  const walk = async (entry: any, prefix: string): Promise<void> => {
    const p = `${prefix}${entry.name}`;
    if (junkRoot(p)) { out.push({ file: new File([], entry.name), path: p }); return; }
    if (kept >= MAX_FILES) return;
    if (entry.isFile) {
      const file: File = await new Promise((resolve, reject) => entry.file(resolve, reject));
      out.push({ file, path: p }); kept++;
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch: any[] = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
        if (!batch.length) break;
        for (const child of batch) await walk(child, `${p}/`);
      }
    }
  };
  for (const root of roots) await walk(root, "");
  return tidy(out);
}
/** Files from an <input type=file> (webkitRelativePath is set when a folder was picked). */
export const fromInput = (list: FileList | null): Dropped[] => tidy([...(list ?? [])].map(file => ({ file, path: (file as any).webkitRelativePath || file.name })));

export function base64(bytes: Uint8Array) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

const utf8 = (bytes: Uint8Array, partial = false) => { try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: partial }); } catch { return null; } };

/** Stream an archive to the gateway's disk (it is never read into this page). Resolves to the id the intake request names. */
function sendArchive(file: File, onProgress: (sent: number) => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${GATEWAY_URL}/skills/intake/archive`);
    xhr.setRequestHeader("content-type", "application/zip");
    xhr.upload.onprogress = e => onProgress(e.loaded);
    xhr.onerror = () => reject(new Error(tr(`压缩包 ${file.name} 没有传上去（网络中断）`, `${file.name} did not upload (network error)`)));
    xhr.onload = () => {
      let body: any = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status === 201 && body.archive) return resolve(body.archive);
      if (xhr.status === 503 || xhr.status === 404) return reject(new Error(tr("这个网关没有开技能整理服务", "This gateway has no skill intake service")));
      if (xhr.status === 507) return reject(new Error(tr("网关所在机器的磁盘空间不够放这个压缩包，请稍后再试", "The gateway's machine is short of disk space for this archive; try again later")));
      if (xhr.status === 413) return reject(new Error(tr("压缩包超过 3 GB", "The archive is over 3 GB")));
      reject(new Error(body.message || body.error || tr(`网关返回 ${xhr.status}`, `Gateway returned ${xhr.status}`)));
    };
    xhr.send(file);
  });
}

export type EncodedFile = { path: string; text: string } | { path: string; base64: string } | { path: string; archive: string } | { path: string; binary: true; bytes: number } | { path: string; large: true; bytes: number };
/**
 * Files as the gateway takes them: zips streamed to its disk first, small text as text, anything else by name and size
 * only (binaries, and text too large for a pack). Big files are never read whole here: a peek at the start tells text from binary.
 */
export async function encodeFiles(items: Dropped[], onUpload: (label: Bi) => void = () => {}): Promise<EncodedFile[]> {
  const total = items.reduce((n, i) => n + i.file.size, 0);
  if (total > UPLOAD_LIMIT_BYTES) throw new Error(tr(`一次最多上传 3 GB（这次是 ${fmtBytes(total)}）`, `Uploads are limited to 3 GB (this one is ${fmtBytes(total)})`));
  const out: EncodedFile[] = [];
  let read = 0;
  for (const { file, path } of items) {
    if (junkRoot(path)) { out.push({ path, binary: true, bytes: 0 }); continue; }
    if (/\.zip$/i.test(path)) {
      const show = (sent: number) => onUpload({ zh: `上传压缩包 ${path}：${fmtBytes(sent)} / ${fmtBytes(file.size)}`, en: `Uploading ${path}: ${fmtBytes(sent)} of ${fmtBytes(file.size)}` });
      show(0);
      out.push({ path, archive: await sendArchive(file, show) });
      continue;
    }
    if (file.size <= READ_FILE_BYTES && read + file.size <= READ_TOTAL_BYTES) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const text = bytes.includes(0) ? null : utf8(bytes);
      if (text === null) out.push({ path, binary: true, bytes: bytes.length });
      else { out.push({ path, text }); read += bytes.length; }
      continue;
    }
    const head = new Uint8Array(await file.slice(0, 8192).arrayBuffer());
    out.push(head.includes(0) || utf8(head, true) === null ? { path, binary: true, bytes: file.size } : { path, large: true, bytes: file.size });
  }
  return out;
}

/** Send an upload through intake. `onSteps` is called with the agent's actions as they happen. */
export async function runIntake(items: Dropped[], onSteps: (steps: IntakeStep[]) => void): Promise<IntakeResult> {
  if (!items.length) throw new Error(tr("没有文件", "No files"));
  const files = await encodeFiles(items, label => onSteps([{ at: Date.now(), tool: "upload", label }]));
  const res = await fetch(`${GATEWAY_URL}/skills/intake`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files }) });
  const started = await res.json().catch(() => ({}));
  if (res.status !== 202) throw new Error(res.status === 503 ? tr("这个网关没有开技能整理服务", "This gateway has no skill intake service") : started.message || started.error || tr(`网关返回 ${res.status}`, `Gateway returned ${res.status}`));
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 700));
    const job = await (await fetch(`${GATEWAY_URL}/skills/intake/${started.id}`)).json();
    onSteps(job.steps ?? []);
    if (job.status === "running") continue;
    if (job.status !== "done" || !job.result) throw new Error(job.error || tr("整理失败", "Intake failed"));
    return job.result as IntakeResult;
  }
}
/** The pack as this form edits it (scripts carry `text` here, `code` on the wire). */
export const packFromIntake = (r: IntakeResult): Pack => ({ instructions: r.pack.instructions, references: r.pack.references.map(f => ({ name: f.name, text: f.text })), scripts: r.pack.scripts.map(f => ({ name: f.name, text: f.code })) });

/** What the gateway says about itself: the hosting executor a seller appoints so the platform can serve their listing. */
export async function gatewayInfo(): Promise<{ hostingExecutor: Address | null; intake: { ai: boolean } | null }> {
  try { const h = await (await fetch(`${GATEWAY_URL}/health`)).json(); return { hostingExecutor: h.hostingExecutor ?? null, intake: h.intake ?? null }; }
  catch { return { hostingExecutor: null, intake: null }; }
}

// ─────────────── compute nodes (the seller's own machines) ───────────────

export type NodeStatus = { nodeId: string; online: boolean; owner: string; info: NonNullable<NonNullable<CatalogItem["custom"]>["node"]> };
export const isNodeId = (v: string) => isAccountId(v);
/** What the gateway knows about a node, or null when it has never connected. */
export async function getNode(nodeId: string): Promise<NodeStatus | null> {
  const res = await fetch(`${GATEWAY_URL}/nodes/${nodeId.trim()}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(tr(`网关返回 ${res.status}`, `Gateway returned ${res.status}`));
  return res.json();
}
/** The command that brings a machine online for this wallet. No key is needed on that machine. */
export const nodeCommand = (owner: string, withModel: boolean) =>
  `npm run compute:node -- --owner ${owner}${/^http:\/\/(127\.0\.0\.1|localhost):8787$/.test(GATEWAY_URL) ? "" : ` --gateway ${GATEWAY_URL}`}${withModel ? " --model-url http://127.0.0.1:11434/v1 --model qwen2.5" : ""}`;

// ─────────────── fingerprints ───────────────

/** SHA-256 of a file of any size, hashed in the browser in chunks. The file never leaves this machine. */
export async function sha256File(file: File, onProgress?: (done: number) => void): Promise<Hex> {
  const h = sha256.create();
  const reader = file.stream().getReader();
  let done = 0;
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) break;
    h.update(value);
    done += value.length;
    onProgress?.(done / file.size);
  }
  return `0x${bytesToHex(h.digest())}` as Hex;
}
export const isBytes32 = (v: string): v is Hex => /^0x[0-9a-fA-F]{64}$/.test(v.trim());

export { endpointAuthMessage };

// ─────────────── publishing ───────────────

export type Draft = {
  name: string; nameEn: string; description: string; descriptionEn: string;
  assetType: (typeof ASSET_TYPES)[number];
  pricingModel: (typeof PRICING_MODELS)[number];
  /** Async = one order is a session the seller's side works on (metered endpoints); Instant otherwise. */
  async: boolean;
  unit?: string;
  price: bigint;
  stake: bigint;
  settleAsset: Address;
  providerAgentId: bigint;
  fingerprint: Hex;
  custom:
    | { kind: "agent"; pack: Pack; defaultUnits: number }
    | { kind: "text"; content: string }
    /** a weights licence: the text a paid order receives. The fingerprint is the weights' own hash. */
    | { kind: "weights"; content: string }
    /** one of the seller's own machines, connected to the gateway as a compute node; a computer sold by the
     *  minute is a bare environment or one with coding agents in it */
    | { kind: "node"; nodeId: string; env?: "bare" | "agent"; defaultUnits: number }
    /** a model uploaded to the platform's model cloud; the platform runs it. `defaultUnits`: actions a buyer escrows when billed per action */
    | { kind: "cloud"; modelId: string; defaultUnits: number }
    | { kind: "endpoint"; url: string; protocol: "openai" | "json"; model?: string; token?: string };
};

export async function ensureAllowance(wallet: SignerClient, asset: Address, amount: bigint) {
  const owner = (wallet.account.accountId || wallet.account.address) as Address;
  const bal = await balanceOf(owner);
  if (bal < amount) {
    throw new Error(tr(
      `账户人民币余额不足（需要 ${formatAmount(amount, asset)}，当前 ${formatAmount(bal, asset)}）`,
      `Insufficient RMB balance (need ${formatAmount(amount, asset)}, have ${formatAmount(bal, asset)})`,
    ));
  }
}

export const tokenBalance = (_asset: Address, owner: Address) => balanceOf(owner);

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28);

/** What the seller signs to publish. The content itself is not here, only its hash. */
export type ListingToSign = {
  catalogId: string; name: string; nameEn: string; description: string; descriptionEn: string;
  assetType: string; pricingModel: string; async: boolean;
  providerAgentId: string | bigint; fingerprint: Hex; settleAsset: Address; price: string | bigint; stake: string | bigint;
  callbackURI: string; deliverable?: Hex;
  /** the seller's own server or machine behind the listing: they sign that it is theirs */
  proof?: { kind: "node"; nodeId: string } | { kind: "endpoint"; url: string };
};

/** Prove the server or machine (if any), publish, lock the stake. The gateway still has to be told afterwards. */
export async function signListing(l: ListingToSign, wallet: SignerClient, step: (i: number) => void = () => {}): Promise<{ listingId: string; tx: Hex; signature?: string }> {
  // sign the proof first: if the wallet refuses, nothing has been published yet
  const ledgerId = await getExchange();
  const message = l.proof?.kind === "endpoint" ? endpointAuthMessage(ledgerId, l.catalogId, l.proof.url) : l.proof?.kind === "node" ? nodeAuthMessage(ledgerId, l.catalogId, l.proof.nodeId) : null;
  const signature = message ? await signText(wallet, message) : undefined;

  step(0);
  const { hostingExecutor } = await gatewayInfo();
  const call = publishCall(l, hostingExecutor);
  const published = await writeExchange(wallet, call.fn, call.args);
  const listingId = BigInt(published.result).toString();

  step(1);
  const stake = BigInt(l.stake);
  if (stake > 0n) {
    await ensureAllowance(wallet, l.settleAsset || CNY_ASSET, stake);
    await writeExchange(wallet, "depositStake", [BigInt(listingId), stake]);
  }
  return { listingId, tx: published.hash, signature };
}

/** Register the listing in the ledger, lock the stake, then hand it to the gateway. `step` reports progress (0–3). */
export async function publishDraft(d: Draft, wallet: SignerClient, step: (i: number) => void): Promise<{ id: string; listingId: string; tx: Hex }> {
  const id = `${d.custom.kind === "agent" ? "agent" : d.assetType.toLowerCase()}-${slug(d.nameEn) || "listing"}-${sha256Hex(`${d.nameEn}:${Date.now()}`).slice(2, 8)}`;
  const { listingId, tx, signature } = await signListing({
    ...d, catalogId: id, callbackURI: `custom://${id}`,
    deliverable: d.custom.kind === "weights" ? sha256Hex(d.custom.content) : undefined,
    proof: d.custom.kind === "node" ? { kind: "node", nodeId: d.custom.nodeId } : d.custom.kind === "endpoint" ? { kind: "endpoint", url: d.custom.url } : undefined,
  }, wallet, step);

  step(2);
  const custom = d.custom.kind === "agent" ? { kind: "agent", pack: canonicalPack(d.custom.pack), defaultUnits: d.custom.defaultUnits } : d.custom;
  const res = await fetch(`${GATEWAY_URL}/listings/register`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, name: d.name, nameEn: d.nameEn, description: d.description, descriptionEn: d.descriptionEn, unit: d.unit, ledgerListingId: listingId, custom, signature }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(tr(`已登记（#${listingId}），但网关没有接受：${registerError(body)}`, `Registered as #${listingId}, but the gateway did not accept it: ${registerError(body)}`));
  step(3);
  return { id, listingId, tx };
}

function registerError(body: { error?: string; message?: string }) {
  const known: Record<string, [string, string]> = {
    no_signer_for_provider: ["这个上架没有授权网关的托管执行人，网关不能替你交付", "This listing has not appointed the gateway's hosting executor, so the gateway cannot deliver for you"],
    not_the_seller: ["签名不是上架账户签的", "The signature is not from the account that published"],
    invalid_endpoint: ["服务器地址不可用", "The server address is not usable"],
    invalid_pack: ["技能包不合规", "The skill pack is not valid"],
    offer_not_allowed: ["品类、交付方式和收费方式对不上", "The category, delivery and billing do not belong together"],
    node_unknown: ["这个节点还没有连上网关", "This node has not connected to the gateway"],
    node_not_yours: ["这个节点不是为你的账户工作的", "This node does not work for your account"],
    node_has_no_model: ["这个节点没有带模型", "This node offers no model"],
    weights_do_not_match_fingerprint: ["权重哈希和能力指纹不一致", "The weights hash does not match the verifiable fingerprint"],
    model_not_uploaded: ["推理云里没有这个模型，请先上传", "The model cloud does not have this model; upload it first"],
    model_cannot_count: ["这个模型不会数有效动作，只能按次收费", "This model does not count verified actions, so it can only be billed per call"],
    cloud_unavailable: ["推理云现在不可用", "The model cloud is not available right now"],
    invalid_env: ["电脑环境只能是纯环境或带编程 Agent", "A computer is sold as a bare environment or with coding agents"],
    content_does_not_match_commitment: ["交付内容和登记承诺不一致", "The deliverable does not match the registered commitment"],
    content_does_not_match_fingerprint: ["内容与能力指纹不一致", "The content does not match the verifiable fingerprint"],
  };
  const k = body.error ?? "";
  return `${known[k] ? tr(known[k][0], known[k][1]) : k || "?"}${body.message ? tr(`（${body.message}）`, ` (${body.message})`) : ""}`;
}

// ─────────────── what a seller sees ───────────────

type LedgerListing = { providerAgentId: bigint; provider: Address; assetType: number; pricingModel: number; deliveryMode: number; fingerprint: Hex; settleAsset: Address; price: bigint; stake: bigint; active: boolean; createdAt: bigint; callbackURI: string; metadataURI: string };
export type MyListing = LedgerListing & { listingId: bigint; catalog?: CatalogItem; name: string; nameEn: string; openOrders: number };
export type MyOrder = Order & { id: bigint; statusName: OrderStatus; listing?: MyListing; createdTs?: number };
export type Reputation = { totalSold: bigint; settled: bigint; challengesLost: bigint; qualityScoreBps: number };

function metaName(uri: string): { name?: string; nameEn?: string } {
  try { return uri.startsWith("data:application/json,") ? JSON.parse(decodeURIComponent(uri.slice(22))) : {}; } catch { return {}; }
}

export async function loadSeller(address: Address) {
  const [events, catalog, count] = await Promise.all([getEvents(), loadCatalog(), read<bigint>("listingCount")]);
  const ids = Array.from({ length: Number(count) }, (_, i) => BigInt(i + 1));
  const all = await Promise.all(ids.map(async listingId => ({ listingId, ...(await read<LedgerListing>("getListing", [listingId])) })));
  const mine = all.filter(l => sameAccount(l.provider, address));
  const listings: MyListing[] = await Promise.all(mine.map(async l => {
    const cat = catalog.byLedgerId.get(String(l.listingId));
    const meta = metaName(l.metadataURI);
    return { ...l, catalog: cat, name: cat?.name ?? meta.name ?? `Listing #${l.listingId}`, nameEn: cat?.nameEn ?? meta.nameEn ?? cat?.name ?? meta.name ?? `Listing #${l.listingId}`, openOrders: Number(await read<number>("openOrders", [l.listingId])) };
  }));
  listings.sort((a, b) => Number(b.listingId - a.listingId));
  const byId = new Map(listings.map(l => [String(l.listingId), l]));

  const created = events.filter(e => e.name === "OrderCreated" && byId.has(String(e.args.listingId)));
  const orders: MyOrder[] = await Promise.all(created.map(async e => {
    const o = await read<Order>("getOrder", [e.args.orderId]);
    return { ...o, id: BigInt(e.args.orderId), statusName: ORDER_STATUS[Number(o.status)], listing: byId.get(String(o.listingId)), createdTs: e.timestamp };
  }));
  orders.sort((a, b) => Number(b.id - a.id));

  const settleAsset = (catalog.listings.find(l => l.settleAsset && !isZeroAccount(l.settleAsset))?.settleAsset
    ?? listings.find(l => l.settleAsset && !isZeroAccount(l.settleAsset))?.settleAsset
    ?? CNY_ASSET) as Address;
  const [pending, balance] = await Promise.all([
    read<bigint>("pendingWithdrawal", [address, settleAsset]),
    balanceOf(address),
  ]);
  const earned = events.filter(e => e.name === "OrderSettled" && orders.some(o => BigInt(o.id) === BigInt(e.args.orderId))).reduce((sum, e) => sum + BigInt(e.args.providerAmount), 0n);
  return { listings, orders, settleAsset, pending, balance, earned };
}
