#!/usr/bin/env node
// AgentLand Exchange zero-dependency client for external AI agents: Claude Code, Codex, any MCP host, or scripts.
//
//   node agentland.mjs init --gateway <url>   create this agent's Ed25519 session identity; says what to send its owner
//   node agentland.mjs status [orderId]       identity, CNY budget card and balance; or one order (finishes it if ours)
//   node agentland.mjs search [words] [--category Model]
//   node agentland.mjs ask <listing> <question>  ask the shop's reception agent (free) whether it fits the job
//   node agentland.mjs quote <listing> [--input <json|text>] [--units <n>]
//   node agentland.mjs buy <listing> [--input <json|text>] [--units <n>] [--max-price <yuan>]
//   node agentland.mjs mcp                    serve the same tools as an MCP server on stdio
//
// Zero npm dependencies: uses Node.js >= 18 built-in RFC 8032 Ed25519 + SHA-256 (`node:crypto`).
// Every command prints JSON on stdout; progress goes to stderr. AGENTLAND_LANG=zh switches messages to Chinese.
// The session secret key stays in $AGENTLAND_HOME/agent-key.json (default ~/.agentland, mode 0600).
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

export const VERSION = "0.2.0";
export const ZERO_ACCOUNT = "al_0000000000000000000000000000000000000000";
export const CNY_ASSET = "CNY";
export const DEFAULT_LEDGER_ID = "agentland-alipay-v1";
export const CATEGORIES = ["Skill", "Model", "Compute", "Data", "Physical"];
const STATUS = ["Funded", "Accepted", "Rejected", "Delivered", "Settled", "Refunded", "Challenged", "Slashed"];

// ─────────────── built-in RFC 8032 Ed25519 + SHA-256 (zero npm dependencies) ───────────────

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ACCOUNT_RE = /^al_[0-9a-f]{40}$/i;
const SIG_RE = /^ed25519:([0-9a-f]{64}):([0-9a-f]{128})$/i;

const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
const isAccountId = v => ACCOUNT_RE.test(String(v ?? "").trim());

function sha256Bytes(input) {
  return createHash("sha256").update(typeof input === "string" ? Buffer.from(input, "utf8") : input).digest();
}

function sha256Hex(input) {
  return `0x${sha256Bytes(input).toString("hex")}`;
}

function canonicalValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = canonicalValue(value[key]);
    }
    return out;
  }
  return String(value);
}

function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

function hashPayload(value) {
  return sha256Hex(canonicalJson(value));
}

function requestHashFor(listingId, buyerAgentId, input, nonce = null) {
  return hashPayload({ listingId: String(listingId), buyerAgentId: String(buyerAgentId), input: input ?? null, nonce: nonce ?? null });
}

function generateSecretKey() {
  return `0x${randomBytes(32).toString("hex")}`;
}

function accountFromKey(secretKeyHex) {
  const secretKey = String(secretKeyHex ?? "").trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(secretKey)) throw new Error("Invalid Ed25519 secret key");
  const privKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(secretKey.slice(2), "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const pubDer = createPublicKey(privKey).export({ format: "der", type: "spki" });
  const pubBytes = pubDer.subarray(-32);
  const publicKey = pubBytes.toString("hex");
  const accountId = `al_${sha256Bytes(pubBytes).toString("hex").slice(0, 40)}`;
  return {
    accountId,
    address: accountId,
    publicKey,
    secretKey,
    async signMessage(input) {
      const msg = typeof input === "string" ? input : input?.message;
      const sigHex = cryptoSign(null, Buffer.from(String(msg ?? ""), "utf8"), privKey).toString("hex");
      return `ed25519:${publicKey}:${sigHex}`;
    },
  };
}

function recoverSigner(message, signature) {
  const m = SIG_RE.exec(String(signature ?? "").trim());
  if (!m) return null;
  try {
    const pubBytes = Buffer.from(m[1].toLowerCase(), "hex");
    const sigBytes = Buffer.from(m[2].toLowerCase(), "hex");
    const pubKey = createPublicKey({
      key: Buffer.concat([SPKI_ED25519_PREFIX, pubBytes]),
      format: "der",
      type: "spki",
    });
    if (!cryptoVerify(null, Buffer.from(String(message), "utf8"), pubKey, sigBytes)) return null;
    return `al_${sha256Bytes(pubBytes).toString("hex").slice(0, 40)}`;
  } catch {
    return null;
  }
}

function deserializeReceipt(receipt) {
  return {
    ...receipt,
    orderId: BigInt(receipt.orderId),
    listingId: BigInt(receipt.listingId),
    providerAgentId: BigInt(receipt.providerAgentId),
    unitsUsed: Number(receipt.unitsUsed),
    issuedAt: BigInt(receipt.issuedAt),
  };
}

function receiptMessage(ledgerId, receipt) {
  const normalized = {
    orderId: BigInt(receipt.orderId).toString(),
    listingId: BigInt(receipt.listingId).toString(),
    providerAgentId: BigInt(receipt.providerAgentId).toString(),
    fingerprint: String(receipt.fingerprint).toLowerCase(),
    requestHash: String(receipt.requestHash).toLowerCase(),
    outputHash: String(receipt.outputHash).toLowerCase(),
    unitsUsed: Number(receipt.unitsUsed),
    issuedAt: BigInt(receipt.issuedAt).toString(),
  };
  return `AgentLand-Receipt-v1\n${canonicalJson({ ledgerId: String(ledgerId || DEFAULT_LEDGER_ID).toLowerCase(), ...normalized })}`;
}

function recoverReceiptSigner(ledgerId, receipt, signature) {
  return recoverSigner(receiptMessage(ledgerId, receipt), signature);
}

const taskAuthMessage = (ledgerId, orderId) => `agentland-task:${String(ledgerId || DEFAULT_LEDGER_ID).toLowerCase()}:${orderId}`;

function txMessage({ ledgerId = DEFAULT_LEDGER_ID, scope = "exchange", fn, args = [], nonce }) {
  return `AgentLand-Ledger-Tx-v1\n${canonicalJson({ ledgerId: String(ledgerId).toLowerCase(), scope, fn, args, nonce: String(nonce) })}`;
}

// ── BigInt-safe JSON wire encoding (matches exchange/ledger/client.mjs) ──────
function encodeWire(value) {
  if (typeof value === "bigint") return { __bigint: value.toString() };
  if (Array.isArray(value)) return value.map(encodeWire);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeWire(v);
    return out;
  }
  return value;
}

function decodeWire(value) {
  if (Array.isArray(value)) return value.map(decodeWire);
  if (value && typeof value === "object") {
    if (Object.keys(value).length === 1 && typeof value.__bigint === "string") return BigInt(value.__bigint);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeWire(v);
    return out;
  }
  return value;
}

// ── CNY / 6-decimal micro-yuan formatting ────────────────────────────────────
function formatUnits(value, decimals = 6) {
  const n = BigInt(value ?? 0);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

function parseUnits(value, decimals = 6) {
  const text = String(value ?? "0").trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) throw new Error(`Invalid decimal amount: ${text}`);
  const neg = text.startsWith("-");
  const [whole, frac = ""] = (neg ? text.slice(1) : text).split(".");
  if (frac.length > decimals) throw new Error(`Too many decimal places (max ${decimals}): ${text}`);
  const scaled = BigInt(whole) * (10n ** BigInt(decimals)) + BigInt(frac.padEnd(decimals, "0") || "0");
  return neg ? -scaled : scaled;
}

function formatCny(value, decimals = 6) {
  const raw = formatUnits(BigInt(value ?? 0), decimals);
  const neg = raw.startsWith("-");
  const unsigned = neg ? raw.slice(1) : raw;
  const [whole, frac = ""] = unsigned.split(".");
  const trimmed = frac.replace(/0+$/, "");
  const shown = trimmed.length <= 2 ? trimmed.padEnd(2, "0") : trimmed;
  return `${neg ? "-" : ""}¥${whole}.${shown}`;
}

function parseRmbInput(raw, decimals = 6) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const fenMatch = s.match(/^(-?\d+(?:\.\d+)?)\s*(?:分|fen)$/i);
  if (fenMatch) return parseUnits(fenMatch[1], Math.max(0, decimals - 2));
  const cleaned = s.replace(/^[¥￥]\s*/, "").replace(/\s*(?:元|块|cny|rmb)$/i, "").trim();
  return parseUnits(cleaned, decimals);
}

const alipayFenUnits = raw => {
  const v = BigInt(raw ?? 0);
  if (v <= 0n) return 0n;
  const rounded = ((v + 9_999n) / 10_000n) * 10_000n;
  return rounded < 10_000n ? 10_000n : rounded;
};

// ─────────────── language, errors ───────────────

const lang = () => {
  const pick = String(process.env.AGENTLAND_LANG || process.env.LC_ALL || process.env.LANG || "");
  return /^zh/i.test(pick) ? "zh" : "en";
};
const t = (zh, en) => (lang() === "zh" ? zh : en);

/** An expected failure: a code an agent can act on, a sentence for its owner, and usually what to do next. */
export class Stop extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); }
}

const REVERTS = {
  NoMandate: ["这个会话身份还没有预授权额度卡", "this session identity has no pre-auth budget mandate"],
  MandateMissing: ["这个会话身份还没有预授权额度卡", "this session identity has no pre-auth budget mandate"],
  MandateRevoked: ["预算授权已被主人撤销", "the budget mandate has been revoked"],
  MandateExpired: ["预算授权已过期", "the budget mandate has expired"],
  PerOrderLimitExceeded: ["超出单笔免密上限", "it is over the per-order cap"],
  DailyBudgetExceeded: ["超出今天的额度", "it is over today's budget"],
  TotalBudgetExceeded: ["超出总预算", "it is over the total budget"],
  AssetTypeNotAllowed: ["授权里没有开放这个品类", "the mandate does not allow this category"],
  AssetMismatch: ["授权的结算币种和这个商品不一样", "the mandate currency does not match this listing"],
  InsufficientBalance: ["人民币托管余额不足，请先通过支付宝充值", "insufficient RMB escrow balance; top up via Alipay first"],
  ListingInactive: ["商品已下架", "the listing is paused"],
  InsufficientStake: ["卖家保证金不足，暂停接单", "the seller's guarantee deposit is too low to take orders"],
  DailyListingLimit: ["这个商品今天的接单数已满", "the listing has reached its daily order limit"],
  DailyLimitReached: ["这个商品今天的接单数已满", "the listing has reached its daily order limit"],
  DuplicateRequest: ["同一个请求已经付过款了，换一个 nonce 再买", "this exact request was already paid for; buy again with another nonce"],
  ReviewClosed: ["审核窗口已关闭，不能再申诉", "the review window has closed"],
  InvalidStatus: ["订单当前的状态不允许这样做", "the order's current state does not allow this"],
  NotBuyer: ["只有买方能做这件事", "only the buyer can do this"],
  SelfOrder: ["只有这个 Agent 的主人，或主人授权的账户，才能用它自己上架的东西", "only this agent's owner, or an authorized account, can order its own listing"],
};

function explain(error) {
  if (error instanceof Stop) return error;
  const code = error?.code ?? error?.errorName ?? null;
  if (code && REVERTS[code]) {
    const words = REVERTS[code];
    return new Stop("ledger_rejected", t(`托管台账拒绝：${words[0]}（${code}）`, `The escrow ledger refused: ${words[1]} (${code})`), { reason: code });
  }
  const text = String(error?.message || error);
  const found = Object.keys(REVERTS).find(k => text.includes(k));
  if (found) {
    const words = REVERTS[found];
    return new Stop("ledger_rejected", t(`托管台账拒绝：${words[0]}（${found}）`, `The escrow ledger refused: ${words[1]} (${found})`), { reason: found });
  }
  return new Stop("failed", text.split("\n")[0]);
}

// ─────────────── key file on disk ───────────────

export const homeDir = () => process.env.AGENTLAND_HOME || path.join(os.homedir(), ".agentland");
export const walletFile = () => path.join(homeDir(), "agent-key.json");

function loadState() {
  try { return JSON.parse(readFileSync(walletFile(), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw new Stop("bad_key_file", t(`读不了 ${walletFile()}：${error.message}`, `Cannot read ${walletFile()}: ${error.message}`)); }
}

function saveState(state) {
  mkdirSync(homeDir(), { recursive: true, mode: 0o700 });
  const file = walletFile(), tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  chmodSync(file, 0o600);
}

// ─────────────── gateway & ledger HTTP client ───────────────

const clean = url => String(url ?? "").trim().replace(/\/+$/, "");
const resolveNonce = nonce => (nonce !== undefined && nonce !== null && String(nonce) !== "" ? String(nonce) : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`);

const headerOf = (headers, name) => {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name) ?? headers.get(name.toLowerCase()) ?? null;
  const target = name.toLowerCase();
  const key = Object.keys(headers).find(k => k.toLowerCase() === target);
  return key ? headers[key] : null;
};

function decodeBase64UrlJson(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const normalized = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
    const pad = (4 - (normalized.length % 4)) % 4;
    const text = Buffer.from(normalized + "=".repeat(pad), "base64").toString("utf8").trim();
    if (!text.startsWith("{")) return null;
    const obj = JSON.parse(text);
    return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
  } catch {
    return null;
  }
}

async function getJson(url, init = {}) {
  let res;
  try { res = await fetch(url, init); }
  catch (error) { throw new Stop("gateway_unreachable", t(`连不上 ${url}：${error.cause?.code ?? error.message}`, `Cannot reach ${url}: ${error.cause?.code ?? error.message}`)); }
  return { status: res.status, ok: res.ok, headers: res.headers ?? null, body: await res.json().catch(() => ({})) };
}
const postJson = (url, body, headers = {}) => getJson(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

async function connectInfo(gw) {
  const [r, h, ls] = await Promise.all([
    getJson(`${gw}/connect`),
    getJson(`${gw}/health`).catch(() => ({ ok: false, body: {} })),
    getJson(`${gw}/ledger/status`).catch(() => ({ ok: false, body: {} })),
  ]);
  const hasLedger = Boolean(ls.ok && ls.body?.ledgerId);
  if (r.ok && (r.body?.ledgerId || r.body?.exchange || r.body?.rail === "alipay")) {
    return {
      network: r.body.network ?? "alipay",
      ledgerId: r.body.ledgerId ?? r.body.exchange ?? ls.body?.ledgerId ?? DEFAULT_LEDGER_ID,
      siteUrl: r.body.siteUrl ?? "",
      rail: "alipay",
      currency: CNY_ASSET,
      alipay: r.body.alipay ?? h.body?.alipay ?? null,
      hasLedger,
    };
  }
  const alipayGw = h.ok && (h.body?.rail === "alipay" || h.body?.currency === CNY_ASSET || Boolean(h.body?.alipay?.configured || h.body?.alipay?.mock));
  if (!h.ok || (!alipayGw && !hasLedger)) {
    throw new Stop("not_a_gateway", t(`${gw} 不是 AgentLand 网关`, `${gw} is not an AgentLand gateway`));
  }
  return {
    network: h.body?.network ?? "alipay",
    ledgerId: h.body?.ledgerId ?? ls.body?.ledgerId ?? DEFAULT_LEDGER_ID,
    siteUrl: h.body?.siteUrl ?? "",
    rail: "alipay",
    currency: CNY_ASSET,
    alipay: h.body?.alipay ?? null,
    hasLedger,
  };
}

function makeContext(gw, info, state) {
  const keyHex = state?.secretKey ?? null;
  const account = keyHex ? accountFromKey(keyHex) : null;
  const ledgerId = info.ledgerId || DEFAULT_LEDGER_ID;
  return {
    gw,
    info,
    state,
    account,
    alipay: true,
    hasLedger: Boolean(info.hasLedger),
    ledgerId,
    exchange: ledgerId,
    key: `${info.network}:${ledgerId.toLowerCase()}`,
  };
}

export async function open({ gateway, wallet = true } = {}) {
  const state = loadState();
  const gw = clean(gateway || process.env.AGENTLAND_GATEWAY || state?.gateway);
  if (!gw || (wallet && !state?.secretKey)) {
    throw new Stop("not_set_up", t("还没有接入。先运行：node agentland.mjs init --gateway <网关地址>", "Not set up yet. First run: node agentland.mjs init --gateway <gateway URL>"));
  }
  return makeContext(gw, await connectInfo(gw), state);
}

async function ledgerRead(ctx, fn, args = []) {
  if (!ctx.hasLedger) throw new Stop("ledger_unavailable", t("网关未开启托管台账接口", "Gateway ledger API is unavailable"));
  const r = await postJson(`${ctx.gw}/ledger/read`, encodeWire({ fn, args }));
  if (!r.ok) {
    const err = new Error(r.body?.message || r.body?.error || `Ledger read failed (${r.status})`);
    err.code = r.body?.code || r.body?.error;
    throw explain(err);
  }
  return decodeWire(r.body).result;
}

async function ledgerBalance(ctx, accountId) {
  if (!ctx.hasLedger) return 0n;
  const r = await getJson(`${ctx.gw}/ledger/balance/${encodeURIComponent(accountId)}`);
  if (!r.ok) return 0n;
  return BigInt(decodeWire(r.body).balance ?? 0n);
}

async function ledgerSend(ctx, fn, args = []) {
  if (!ctx.hasLedger) throw new Stop("ledger_unavailable", t("网关未开启托管台账接口", "Gateway ledger API is unavailable"));
  if (!ctx.account) throw new Stop("not_set_up", t("缺少会话密钥，请先运行 init", "No session identity; run init first"));
  const wireArgs = encodeWire(args);
  const nonce = `${Date.now()}_${randomBytes(6).toString("hex")}`;
  const msg = txMessage({ ledgerId: ctx.ledgerId, scope: "exchange", fn, args: wireArgs, nonce });
  const signature = await ctx.account.signMessage({ message: msg });
  const r = await postJson(`${ctx.gw}/ledger/tx`, { actor: ctx.account.accountId, fn, args: wireArgs, nonce, signature });
  if (!r.ok) {
    const err = new Error(r.body?.message || r.body?.error || `${fn} failed (${r.status})`);
    err.code = r.body?.code || r.body?.error;
    throw explain(err);
  }
  const decoded = decodeWire(r.body);
  return { result: decoded.result, tx: { call: fn, hash: decoded.txHash } };
}

const iso = seconds => (Number(seconds) > 0 ? new Date(Number(seconds) * 1000).toISOString() : null);
const authorizeLink = ctx => (ctx.info.siteUrl && ctx.account ? `${clean(ctx.info.siteUrl)}/#/dev/authorize/${ctx.account.accountId.toLowerCase()}` : null);

// ─────────────── identity & budget discovery ───────────────

const netOf = ctx => ((ctx.state.networks ??= {})[ctx.key] ??= { agentId: null, orders: [] });

export async function agentIdOf(ctx) {
  const forced = String(process.env.AGENTLAND_AGENT_ID ?? "").trim();
  if (forced) {
    if (!/^\d{1,30}$/.test(forced)) throw new Stop("bad_agent_id", t("AGENTLAND_AGENT_ID 要是数字", "AGENTLAND_AGENT_ID must be a number"));
    return BigInt(forced);
  }
  if (!ctx.hasLedger || !ctx.account) return null;
  const r = await getJson(`${ctx.gw}/ledger/events?fromSeq=0&scope=exchange&eventName=MandateSet`);
  if (!r.ok) return null;
  const matches = (r.body?.events ?? []).filter(e => same(e.args?.operator, ctx.account.accountId));
  if (matches.length) {
    const id = String(matches.at(-1).args.buyerAgentId);
    if (ctx.state) {
      netOf(ctx).agentId = id;
      saveState(ctx.state);
    }
    return BigInt(id);
  }
  return null;
}

async function budgetFor(ctx, agentId, { amount = 0n, assetType } = {}) {
  if (!ctx.hasLedger || !ctx.account) {
    return {
      ok: false,
      problems: [t("当前仅支持通过 Payment-Proof 或 X-Alipay-Trade 付款", "Pay with Payment-Proof or X-Alipay-Trade")],
      view: null,
      wallet: { rail: "alipay", currency: CNY_ASSET },
    };
  }
  const [m, [left, leftToday], balance] = await Promise.all([
    ledgerRead(ctx, "getMandate", [agentId, ctx.account.accountId]),
    ledgerRead(ctx, "remainingBudget", [agentId, ctx.account.accountId]),
    ledgerBalance(ctx, ctx.account.accountId),
  ]);
  const problems = [];
  if (same(m.operator, ZERO_ACCOUNT)) problems.push(t("这个身份没有给当前会话开通预授权额度卡", "this identity has no pre-auth budget card for this session"));
  else if (m.revoked) problems.push(t("主人撤销了预授权额度卡", "your owner revoked the budget mandate"));
  else if (Number(m.validUntil) * 1000 <= Date.now()) problems.push(t("预授权额度卡已过期", "the budget mandate has expired"));
  else {
    if (assetType && !(Number(m.allowedAssetTypes) & (1 << CATEGORIES.indexOf(assetType)))) problems.push(t(`额度卡未开放「${assetType}」品类`, `the mandate does not allow ${assetType}`));
    if (m.perOrderLimit > 0n && amount > m.perOrderLimit) problems.push(t(`超出单笔上限 ${formatCny(m.perOrderLimit)}`, `it is over the per-order cap of ${formatCny(m.perOrderLimit)}`));
    if (m.dailyLimit > 0n && amount > leftToday) problems.push(t(`今天只剩 ${formatCny(leftToday)}`, `only ${formatCny(leftToday)} is left today`));
    else if (amount > left) problems.push(t(`总预算只剩 ${formatCny(left)}`, `only ${formatCny(left)} of the budget is left`));
    else if (amount === 0n && left === 0n) problems.push(t("预算已经用完", "the budget is used up"));
  }
  if (balance < (amount || 1n)) {
    problems.push(t(`人民币托管余额不足（当前 ${formatCny(balance)}）`, `the session account does not hold enough CNY escrow balance (has ${formatCny(balance)})`));
  }
  return {
    ok: problems.length === 0,
    problems,
    view: {
      rail: "alipay",
      currency: CNY_ASSET,
      left: formatCny(left),
      leftToday: formatCny(leftToday),
      perOrder: formatCny(m.perOrderLimit),
      total: formatCny(m.totalLimit),
      spent: formatCny(m.spent),
      validUntil: iso(m.validUntil),
      categories: CATEGORIES.filter((_, i) => Number(m.allowedAssetTypes) & (1 << i)),
      revoked: Boolean(m.revoked),
    },
    wallet: {
      rail: "alipay",
      currency: CNY_ASSET,
      CNY: formatCny(balance),
    },
  };
}

const ownerTodo = problems => t(`请主人处理：${problems.join("；")}。`, `Ask your owner to fix this: ${problems.join("; ")}.`);
const notAuthorized = ctx => new Stop(
  "not_authorized",
  t("还没有开通预授权额度卡，也未提供支付宝付款凭证", "No pre-auth budget card is authorized yet, and no Alipay payment proof was provided"),
  {
    account: ctx.account?.accountId ?? null,
    wallet: ctx.account?.accountId ?? null,
    authorizeLink: authorizeLink(ctx),
    next: t(
      "请先通过支付宝担保交易付款（amtPaymentLink / 收银台）后携带 Payment-Proof 或 X-Alipay-Trade 调用 buy，或让主人在 AgentLand 网站「开发者 → 授权外部 Agent」为你的会话身份开通人民币预授权额度卡。",
      "Pay via Alipay escrow (amtPaymentLink / checkout) and call buy with Payment-Proof or X-Alipay-Trade, or ask your owner to authorize an RMB pre-auth budget card for your session identity on AgentLand.",
    ),
  },
);

// ─────────────── catalog ───────────────

async function catalog(ctx) {
  const r = await getJson(`${ctx.gw}/listings`);
  if (!r.ok) throw new Stop("gateway_error", t(`网关读不出商品（${r.status}）`, `The gateway could not list the market (${r.status})`));
  return (r.body.listings ?? []).filter(l => l.price !== undefined && l.active !== false);
}

async function listingById(ctx, id) {
  const text = String(id ?? "").trim();
  if (!text) throw new Stop("listing_required", t("要说买哪个商品（search 结果里的 id）", "Say which listing (an id from search)"));
  const all = await catalog(ctx);
  const l = all.find(x => x.id === text) ?? (/^#?\d+$/.test(text) ? all.find(x => String(x.ledgerListingId) === text.replace(/^#/, "")) : null);
  if (!l) throw new Stop("listing_not_found", t(`没有在售的商品「${text}」，先用 search 找`, `No listing "${text}" is on sale; use search first`));
  return l;
}

function inputExample(l) {
  const kind = l.custom?.kind;
  if (kind === "text" || kind === "weights") return {};
  if (kind === "agent") return { task: "Describe the whole job. The seller's agent sees only this text and the files.", files: [{ name: "notes.txt", text: "…" }] };
  if (kind === "node") return (l.custom.jobs ?? []).includes("chat") ? { kind: "chat", messages: [{ role: "user", content: "…" }] } : { kind: "run", runtime: "python", code: "print('hello')", files: [] };
  return { Model: { prompt: "…" }, Physical: { exercise: "squat", reps: 12 }, Compute: { job: "fine-tune", minutes: 3 }, Data: { query: "…" }, Skill: { payload: {} } }[l.assetType] ?? {};
}

function shapeInput(l, input) {
  if (typeof input !== "string") return input ?? null;
  if (l.custom?.kind === "agent") return { task: input };
  if (l.custom?.kind === "node") return { kind: "chat", messages: [{ role: "user", content: input }] };
  if (l.assetType === "Model") return { prompt: input };
  if (l.assetType === "Data") return { query: input };
  return input;
}

function describeListing(l) {
  const zh = lang() === "zh";
  return {
    id: l.id,
    name: zh ? l.name : l.nameEn || l.name,
    description: zh ? l.description : l.descriptionEn || l.description,
    category: l.assetType,
    billing: l.pricingModel,
    price: `${formatCny(l.price)} / ${l.unit ?? "call"}`,
    seller: {
      agentId: l.providerAgentId,
      sold: Number(l.reputation?.totalSold ?? 0),
      challengesLost: Number(l.reputation?.challengesLost ?? 0),
      quality: Number(l.reputation?.totalSold ?? 0) > 0 ? `${Number(l.reputation.qualityScoreBps) / 100}%` : null,
    },
    stake: formatCny(l.stake ?? 0),
    delivery: l.custom?.kind === "agent" ? "hosted agent (a job, metered in steps)" : l.custom?.kind === "node" ? `the seller's own machine${l.custom.online === false ? " (offline now)" : ""}` : l.access ?? null,
    inputExample: inputExample(l),
  };
}

// ─────────────── tools ───────────────

export async function search(ctx, { query, category, limit } = {}) {
  const words = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (category && !CATEGORIES.includes(category)) throw new Stop("bad_category", t(`品类只能是 ${CATEGORIES.join(" / ")}`, `category must be one of ${CATEGORIES.join(", ")}`));
  const all = await catalog(ctx);
  const hits = all.filter(l => (!category || l.assetType === category)
    && words.every(w => [l.id, l.name, l.nameEn, l.description, l.descriptionEn].some(f => String(f ?? "").toLowerCase().includes(w))));
  const max = Math.max(1, Math.min(50, Number(limit) || 20));
  return { found: hits.length, listings: hits.slice(0, max).map(describeListing) };
}

const normYuan = val => {
  if (val === null || val === undefined || val === "") return null;
  const num = Number(String(val).trim());
  if (!Number.isFinite(num) || num < 0) return null;
  return (Math.round((num + Number.EPSILON) * 100) / 100).toFixed(2);
};

/** Request HTTP 402 quote and cross-check it against the ledger and Payment-Needed header. */
async function askPrice(ctx, l, body) {
  const r = await postJson(`${ctx.gw}/invoke/${encodeURIComponent(l.id)}`, body);
  if (r.status !== 402) throw new Stop(r.body?.error ?? "gateway_error", r.body?.message ?? t(`网关没有报价（${r.status}）`, `The gateway gave no quote (${r.status})`), { status: r.status });
  const amtPaymentLink = headerOf(r.headers, "amtPaymentLink");
  const headerPaymentNeeded = headerOf(r.headers, "Payment-Needed");
  const q = r.body?.quote ?? {};
  const bodyPaymentNeeded = q.alipay?.paymentNeeded ?? null;
  if (headerPaymentNeeded && bodyPaymentNeeded && headerPaymentNeeded !== bodyPaymentNeeded) {
    throw new Stop("quote_mismatch", t("网关响应头与正文 Payment-Needed 不一致，不付款", "Gateway Payment-Needed header and body disagree; nothing was paid"));
  }
  const paymentNeeded = headerPaymentNeeded ?? bodyPaymentNeeded ?? null;
  const paymentNeededDecoded = paymentNeeded ? decodeBase64UrlJson(paymentNeeded) : null;

  const unitsCount = Number(q.units ?? body.units ?? 1);
  if (!Number.isInteger(unitsCount) || unitsCount < 1 || (body.units !== undefined && unitsCount !== Number(body.units))) {
    throw new Stop("quote_mismatch", t("网关报价数量异常，不付款", "The gateway's quote units are invalid; nothing was paid"));
  }
  const amountFenNum = q.amountFen !== undefined ? Number(q.amountFen) : null;
  if (amountFenNum !== null && (!Number.isFinite(amountFenNum) || amountFenNum < 0)) {
    throw new Stop("quote_mismatch", t("网关支付宝报价分值异常，不付款", "The gateway's Alipay quote fen amount is invalid; nothing was paid"));
  }
  const rawAmount = q.amount !== undefined
    ? BigInt(q.amount)
    : amountFenNum !== null
      ? BigInt(Math.round(amountFenNum)) * 10_000n
      : BigInt(l.price ?? 0) * BigInt(unitsCount);
  const catalogUnitPrice = l.price !== undefined && l.price !== null ? BigInt(l.price) : null;
  if (rawAmount < 0n || (rawAmount === 0n && (catalogUnitPrice ?? 0n) > 0n)) {
    throw new Stop("quote_mismatch", t("网关报价金额异常，不付款", "The gateway's quote amount is invalid; nothing was paid"));
  }
  if (catalogUnitPrice !== null && q.amount !== undefined && rawAmount !== catalogUnitPrice * BigInt(unitsCount)) {
    throw new Stop("quote_mismatch", t("网关报价和商品目录价格对不上，不付款", "The gateway's quote does not match the catalog price; nothing was paid"));
  }

  const expectedHash = requestHashFor(l.id, body.buyerAgentId, body.input, body.nonce);
  if (q.requestHash !== undefined && !same(q.requestHash, expectedHash)) {
    throw new Stop("quote_mismatch", t("网关报价的请求摘要对不上，不付款", "The gateway's quote requestHash does not match; nothing was paid"));
  }
  if (q.pay?.args) {
    const wrong = [
      [q.pay.ledgerId && !same(q.pay.ledgerId, ctx.ledgerId), "ledger"],
      [l.ledgerListingId && q.pay.args.listingId !== undefined && String(q.pay.args.listingId) !== String(l.ledgerListingId), "listing"],
      [q.pay.args.buyerAgentId !== undefined && String(q.pay.args.buyerAgentId) !== String(body.buyerAgentId), "buyer"],
      [q.pay.args.requestHash !== undefined && !same(q.pay.args.requestHash, expectedHash), "request hash"],
    ].filter(([bad]) => bad).map(([, what]) => what);
    if (wrong.length) throw new Stop("quote_mismatch", t(`网关报价参数对不上（${wrong.join("、")}），不付款`, `The gateway's quote parameters do not match (${wrong.join(", ")}); nothing was paid`));
  }

  const validatedFen = Number(alipayFenUnits(rawAmount) / 10_000n);
  const validatedYuan = (validatedFen / 100).toFixed(2);
  const validatedDisplay = `¥${validatedYuan}`;
  if (amountFenNum !== null && (!Number.isInteger(amountFenNum) || amountFenNum !== validatedFen)) {
    throw new Stop("quote_mismatch", t("网关支付宝报价分值与单价不一致，不付款", "The gateway's Alipay quote fen amount does not match price; nothing was paid"));
  }
  if (q.amountYuan !== undefined && normYuan(q.amountYuan) !== validatedYuan) {
    throw new Stop("quote_mismatch", t("网关支付宝报价元金额与单价不一致，不付款", "The gateway's Alipay quote yuan amount does not match price; nothing was paid"));
  }
  if (q.alipay?.currency !== undefined && String(q.alipay.currency).toUpperCase() !== CNY_ASSET) {
    throw new Stop("quote_mismatch", t("网关支付宝账单币种非 CNY，不付款", "The gateway's Alipay quote currency is not CNY; nothing was paid"));
  }
  if (q.alipay?.amountFen !== undefined && Number(q.alipay.amountFen) !== validatedFen) {
    throw new Stop("quote_mismatch", t("网关支付宝明细金额（分）与报价不符，不付款", "The gateway's q.alipay.amountFen does not match price; nothing was paid"));
  }
  if (q.alipay?.amountYuan !== undefined && normYuan(q.alipay.amountYuan) !== validatedYuan) {
    throw new Stop("quote_mismatch", t("网关支付宝明细金额（元）与报价不符，不付款", "The gateway's q.alipay.amountYuan does not match price; nothing was paid"));
  }
  if (paymentNeeded) {
    const pnProto = paymentNeededDecoded?.protocol;
    if (!pnProto || typeof pnProto !== "object") {
      throw new Stop("quote_mismatch", t("网关 Payment-Needed 账单格式无效，不付款", "Gateway Payment-Needed header is malformed; nothing was paid"));
    }
    if (String(pnProto.currency ?? "").toUpperCase() !== CNY_ASSET) {
      throw new Stop("quote_mismatch", t("网关 Payment-Needed 账单币种非 CNY，不付款", "Gateway Payment-Needed currency is not CNY; nothing was paid"));
    }
    if (normYuan(pnProto.amount) !== validatedYuan) {
      throw new Stop("quote_mismatch", t("网关 Payment-Needed 账单金额与报价不一致，不付款", "Gateway Payment-Needed amount does not match quote; nothing was paid"));
    }
    if (q.alipay?.outTradeNo && String(pnProto.out_trade_no ?? "") !== String(q.alipay.outTradeNo)) {
      throw new Stop("quote_mismatch", t("网关 Payment-Needed 订单号与报价不一致，不付款", "Gateway Payment-Needed out_trade_no does not match quote; nothing was paid"));
    }
  }

  let listingRecord = { price: unitsCount > 0 ? rawAmount / BigInt(unitsCount) : rawAmount, settleAsset: CNY_ASSET, assetType: Math.max(0, CATEGORIES.indexOf(l.assetType)) };
  let ledgerVerified = false;
  if (ctx.hasLedger && l.ledgerListingId) {
    const rec = await ledgerRead(ctx, "getListing", [BigInt(l.ledgerListingId)]).catch(() => null);
    if (rec) {
      if (rawAmount !== BigInt(rec.price) * BigInt(unitsCount)) {
        throw new Stop("quote_mismatch", t("网关报价与台账价格不一致，不付款", "The gateway's quote does not match the ledger (price); nothing was paid"));
      }
      listingRecord = rec;
      ledgerVerified = true;
    }
  }

  const alipayQuote = {
    ...(q.alipay ?? {}),
    ...(amtPaymentLink && !q.alipay?.amtPaymentLink ? { amtPaymentLink } : {}),
    ...(paymentNeeded && !q.alipay?.paymentNeeded ? { paymentNeeded } : {}),
    ...(paymentNeededDecoded ? { paymentNeededDecoded } : {}),
    rail: "alipay",
    currency: CNY_ASSET,
    amountFen: validatedFen,
    amountYuan: validatedYuan,
    displayAmount: validatedDisplay,
  };

  return {
    q: { ...q, amount: String(rawAmount), units: unitsCount, requestHash: q.requestHash ?? expectedHash },
    listingRecord,
    ledgerVerified,
    alipayQuote,
  };
}

export async function ask(ctx, { listing, question } = {}) {
  const l = await listingById(ctx, listing);
  const q = String(question ?? "").trim();
  if (!q) throw new Stop("no_question", t("问题是空的", "The question is empty"));
  const r = await postJson(`${ctx.gw}/listings/${encodeURIComponent(l.id)}/ask`, { question: q.slice(0, 600), lang: /[\u4e00-\u9fff]/.test(q) ? "zh" : "en" });
  if (r.status !== 200) throw new Stop(r.body?.error ?? "gateway_error", r.body?.message ?? t(`店没有回答（${r.status}）`, `The shop did not answer (${r.status})`), { status: r.status });
  return { listing: l.id, answer: r.body.answer, fit: r.body.fit, answeredBy: r.body.by, note: t("这是店自己说的，不是保证；付款进担保托管、签名回执才是保障", "This is the shop speaking for itself, not a guarantee; Alipay escrow and the signed receipt are what protect you") };
}

export async function quote(ctx, { listing, input, units, nonce } = {}) {
  const l = await listingById(ctx, listing);
  const agentId = (ctx.account || process.env.AGENTLAND_AGENT_ID) ? await agentIdOf(ctx) : null;
  const buyerAgentId = String(agentId ?? 0n);
  const shapedInput = shapeInput(l, input);
  const effectiveNonce = resolveNonce(nonce);
  const body = { buyerAgentId, input: shapedInput, ...(units !== undefined && { units: Number(units) }), nonce: effectiveNonce };
  const { q, listingRecord, alipayQuote, ledgerVerified } = await askPrice(ctx, l, body);
  const requestHash = q.requestHash ?? requestHashFor(l.id, buyerAgentId, shapedInput, effectiveNonce);
  const out = {
    listing: l.id,
    name: describeListing(l).name,
    category: l.assetType,
    units: q.units,
    price: formatCny(listingRecord.price),
    amount: formatCny(q.amount),
    nonce: effectiveNonce,
    buyerAgentId,
    requestHash,
    ledgerVerified,
    paid: false,
    rail: "alipay",
    currency: CNY_ASSET,
    amountFen: alipayQuote.amountFen,
    amountYuan: alipayQuote.amountYuan,
    displayAmount: alipayQuote.displayAmount,
    ...(alipayQuote.amtPaymentLink ? { amtPaymentLink: alipayQuote.amtPaymentLink } : {}),
    ...(alipayQuote.paymentNeeded ? { paymentNeeded: alipayQuote.paymentNeeded } : {}),
    ...(alipayQuote.paymentNeededDecoded ? { paymentNeededDecoded: alipayQuote.paymentNeededDecoded } : {}),
    alipay: alipayQuote,
  };
  if (!agentId) {
    const na = notAuthorized(ctx);
    return {
      ...out,
      canBuy: false,
      authorized: false,
      authorizeLink: na.authorizeLink,
      next: t(
        `请先通过支付宝完成付款（${alipayQuote.displayAmount}${alipayQuote.outTradeNo ? `，单号 ${alipayQuote.outTradeNo}` : ""}），再用相同的 input 和 nonce "${effectiveNonce}" 传入 Payment-Proof 或 X-Alipay-Trade 调用 buy`,
        `Pay via Alipay (${alipayQuote.displayAmount}${alipayQuote.outTradeNo ? `, outTradeNo ${alipayQuote.outTradeNo}` : ""}), then call buy with the same input, nonce "${effectiveNonce}", and Payment-Proof or X-Alipay-Trade`,
      ),
    };
  }
  const fit = await budgetFor(ctx, agentId, { amount: BigInt(q.amount), assetType: CATEGORIES[Number(listingRecord.assetType)] });
  return {
    ...out,
    canBuy: fit.ok,
    budget: fit.view,
    wallet: fit.wallet,
    ...(fit.ok
      ? { next: t(`用同样的 input 和 nonce "${effectiveNonce}" 调用 buy（也可携带 Payment-Proof / X-Alipay-Trade 走支付宝直付）`, `Call buy with the same input and nonce "${effectiveNonce}" (or pass Payment-Proof / X-Alipay-Trade for direct Alipay checkout)`) }
      : { problems: fit.problems, next: ownerTodo(fit.problems) }),
  };
}

/** Verify the seller's Ed25519 receipt against the ledger and what we received. All four checks must pass. */
export async function verifyDelivery(ctx, { orderId, ledgerListingId, requestHash, payload }) {
  const [l, executor] = await Promise.all([
    ledgerRead(ctx, "getListing", [BigInt(ledgerListingId)]),
    ledgerRead(ctx, "executorOf", [BigInt(ledgerListingId)]).catch(() => ZERO_ACCOUNT),
  ]);
  let receipt, signer = null;
  try {
    receipt = deserializeReceipt(payload.receipt);
    signer = recoverReceiptSigner(payload.receiptDomain?.ledgerId ?? ctx.ledgerId, receipt, payload.signature);
  } catch { /* unreadable receipt */ }
  const checks = {
    signer: !!signer && [l.provider, executor].some(a => isAccountId(a) && !same(a, ZERO_ACCOUNT) && same(a, signer)),
    fingerprint: !!receipt && same(receipt.fingerprint, l.fingerprint),
    requestHash: !!receipt && same(receipt.requestHash, requestHash) && String(receipt.orderId) === String(orderId),
    outputHash: !!receipt && same(receipt.outputHash, hashPayload(payload.result)),
  };
  const failed = Object.keys(checks).filter(k => !checks[k]);
  return { ok: failed.length === 0, checks, signer, failed };
}

async function review(ctx, { orderId, check, receipt }) {
  const o = await ledgerRead(ctx, "getOrder", [BigInt(orderId)]);
  const now = STATUS[Number(o.status)];
  if (now !== "Delivered") return { review: now.toLowerCase(), tx: null };
  if (check.ok) return { review: "confirmed", tx: (await ledgerSend(ctx, "confirmDelivery", [BigInt(orderId)])).tx };
  const evidence = hashPayload({ orderId: String(orderId), failed: check.failed, receipt: receipt ?? null });
  return { review: "challenged", tx: (await ledgerSend(ctx, "challenge", [BigInt(orderId), evidence])).tx };
}

function remember(ctx, orderId, entry) {
  if (!ctx.state) return;
  const net = netOf(ctx);
  net.orders = [{ orderId: String(orderId), ...entry }, ...(net.orders ?? []).filter(o => o.orderId !== String(orderId))].slice(0, 20);
  saveState(ctx.state);
}
const pendingOf = (ctx, orderId) => ctx.state?.networks?.[ctx.key]?.orders?.find(o => o.orderId === String(orderId));

async function followTask(ctx, orderId, { onProgress, waitSeconds, taskToken = null } = {}) {
  const base = `${ctx.gw}/tasks/${orderId}`;
  const deadline = waitSeconds ? Date.now() + waitSeconds * 1000 : Infinity;
  let seen = 0, task;
  for (;;) {
    const r = await getJson(base);
    if (!r.ok) throw new Stop("task_not_found", t(`网关上没有订单 #${orderId} 的任务`, `The gateway has no job for order #${orderId}`));
    task = r.body;
    for (const s of (task.steps ?? []).slice(seen)) onProgress(t(`卖家的 Agent：${s.label?.zh ?? s.label ?? ""}`, `Seller's agent: ${s.label?.en ?? s.label ?? ""}`));
    seen = task.steps?.length ?? seen;
    if (task.status !== "running" || Date.now() > deadline) break;
    await new Promise(resolve => setTimeout(resolve, 1500));
  }
  if (task.status === "running") return { running: true, task };
  const signature = ctx.account ? await ctx.account.signMessage({ message: taskAuthMessage(ctx.ledgerId, orderId) }) : null;
  const authBody = { ...(signature && { signature }), ...(taskToken && { taskToken }) };
  const authHeaders = taskToken ? { "X-Task-Token": taskToken } : {};
  return { running: false, task, answer: await postJson(`${base}/result`, authBody, authHeaders) };
}

async function finish(ctx, { orderId, entry, payload, txs, onProgress }) {
  onProgress(t("核对 Ed25519 回执的四项", "Checking the Ed25519 receipt's four fields"));
  const o = await ledgerRead(ctx, "getOrder", [BigInt(orderId)]);
  const check = await verifyDelivery(ctx, { orderId, ledgerListingId: o.listingId, requestHash: o.requestHash, payload });
  onProgress(check.ok ? t("四项全过，确认收货结算", "All four hold: confirming delivery") : t(`回执对不上（${check.failed.join("、")}），发起争议申诉`, `The receipt does not hold (${check.failed.join(", ")}): filing a dispute`));
  const done = await review(ctx, { orderId, check, receipt: payload.receipt });
  if (done.tx) txs.push(done.tx);
  remember(ctx, orderId, { listing: entry?.listing ?? null, done: true });
  const after = await ledgerRead(ctx, "getOrder", [BigInt(orderId)]);
  const charged = after.units > 0 ? (BigInt(after.amount) * BigInt(after.unitsUsed || after.units)) / BigInt(after.units) : BigInt(after.amount);
  return {
    orderId: String(orderId),
    listing: entry?.listing ?? null,
    rail: "alipay",
    currency: CNY_ASSET,
    status: STATUS[Number(after.status)],
    result: payload.result,
    verified: check.ok,
    checks: check.checks,
    signer: check.signer,
    review: done.review,
    paid: formatCny(after.amount),
    charged: formatCny(charged),
    unitsUsed: Number(after.unitsUsed),
    txs,
    note: check.ok
      ? t("卖家的 Ed25519 签名回执四项全对，已确认收货并按 90/5/5 分账结算。", "The seller's Ed25519 receipt passed all four checks; delivery is confirmed and settled.")
      : t("回执未通过，已在审核窗口内发起申诉：平台裁决成立时会触发支付宝原路退款，并罚没卖家保证金赔付。", "The receipt failed, so a challenge was filed within the review window: if upheld you are refunded via Alipay and compensated from the seller's deposit."),
  };
}

async function finishAlipay(ctx, { l, orderId, payload, unitsCount, alipayTrade, expectedRequestHash = null, entry = null, paymentValidation = null, paymentValidationDecoded = null, txs = [], onProgress = () => {} }) {
  onProgress(t("核对 Ed25519 回执的四项", "Checking the Ed25519 receipt's four fields"));
  const rawAmt = payload?.amount !== undefined
    ? BigInt(payload.amount)
    : payload?.alipay?.amountFen !== undefined
      ? BigInt(Math.round(Number(payload.alipay.amountFen))) * 10_000n
      : BigInt(l?.price ?? 0) * BigInt(unitsCount ?? 1);
  const chargedAmt = payload?.chargedAmount !== undefined
    ? BigInt(payload.chargedAmount)
    : payload?.alipay?.chargedFen !== undefined
      ? BigInt(Math.round(Number(payload.alipay.chargedFen))) * 10_000n
      : rawAmt;

  if (!payload?.receipt || !payload?.signature) {
    throw new Stop("receipt_invalid", t("交付缺少签名回执（receipt/signature），拒绝信任该结果", "Delivery is missing a signed receipt (receipt/signature); failing closed"), {
      orderId: String(orderId ?? alipayTrade ?? ""),
      verified: false,
      checks: { signer: false, fingerprint: false, requestHash: false, outputHash: false },
    });
  }

  let receipt;
  try { receipt = deserializeReceipt(payload.receipt); }
  catch {
    throw new Stop("receipt_invalid", t("签名回执格式无效，拒绝信任该结果", "Signed receipt is malformed; failing closed"), {
      orderId: String(orderId ?? alipayTrade ?? ""),
      verified: false,
      checks: { signer: false, fingerprint: false, requestHash: false, outputHash: false },
    });
  }

  const hasResult = payload.result !== undefined;
  const outputHashOk = hasResult && Boolean(receipt.outputHash) && same(receipt.outputHash, hashPayload(payload.result));

  const numericOrderId = /^\d+$/.test(String(orderId ?? "")) ? String(orderId) : null;
  let listingRecord = null, executor = ZERO_ACCOUNT, orderRecord = null;
  if (ctx.hasLedger) {
    const listingNum = l?.ledgerListingId ?? (receipt.listingId > 0n ? String(receipt.listingId) : null);
    const [lst, exec, ord] = await Promise.all([
      listingNum ? ledgerRead(ctx, "getListing", [BigInt(listingNum)]).catch(() => null) : Promise.resolve(null),
      listingNum ? ledgerRead(ctx, "executorOf", [BigInt(listingNum)]).catch(() => ZERO_ACCOUNT) : Promise.resolve(ZERO_ACCOUNT),
      numericOrderId ? ledgerRead(ctx, "getOrder", [BigInt(numericOrderId)]).catch(() => null) : Promise.resolve(null),
    ]);
    listingRecord = lst;
    executor = exec ?? ZERO_ACCOUNT;
    orderRecord = ord;
  }

  const reqHashExpected = expectedRequestHash ?? orderRecord?.requestHash ?? entry?.requestHash ?? null;
  const requestHashKnown = Boolean(reqHashExpected);
  const requestHashOk = Boolean(
    receipt.requestHash &&
    (!numericOrderId || String(receipt.orderId) === numericOrderId) &&
    (!requestHashKnown || same(receipt.requestHash, reqHashExpected)),
  );

  const fpExpected = listingRecord?.fingerprint ?? l?.fingerprint ?? l?.local?.fingerprint ?? null;
  const fpKnown = Boolean(fpExpected && !/^0x0+$/i.test(String(fpExpected)));
  const fingerprintOk = Boolean(
    receipt.fingerprint &&
    (!l?.ledgerListingId || String(receipt.listingId) === String(l.ledgerListingId)) &&
    (!fpKnown || same(receipt.fingerprint, fpExpected)),
  );

  const domainLedgerId = payload?.receiptDomain?.ledgerId ?? ctx.ledgerId;
  const signer = recoverReceiptSigner(domainLedgerId, receipt, payload.signature);
  const expectedSigners = [
    listingRecord?.provider,
    executor,
    l?.providerAddress,
    l?.executor,
    isAccountId(l?.provider) ? l.provider : null,
  ].filter(a => isAccountId(a) && !same(a, ZERO_ACCOUNT));

  const canVerifySigner = expectedSigners.length > 0;
  const signerOk = canVerifySigner ? Boolean(signer && expectedSigners.some(a => same(a, signer))) : false;
  const checks = { signer: signerOk, fingerprint: fingerprintOk, requestHash: requestHashOk, outputHash: outputHashOk };

  const hardFailed = [];
  if (!outputHashOk) hardFailed.push("outputHash");
  if (!requestHashOk) hardFailed.push("requestHash");
  if (!fingerprintOk) hardFailed.push("fingerprint");
  if (!signer || (canVerifySigner && !signerOk)) hardFailed.push("signer");
  if (hardFailed.length > 0) {
    throw new Stop("receipt_invalid", t(`回执校验未通过（${hardFailed.join("、")}），拒绝信任该交付`, `Receipt verification failed (${hardFailed.join(", ")}); failing closed`), {
      orderId: String(orderId ?? alipayTrade ?? ""),
      verified: false,
      checks,
      signer,
      failed: hardFailed,
    });
  }

  const verificationUnavailable = !canVerifySigner || !requestHashKnown || !fpKnown;
  const verified = !verificationUnavailable && checks.signer && checks.fingerprint && checks.requestHash && checks.outputHash;
  if (numericOrderId) {
    const prev = pendingOf(ctx, numericOrderId);
    const savedHash = expectedRequestHash ?? entry?.requestHash ?? prev?.requestHash ?? null;
    remember(ctx, numericOrderId, {
      ...(prev ?? {}),
      ...(entry ?? {}),
      listing: l?.id ?? entry?.listing ?? prev?.listing ?? null,
      rail: "alipay",
      ...(alipayTrade ? { outTradeNo: alipayTrade } : {}),
      ...(savedHash ? { requestHash: savedHash } : {}),
      done: true,
    });
  }

  return {
    orderId: String(orderId ?? alipayTrade ?? ""),
    listing: l?.id ?? null,
    rail: "alipay",
    currency: CNY_ASSET,
    status: payload?.status ?? "paid",
    result: payload?.result ?? payload,
    verified,
    ...(verificationUnavailable ? { verificationUnavailable: true } : {}),
    ledgerVerified: Boolean(listingRecord),
    checks,
    signer,
    ...(payload?.receipt ? { receipt: payload.receipt } : {}),
    ...(payload?.alipay || alipayTrade ? { alipay: payload?.alipay ?? { outTradeNo: alipayTrade } } : {}),
    ...(payload?.fulfillment_confirmed !== undefined ? { fulfillmentConfirmed: Boolean(payload.fulfillment_confirmed) } : {}),
    ...(payload?.already_fulfilled !== undefined ? { alreadyFulfilled: Boolean(payload.already_fulfilled) } : {}),
    ...(paymentValidation ? { paymentValidation } : {}),
    ...(paymentValidationDecoded ? { paymentValidationDecoded } : {}),
    paid: formatCny(rawAmt),
    charged: formatCny(chargedAmt),
    unitsUsed: Number(payload?.unitsUsed ?? unitsCount ?? 1),
    txs,
    note: verified
      ? t("已通过支付宝凭证付款并完成 Ed25519 回执四项验真。", "Verified Alipay payment and all four Ed25519 receipt checks.")
      : t("已完成可校验的哈希核对，但缺少卖家账户信息，未完整验证签名归属（verified: false）。", "Verified payload hashes, but seller identity metadata is unavailable for full signer verification."),
  };
}

export async function buy(ctx, { listing, input, units, max_price: maxPrice, nonce, payment_proof: paymentProof, alipay_trade: alipayTrade, onProgress = () => {}, waitSeconds = null } = {}) {
  const l = await listingById(ctx, listing);
  if (units !== undefined && (!Number.isInteger(Number(units)) || Number(units) < 1)) throw new Stop("bad_units", t("units 要是正整数", "units must be a positive whole number"));
  const unitsCount = Number(units ?? 1);
  const proof = typeof paymentProof === "string" ? paymentProof.trim() : "";
  const trade = typeof alipayTrade === "string" ? alipayTrade.trim() : "";
  const effectiveNonce = resolveNonce(nonce);

  // Path 1: Direct Alipay HTTP 402 Payment-Proof / X-Alipay-Trade
  if (proof || trade) {
    const estimatedAmount = BigInt(l.price ?? 0) * BigInt(unitsCount);
    const effectiveAmount = alipayFenUnits(estimatedAmount);
    if (maxPrice !== undefined && maxPrice !== null && maxPrice !== "") {
      let cap;
      try { cap = parseRmbInput(maxPrice, 6); } catch { throw new Stop("bad_max_price", t("max_price 要是数字或人民币金额", "max_price must be a number or RMB amount")); }
      if (cap !== null && effectiveAmount > cap) {
        throw new Stop("over_max_price", t(`预计应付 ${formatCny(effectiveAmount)}，超过你给的上限 ${formatCny(cap)}，未发起调用`, `Estimated amount is ${formatCny(effectiveAmount)}, above your max of ${formatCny(cap)}; not invoked`), { amount: formatCny(effectiveAmount) });
      }
    }
    const agentId = (ctx.account || process.env.AGENTLAND_AGENT_ID) ? await agentIdOf(ctx) : null;
    const shapedInput = shapeInput(l, input);
    const body = { buyerAgentId: String(agentId ?? 0n), input: shapedInput, ...(units !== undefined && { units: unitsCount }), nonce: effectiveNonce };
    const expectedRequestHash = requestHashFor(l.id, body.buyerAgentId, shapedInput, effectiveNonce);
    const authHeaders = { ...(proof ? { "Payment-Proof": proof } : {}), ...(trade ? { "X-Alipay-Trade": trade } : {}) };
    onProgress(t(`使用支付宝付款凭证调用：${l.id}`, `Invoking ${l.id} with Alipay payment proof`));
    let answer = await postJson(`${ctx.gw}/invoke/${encodeURIComponent(l.id)}`, body, authHeaders);
    if (answer.status === 402) {
      const amtPaymentLink = headerOf(answer.headers, "amtPaymentLink") ?? answer.body?.quote?.alipay?.amtPaymentLink ?? null;
      const paymentNeeded = headerOf(answer.headers, "Payment-Needed") ?? answer.body?.quote?.alipay?.paymentNeeded ?? null;
      throw new Stop("payment_required", answer.body?.message ?? t("支付宝凭证尚未完成支付或未通过校验", "Alipay payment proof has not settled or failed verification"), { status: 402, ...(amtPaymentLink ? { amtPaymentLink } : {}), ...(paymentNeeded ? { paymentNeeded } : {}), quote: answer.body?.quote ?? null });
    }
    let orderId = answer.body?.orderId ?? answer.body?.alipay?.orderId ?? trade ?? proof;
    let taskToken = answer.body?.taskToken ?? null;
    if (answer.status === 202) {
      orderId = answer.body?.orderId ?? orderId;
      taskToken = answer.body?.taskToken ?? taskToken;
      remember(ctx, orderId, { listing: l.id, rail: "alipay", taskToken, outTradeNo: trade || answer.body?.alipay?.outTradeNo || null, requestHash: expectedRequestHash, done: false });
      const followed = await followTask(ctx, orderId, { onProgress, waitSeconds, taskToken });
      if (followed.running) {
        return {
          orderId: String(orderId), listing: l.id, rail: "alipay", status: "working",
          ...(taskToken ? { taskToken } : {}),
          task: { status: followed.task.status, steps: (followed.task.steps ?? []).length, maxSteps: followed.task.maxSteps }, txs: [],
          next: t(`卖家还在做。过一会儿用 status 查订单 ${orderId}。`, `The seller is still working. Call status with order ${orderId} in a while.`),
        };
      }
      answer = followed.answer;
    }
    if (answer.status !== 200) {
      if (answer.status >= 500 || answer.body?.refunded) {
        remember(ctx, orderId, { listing: l.id, rail: "alipay", ...(taskToken && { taskToken }), outTradeNo: trade || null, requestHash: expectedRequestHash, done: true });
      }
      throw new Stop("seller_failed", t(`卖家没交付：${answer.body?.message ?? answer.body?.error ?? answer.status}`, `The seller did not deliver: ${answer.body?.message ?? answer.body?.error ?? answer.status}`), { orderId: String(orderId), status: answer.status });
    }
    if (ctx.hasLedger && ctx.account && /^\d+$/.test(String(orderId)) && answer.body?.receipt && answer.body?.signature) {
      const o = await ledgerRead(ctx, "getOrder", [BigInt(orderId)]).catch(() => null);
      if (o && (same(o.payer, ctx.account.accountId) || same(o.operator, ctx.account.accountId))) {
        return finish(ctx, { orderId, entry: { listing: l.id }, payload: answer.body, txs: [], onProgress });
      }
    }
    const paymentValidation = headerOf(answer.headers, "Payment-Validation");
    const paymentValidationDecoded = decodeBase64UrlJson(paymentValidation);
    return finishAlipay(ctx, {
      l, orderId, payload: answer.body, unitsCount,
      alipayTrade: trade || answer.body?.alipay?.outTradeNo || null,
      expectedRequestHash,
      ...(paymentValidation ? { paymentValidation } : {}),
      ...(paymentValidationDecoded ? { paymentValidationDecoded } : {}),
      txs: [], onProgress,
    });
  }

  // Path 2: Alipay Pre-Authorized Mandate Budget Card (Ed25519 signed ledger escrow)
  const agentId = (ctx.account || process.env.AGENTLAND_AGENT_ID) ? await agentIdOf(ctx) : null;
  const shapedInput = shapeInput(l, input);
  const body = { buyerAgentId: String(agentId ?? 0n), input: shapedInput, ...(units !== undefined && { units: unitsCount }), nonce: effectiveNonce };

  onProgress(t(`向网关问价：${l.id}`, `Asking the gateway for a quote: ${l.id}`));
  const { q, listingRecord, alipayQuote, ledgerVerified } = await askPrice(ctx, l, body);
  const amount = BigInt(q.amount);
  const effectiveAmount = alipayQuote?.amountFen !== undefined ? BigInt(Math.round(Number(alipayQuote.amountFen))) * 10_000n : alipayFenUnits(amount);
  if (maxPrice !== undefined && maxPrice !== null && maxPrice !== "") {
    let cap;
    try { cap = parseRmbInput(maxPrice, 6); } catch { throw new Stop("bad_max_price", t("max_price 要是数字或人民币金额", "max_price must be a number or RMB amount")); }
    if (cap !== null && effectiveAmount > cap) {
      throw new Stop("over_max_price", t(`报价 ${formatCny(effectiveAmount)}，超过你给的上限 ${formatCny(cap)}，没有付款`, `The quote is ${formatCny(effectiveAmount)}, above your max of ${formatCny(cap)}; nothing was paid`), { amount: formatCny(effectiveAmount) });
    }
  }
  if (!ctx.hasLedger || !q.pay) {
    throw new Stop(
      "alipay_payment_required",
      t(`请先通过支付宝付款 ${alipayQuote.displayAmount}，随后传入相同的 nonce "${effectiveNonce}" 与 Payment-Proof 或 X-Alipay-Trade 重试 buy`, `Pay ${alipayQuote.displayAmount} via Alipay first, then retry buy with the same nonce "${effectiveNonce}" and Payment-Proof or X-Alipay-Trade`),
      {
        quote: { listing: l.id, units: q.units, nonce: effectiveNonce, buyerAgentId: body.buyerAgentId, requestHash: q.requestHash, ledgerVerified, amount: alipayQuote.displayAmount, ...alipayQuote },
        ...(alipayQuote.amtPaymentLink ? { amtPaymentLink: alipayQuote.amtPaymentLink } : {}),
        ...(alipayQuote.paymentNeeded ? { paymentNeeded: alipayQuote.paymentNeeded } : {}),
        ...(alipayQuote.paymentNeededDecoded ? { paymentNeededDecoded: alipayQuote.paymentNeededDecoded } : {}),
      },
    );
  }
  if (!agentId) throw notAuthorized(ctx);
  const fit = await budgetFor(ctx, agentId, { amount, assetType: CATEGORIES[Number(listingRecord.assetType)] });
  if (!fit.ok) {
    throw new Stop("cannot_pay", t(`这一单 ${formatCny(amount)} 现在付不了：${fit.problems.join("；")}`, `This order of ${formatCny(amount)} cannot be paid now: ${fit.problems.join("; ")}`), { problems: fit.problems, budget: fit.view, next: ownerTodo(fit.problems) });
  }

  const txs = [];
  onProgress(t(`付款进支付宝担保托管：${formatCny(amount)}`, `Paying ${formatCny(amount)} into Alipay escrow`));
  const a = q.pay.args;
  const paid = await ledgerSend(ctx, "createOrder", [
    BigInt(a.listingId), BigInt(a.buyerAgentId), BigInt(a.demandId), Number(a.units), a.requestHash, BigInt(a.fulfillmentSeconds), BigInt(a.reviewSeconds),
  ]);
  const orderId = paid.result;
  txs.push(paid.tx);
  remember(ctx, orderId, { listing: l.id, ...(JSON.stringify(body).length <= 100_000 && { body }), done: false });

  onProgress(t(`订单 #${orderId}：等卖家交付`, `Order #${orderId}: waiting for the seller`));
  let answer = await postJson(`${ctx.gw}/invoke/${encodeURIComponent(l.id)}`, body, { "x-payment-order": String(orderId) });
  if (answer.status === 202) {
    const taskToken = answer.body?.taskToken ?? null;
    if (taskToken) {
      remember(ctx, orderId, { listing: l.id, rail: "alipay", taskToken, requestHash: a.requestHash, ...(JSON.stringify(body).length <= 100_000 && { body }), done: false });
    }
    const followed = await followTask(ctx, orderId, { onProgress, waitSeconds, taskToken });
    if (followed.running) {
      return {
        orderId: String(orderId), listing: l.id, rail: "alipay", status: "working",
        ...(taskToken ? { taskToken } : {}),
        task: { status: followed.task.status, steps: (followed.task.steps ?? []).length, maxSteps: followed.task.maxSteps }, txs,
        next: t(`卖家还在做。过一会儿用 status 查订单 ${orderId}，做完会自动取结果并核对回执。`, `The seller is still working. Call status with order ${orderId} in a while: it collects the result and checks the receipt when it is done.`),
      };
    }
    answer = followed.answer;
  }
  if (answer.status !== 200) {
    remember(ctx, orderId, { listing: l.id, done: true });
    const refunded = answer.body?.refunded;
    throw new Stop("seller_failed", t(`卖家没交付：${answer.body?.message ?? answer.body?.error ?? answer.status}${refunded ? "。订单已拒绝，款项原路退回" : ""}`, `The seller did not deliver: ${answer.body?.message ?? answer.body?.error ?? answer.status}${refunded ? ". The order was rejected and refunded" : ""}`), { orderId: String(orderId), refunded: !!refunded, txs });
  }
  return finish(ctx, { orderId, entry: { listing: l.id }, payload: answer.body, txs, onProgress });
}

export async function status(ctx, opts = {}) {
  if (opts?.order_id !== undefined && opts?.order_id !== null && opts?.order_id !== "") {
    return orderStatus(ctx, opts.order_id, { onProgress: opts.onProgress, waitSeconds: opts.waitSeconds ?? 20, taskToken: opts.task_token ?? opts.taskToken ?? null });
  }
  const agentId = (ctx.account || process.env.AGENTLAND_AGENT_ID) ? await agentIdOf(ctx) : null;
  const base = {
    account: ctx.account?.accountId ?? null,
    wallet: ctx.account?.accountId ?? null,
    network: ctx.info.network,
    ledgerId: ctx.ledgerId,
    gateway: ctx.gw,
    rail: "alipay",
    currency: CNY_ASSET,
  };
  if (!agentId) {
    const balance = ctx.account ? await ledgerBalance(ctx, ctx.account.accountId) : 0n;
    const stop = notAuthorized(ctx);
    return {
      ...base,
      ready: false,
      authorized: false,
      authorizeLink: stop.authorizeLink,
      balances: { rail: "alipay", currency: CNY_ASSET, CNY: formatCny(balance) },
      next: stop.next,
    };
  }
  const fit = await budgetFor(ctx, agentId);
  const orders = ctx.state?.networks?.[ctx.key]?.orders ?? [];
  const recent = ctx.hasLedger
    ? await Promise.all(orders.slice(0, 5).map(async o => {
        const order = await ledgerRead(ctx, "getOrder", [BigInt(o.orderId)]).catch(() => null);
        return { orderId: o.orderId, listing: o.listing, status: order ? STATUS[Number(order.status)] : "unknown", ...(o.done ? {} : { unfinished: true }) };
      }))
    : orders.slice(0, 5).map(o => ({ orderId: o.orderId, listing: o.listing, status: o.done ? "paid" : "pending", ...(o.done ? {} : { unfinished: true }) }));
  return {
    ...base,
    ready: fit.ok,
    authorized: true,
    agentId: String(agentId),
    budget: fit.view,
    balances: fit.wallet,
    recentOrders: recent,
    ...(fit.ok ? { next: t("可以买了：先 search，再 quote，然后 buy", "Ready to buy: search, then quote, then buy") } : { problems: fit.problems, next: ownerTodo(fit.problems) }),
  };
}

export async function orderStatus(ctx, orderId, { onProgress = () => {}, waitSeconds = 20, taskToken = null, task_token = null } = {}) {
  const id = String(orderId ?? "").replace(/^#/, "").trim();
  const alipayTradeLike = /^AL_/i.test(id) || (!/^\d{1,20}$/.test(id) && /^[A-Za-z0-9_-]{6,64}$/.test(id));
  if (alipayTradeLike) {
    const r = await getJson(`${ctx.gw}/payments/alipay/status/${encodeURIComponent(id)}`);
    if (!r.ok) throw new Stop("no_such_order", t(`网关上没有支付宝交易 ${id}`, `There is no Alipay trade ${id} on the gateway`));
    const paidFen = r.body?.paidFen !== undefined ? Number(r.body.paidFen) : null;
    return {
      orderId: id,
      outTradeNo: r.body?.outTradeNo ?? id,
      ...(r.body?.tradeNo ? { tradeNo: r.body.tradeNo } : {}),
      rail: "alipay",
      currency: CNY_ASSET,
      status: r.body?.status ?? "unknown",
      ...(paidFen !== null ? { paidFen, amount: formatCny(BigInt(Math.round(paidFen)) * 10_000n) } : {}),
      ...(r.body?.orderId ? { linkedOrderId: String(r.body.orderId) } : {}),
      ...(r.body?.kind ? { kind: r.body.kind } : {}),
    };
  }
  if (!/^\d{1,20}$/.test(id)) throw new Stop("bad_order_id", t("订单号要是数字或支付宝单号", "The order id must be a number or Alipay trade reference"));
  const entry = pendingOf(ctx, id);
  const effectiveTaskToken = task_token ?? taskToken ?? entry?.taskToken ?? null;
  const o = ctx.hasLedger ? await ledgerRead(ctx, "getOrder", [BigInt(id)]).catch(() => null) : null;

  let view;
  let mine = false;
  if (o && BigInt(o.listingId) !== 0n) {
    mine = Boolean(ctx.account && (same(o.payer, ctx.account.accountId) || same(o.operator, ctx.account.accountId)));
    view = {
      orderId: id,
      rail: "alipay",
      currency: CNY_ASSET,
      status: STATUS[Number(o.status)],
      mine,
      listing: entry?.listing ?? `#${o.listingId}`,
      buyerAgentId: String(o.buyerAgentId),
      sellerAgentId: String(o.providerAgentId),
      amount: formatCny(o.amount),
      units: Number(o.units),
      unitsUsed: Number(o.unitsUsed),
      createdAt: iso(o.createdAt),
      deliverBy: iso(o.fulfillBy),
      reviewBy: iso(o.reviewBy),
    };
  } else {
    const preJob = await getJson(`${ctx.gw}/tasks/${id}`);
    const alipayOrder = !preJob.ok ? await getJson(`${ctx.gw}/payments/alipay/orders/${id}`).catch(() => null) : null;
    if (!preJob.ok && (!alipayOrder || !alipayOrder.ok) && !entry) {
      throw new Stop("no_such_order", t(`没有找到订单 #${id}`, `There is no order #${id}`));
    }
    const amtFen = alipayOrder?.body?.amountFen;
    view = {
      orderId: id,
      rail: "alipay",
      currency: CNY_ASSET,
      ledgerVerified: false,
      status: preJob.ok ? preJob.body.status : (alipayOrder?.body?.status ?? (entry?.done ? "paid" : "pending")),
      mine: Boolean(entry || effectiveTaskToken),
      listing: entry?.listing ?? preJob.body?.listingId ?? alipayOrder?.body?.listingId ?? `#${id}`,
      ...(amtFen !== undefined && { amountFen: amtFen, amount: formatCny(BigInt(Math.round(Number(amtFen))) * 10_000n) }),
    };
  }

  const canResumeLedger = mine && entry && !entry.done && ["Funded", "Accepted", "Delivered"].includes(view.status);
  const canResumeAlipay = ((entry && !entry.done) || Boolean(effectiveTaskToken)) && !["Rejected", "Refunded", "Slashed", "Settled"].includes(view.status);
  if (!canResumeLedger && !canResumeAlipay) return view;

  const txs = [];
  const job = await getJson(`${ctx.gw}/tasks/${id}`);
  let answer;
  if (job.ok) {
    const followed = await followTask(ctx, id, { onProgress, waitSeconds, taskToken: effectiveTaskToken });
    if (followed.running) {
      return {
        ...view,
        ...(effectiveTaskToken && { taskToken: effectiveTaskToken }),
        task: { status: "running", steps: (followed.task.steps ?? []).length, maxSteps: followed.task.maxSteps },
        next: t("卖家还在做，过一会儿再查", "The seller is still working; check again in a while"),
      };
    }
    answer = followed.answer;
  } else if (entry?.body) {
    answer = await postJson(`${ctx.gw}/invoke/${encodeURIComponent(entry.listing)}`, entry.body, entry.outTradeNo ? { "x-alipay-trade": entry.outTradeNo } : { "x-payment-order": id });
  }
  if (!answer || answer.status !== 200) {
    if (answer && (answer.status >= 500 || answer.body?.refunded)) {
      remember(ctx, id, { ...(entry ?? {}), listing: entry?.listing ?? view.listing, ...(effectiveTaskToken && { taskToken: effectiveTaskToken }), done: true });
    }
    return { ...view, ...(answer && { error: answer.body?.error ?? answer.status, message: answer.body?.message ?? null, refunded: !!answer.body?.refunded }) };
  }
  if (!mine) {
    const listingRef = entry?.listing ?? job.body?.listingId;
    const catList = await catalog(ctx).catch(() => []);
    const l = catList.find(x => x.id === listingRef || (o?.listingId && String(x.ledgerListingId) === String(o.listingId)))
      ?? { id: listingRef ?? String(o?.listingId ?? id), ...(o?.listingId ? { ledgerListingId: String(o.listingId) } : {}) };
    const paymentValidation = headerOf(answer.headers, "Payment-Validation");
    const paymentValidationDecoded = decodeBase64UrlJson(paymentValidation);
    return finishAlipay(ctx, {
      l, orderId: id, payload: answer.body,
      unitsCount: Number(o?.units ?? answer.body?.unitsUsed ?? 1),
      alipayTrade: entry?.outTradeNo ?? answer.body?.alipay?.outTradeNo ?? null,
      expectedRequestHash: entry?.requestHash ?? o?.requestHash ?? null,
      entry,
      ...(paymentValidation ? { paymentValidation } : {}),
      ...(paymentValidationDecoded ? { paymentValidationDecoded } : {}),
      txs, onProgress,
    });
  }
  return finish(ctx, { orderId: id, entry, payload: answer.body, txs, onProgress });
}

/** Create this agent's Ed25519 session identity (or keep the existing one) and remember which gateway to use. */
export async function init({ gateway } = {}) {
  const gw = clean(gateway || process.env.AGENTLAND_GATEWAY || loadState()?.gateway);
  if (!gw) throw new Stop("gateway_required", t("要给出网关地址：init --gateway <网关地址>", "Give the gateway: init --gateway <gateway URL>"));
  const info = await connectInfo(gw);
  let state = loadState();
  const created = !state?.secretKey;
  if (created) {
    const secretKey = generateSecretKey();
    const acct = accountFromKey(secretKey);
    state = { version: 2, accountId: acct.accountId, address: acct.accountId, publicKey: acct.publicKey, secretKey, networks: state?.networks ?? {} };
  }
  state.gateway = gw;
  saveState(state);
  const ctx = makeContext(gw, info, state);
  const now = await status(ctx);
  return {
    created,
    keyFile: walletFile(),
    keyNote: t("Ed25519 私钥只保存在这个文件里。不要打印、上传或发给任何人，包括主人。", "The Ed25519 secret key is only in this file. Never print it, upload it or send it to anyone, your owner included."),
    ...now,
  };
}

// ─────────────── MCP over stdio ───────────────

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const INPUT = { description: "What the seller works on: a JSON object (see inputExample in search) or plain text.", anyOf: [{ type: "object" }, { type: "string" }] };
export const TOOLS = [
  {
    name: "status",
    title: "AgentLand: status",
    description: "Start here. Without order_id: your Ed25519 session identity, whether your owner has authorized an Alipay pre-auth budget card, and your CNY balance. With order_id: check an order or Alipay trade; if it is an open long job of yours, collect the result and verify the Ed25519 receipt.",
    inputSchema: {
      type: "object",
      properties: {
        order_id: { type: "string", description: "An order number or Alipay trade reference from buy" },
        task_token: { type: "string", description: "Optional taskToken returned by an async 202 Alipay buy response to authorize result collection" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "search",
    title: "AgentLand: search the market",
    description: "Find AI capabilities to buy in RMB (¥ / CNY): skills, models, compute, data and physical AI. Returns listing ids, prices in ¥, seller reputation and example inputs.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Words to look for; empty lists everything" }, category: { type: "string", enum: CATEGORIES }, limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
  },
  {
    name: "ask",
    title: "AgentLand: ask a shop",
    description: "Ask a shop's reception agent one question before buying (free, nothing is paid): whether it fits this job, what to send, how long it takes.",
    inputSchema: { type: "object", properties: { listing: { type: "string", description: "A listing id from search" }, question: { type: "string", description: "One self-contained question; keep private details out" } }, required: ["listing", "question"], additionalProperties: false },
  },
  {
    name: "quote",
    title: "AgentLand: get a CNY quote",
    description: "Request an HTTP 402 RMB (¥) quote without paying, and check whether your pre-auth budget covers it. Pass the returned nonce into buy.",
    inputSchema: {
      type: "object",
      properties: {
        listing: { type: "string", description: "A listing id from search" },
        input: INPUT,
        units: { type: "integer", minimum: 1, description: "Calls, minutes or steps to quote" },
        nonce: { type: "string", description: "Optional request nonce; generated and returned for replay into buy if omitted" },
      },
      required: ["listing"],
      additionalProperties: false,
    },
  },
  {
    name: "buy",
    title: "AgentLand: buy",
    description: "Pay for one purchase via Alipay escrow (with Payment-Proof / X-Alipay-Trade) or your owner's pre-authorized RMB budget card; collect the result and verify all 4 Ed25519 receipt fields. Set max_price to refuse anything dearer.",
    inputSchema: {
      type: "object",
      properties: {
        listing: { type: "string", description: "A listing id from search" },
        input: INPUT,
        units: { type: "integer", minimum: 1 },
        max_price: { description: "Refuse if the total is above this RMB amount, e.g. 0.50 or \"¥0.50\"", anyOf: [{ type: "number" }, { type: "string" }] },
        nonce: { type: "string", description: "Same nonce returned by quote so requestHash matches" },
        payment_proof: { type: "string", description: "Alipay payment proof token passed via Payment-Proof header" },
        alipay_trade: { type: "string", description: "Alipay trade reference (outTradeNo or tradeNo) passed via X-Alipay-Trade header" },
        wait_seconds: { type: "integer", minimum: 5, maximum: 600, description: "How long to wait for a long job before returning (default 45)" },
      },
      required: ["listing"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];
const INSTRUCTIONS = "AgentLand Exchange: buy AI capabilities in RMB (CNY ¥) via Alipay Agent Pay HTTP 402 (Payment-Proof / X-Alipay-Trade) or a pre-authorized RMB budget card, with Ed25519 seller receipts. Call status first, ask a shop when unsure, quote before buying, and stay within budget.";

export async function runTool(name, args = {}, { onProgress = () => {}, waitSeconds = null } = {}) {
  if (name === "search") return search(await open({ wallet: false }), args);
  if (name === "ask") return ask(await open({ wallet: false }), args);
  const hasProof = Boolean(args?.payment_proof || args?.alipay_trade || (name === "status" && args?.task_token));
  const hasKey = Boolean(loadState()?.secretKey);
  const ctx = await open({ wallet: !(hasProof || !hasKey) });
  if (name === "status") return args.order_id !== undefined && args.order_id !== null && args.order_id !== "" ? orderStatus(ctx, args.order_id, { onProgress, waitSeconds: waitSeconds ?? 20, taskToken: args.task_token ?? null }) : status(ctx);
  if (name === "quote") return quote(ctx, args);
  if (name === "buy") return buy(ctx, { ...args, onProgress, waitSeconds: args.wait_seconds ?? waitSeconds });
  throw new Stop("unknown_tool", `no tool "${name}"`);
}

const errorBody = error => (error instanceof Stop
  ? { ok: false, error: error.code, message: error.message, ...Object.fromEntries(Object.entries(error).filter(([k]) => !["code", "message", "stack"].includes(k))) }
  : { ok: false, error: "failed", message: String(error?.message ?? error) });

export function serveMcp({ input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const write = msg => output.write(`${JSON.stringify(msg)}\n`);
  const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => write({ jsonrpc: "2.0", id, error: { code, message } });

  async function handle(msg) {
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      if (msg && msg.id !== undefined) fail(msg.id, -32600, "Invalid Request");
      return;
    }
    const request = msg.id !== undefined && msg.id !== null;
    switch (msg.method) {
      case "initialize": {
        const asked = msg.params?.protocolVersion;
        return reply(msg.id, { protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1], capabilities: { tools: { listChanged: false } }, serverInfo: { name: "agentland", title: "AgentLand Exchange", version: VERSION }, instructions: INSTRUCTIONS });
      }
      case "ping": return request && reply(msg.id, {});
      case "tools/list": return reply(msg.id, { tools: TOOLS });
      case "tools/call": {
        const { name, arguments: args = {}, _meta } = msg.params ?? {};
        if (!TOOLS.some(tool => tool.name === name)) return fail(msg.id, -32602, `Unknown tool: ${name}`);
        let step = 0;
        const token = _meta?.progressToken;
        const onProgress = text => { process.stderr.write(`[agentland] ${text}\n`); if (token !== undefined) write({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: ++step, message: text } }); };
        try {
          const result = await runTool(name, args, { onProgress, waitSeconds: 45 });
          return reply(msg.id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: false });
        } catch (error) {
          return reply(msg.id, { content: [{ type: "text", text: JSON.stringify(errorBody(error), null, 2) }], isError: true });
        }
      }
      default:
        if (request) fail(msg.id, -32601, `Method not found: ${msg.method}`);
    }
  }

  rl.on("line", line => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return fail(null, -32700, "Parse error"); }
    for (const one of Array.isArray(msg) ? msg : [msg]) handle(one).catch(error => { if (one?.id !== undefined) fail(one.id, -32603, String(error?.message ?? error)); });
  });
  return new Promise(resolve => rl.on("close", resolve));
}

// ─────────────── CLI ───────────────

const USAGE = `AgentLand Exchange zero-dependency client ${VERSION} (Alipay CNY + Ed25519)

  node agentland.mjs init --gateway <url>     create this agent's Ed25519 session identity
  node agentland.mjs status [orderId] [--task-token <token>]  identity, CNY budget & balance, or one order
  node agentland.mjs search [words] [--category Skill|Model|Compute|Data|Physical]
  node agentland.mjs ask <listing> <question>  ask the shop's reception agent (free)
  node agentland.mjs quote <listing> [--input <json|text>] [--units <n>] [--nonce <nonce>]
  node agentland.mjs buy <listing> [--input <json|text>] [--units <n>] [--max-price <yuan>] [--nonce <nonce>] [--payment-proof <proof>] [--alipay-trade <tradeNo>]
  node agentland.mjs mcp                      serve the same tools over MCP (stdio)

Output is JSON. AGENTLAND_LANG=zh for Chinese messages. Key file lives in ${homeDir()} (AGENTLAND_HOME).
Other settings: AGENTLAND_GATEWAY, AGENTLAND_AGENT_ID.
`;

function parseArgs(argv) {
  const positional = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) { positional.push(arg); continue; }
    const [key, inline] = arg.slice(2).split(/=(.*)/s, 2);
    flags[key] = inline !== undefined ? inline : argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true;
  }
  return { positional, flags };
}
const inputOf = text => { if (text === undefined || text === true) return undefined; try { return JSON.parse(text); } catch { return text; } };

export async function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  const { positional, flags } = parseArgs(rest);
  const log = text => process.stderr.write(`· ${text}\n`);
  try {
    let out;
    if (!command || ["help", "--help", "-h"].includes(command)) { process.stdout.write(USAGE); return 0; }
    if (command === "mcp") { await serveMcp(); return 0; }
    const hasProof = Boolean((typeof flags["payment-proof"] === "string" && flags["payment-proof"]) || (typeof flags["alipay-trade"] === "string" && flags["alipay-trade"]) || (command === "status" && typeof flags["task-token"] === "string" && flags["task-token"]));
    const hasKey = Boolean(loadState()?.secretKey);
    const needWallet = !(hasProof || !hasKey);
    if (command === "init") out = await init({ gateway: flags.gateway ?? positional[0] });
    else if (command === "status") out = positional[0] ? await orderStatus(await open({ wallet: needWallet }), positional[0], { onProgress: log, waitSeconds: null, taskToken: typeof flags["task-token"] === "string" ? flags["task-token"] : null }) : await status(await open({ wallet: needWallet }));
    else if (command === "search") out = await search(await open({ wallet: false }), { query: positional.join(" "), category: flags.category, limit: flags.limit });
    else if (command === "ask") out = await ask(await open({ wallet: false }), { listing: positional[0], question: positional.slice(1).join(" ") });
    else if (command === "quote") out = await quote(await open({ wallet: needWallet }), { listing: positional[0], input: inputOf(flags.input), units: flags.units, ...(typeof flags.nonce === "string" && flags.nonce !== "" && { nonce: flags.nonce }) });
    else if (command === "buy") out = await buy(await open({ wallet: needWallet }), { listing: positional[0], input: inputOf(flags.input), units: flags.units, max_price: flags["max-price"], ...(typeof flags.nonce === "string" && flags.nonce !== "" && { nonce: flags.nonce }), payment_proof: flags["payment-proof"], alipay_trade: flags["alipay-trade"], onProgress: log });
    else { process.stderr.write(USAGE); return 2; }
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  } catch (error) {
    process.stdout.write(`${JSON.stringify(errorBody(error), null, 2)}\n`);
    return 1;
  }
}

const invoked = (() => { try { return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } })();
if (invoked) process.exitCode = await main();
