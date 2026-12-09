// Talking to your agent. One component, two skins: "page" (the Chat tab of My Agent) and "game" (the dock at the
// foot of the office's floor, which stays under whatever page lies over it). Everything shown comes from
// the session's event log (agent/lib/chat.ts): the model's words stream in, each tool call becomes a step on the
// trail and a card whose body is drawn from the tool's own structured result — not from what the model says.
import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { assetLabel, sha256Hex, unitLabel } from "../../shell/lib/ledger";
import { fetchArtifactBytes, isCustomer, saveArtifact, signIn, signOut, useAgentAuth } from "../lib/agentAuth";
import { devSigner, useIdentity, writeExchange } from "../../shell/lib/identity";
import { go } from "../../shell/lib/hooks";
import { useAccount } from "../../shell/lib/account";
import { CHAT_UPLOAD_LIMIT, artifactImage, chatModel, newConversation, useChat, useConversations, useCurrentSession, type Artifact, type ChatItem, type ListingRow, type RemoteTask, type SentFile, type ToolView } from "../lib/chat";
import { colon, count, getLang, pick, tr, type Bi } from "../../shell/lib/i18n";
import { IS_ALIPAY, IS_LOCAL } from "../../shell/lib/config";
import { collectDropped, fromInput, type Dropped } from "../../market/lib/sell";
import { ASSET_COLOR } from "../../shell/components/ui";
import { AgentFace } from "./AgentFace";
import { AgentSignIn } from "./AgentSignIn";
import { OwnerActionCard } from "./OwnerActionCard";
import { SiteView } from "./SiteViews";
import { ConversationMenu } from "./Conversations";
import { WorkspaceImage } from "./WorkspaceImage";
import { Icon, stepHint, stepOpen, type ToolItem } from "./steps";
import { useProfile } from "../lib/profile";
import { fileName, fileSize, upload, work, type FlatFile } from "../workbench/api";
import { Md } from "../workbench/Md";
import { closeBench, filesChanged, openBench, showBrowser, showTab, showTerminal, usePrefs } from "../workbench/store";

type Variant = "page" | "game";
type Props = {
  variant?: Variant;
  session?: string;
  /** game: the thread can be folded away; the composer always stays */
  open?: boolean;
  onToggle?: (open: boolean) => void;
  /** game: focus a shop instead of leaving for its page */
  onListing?: (catalogId: string) => void;
  onEvent?: (e: { type: string; [k: string]: any }, replay: boolean) => void;
  /** game: things worth asking about the page that lies over the floor, offered in place of the usual one-click asks */
  asks?: string[];
  /** game: something waiting for the owner (the agent's suggestions), shown just above the message box */
  hint?: ReactNode;
  /** a button in the header that opens the list of conversations; "narrow": only while no list fits beside the chat */
  menu?: boolean | "narrow";
  /** a workbench sits beside this chat: the header gets the button that opens and closes it */
  bench?: boolean;
  className?: string;
};

const fold = (text: string, n = 90) => (text.length > n ? `…${text.slice(-n)}` : text);
const num = (v: unknown) => {
  const n = parseFloat(String(v ?? "").replace(/[^0-9.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
};
const rmb = (v: unknown) => {
  const s = String(v ?? "0");
  return s.startsWith("¥") ? s : `¥${s}`;
};
const lang = () => getLang();
const nameOf = (v: { name: string; nameEn: string }) => (lang() === "en" ? v.nameEn || v.name : v.name);

// ── per-view bodies ---------------------------------------------------------------------------

function AuditBadge({ audit, caught }: { audit: string; caught: number }) {
  if (audit === "slashed" || caught > 0) return <span className="stamp text-seal-deep">{tr("作假被罚", "Slashed")}</span>;
  if (audit === "passed") return <span className="stamp text-ok">{tr("抽查通过", "Audit passed")}</span>;
  if (audit === "never-audited") return <span className="stamp text-wait">{tr("未抽查", "Not audited")}</span>;
  return null;
}

function Listings({ view, onListing }: { view: Extract<ToolView, { kind: "listings" }>; onListing?: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const rows = all ? view.listings : view.listings.slice(0, 6);
  const open = (l: ListingRow) => (onListing ? onListing(l.id) : (window.location.hash = `/listing/${encodeURIComponent(l.id)}`));
  return (
    <div>
      <div className="grid gap-1.5 @md:grid-cols-2">
        {rows.map((l, i) => (
          <button key={l.id} type="button" onClick={() => open(l)} style={{ animationDelay: `${i * 55}ms` }}
            className={`pop flex flex-col gap-1 rounded-lg border bg-paper px-2.5 py-2 text-left transition hover:border-ink ${l.audit === "slashed" || l.caught ? "border-seal/50 opacity-70" : "border-line"}`}>
            <span className="flex items-center gap-1.5 text-[13px] font-semibold leading-tight">
              <span className="size-2 shrink-0 rounded-full" style={{ background: ASSET_COLOR[l.assetType] }} />
              <span className="truncate">{nameOf(l)}</span>
              {l.hosted && <span className="stamp text-skill" title={tr("交给它整件任务，由卖家的 Agent 在云端完成", "Hand it a whole task; the seller's agent does it server-side")}>{tr("云端 Agent", "Hosted agent")}</span>}
              {l.mine && <span className="stamp text-model">{tr("我的", "Mine")}</span>}
            </span>
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-mute">
              <span className="num font-semibold text-ink">{l.price}</span><span>/ {unitLabel(l.unit)}</span>
              <span>{tr("押", "stake")} <span className="num">{l.stake}</span></span>
              {l.hosted && l.stepBudget && <span>{tr(`默认 ${l.stepBudget} 步`, `${l.stepBudget} steps by default`)}</span>}
              <span>{l.sold > 0 ? tr(`成交 ${l.sold}`, `${l.sold} sold`) : tr("新店", "new")}</span>
              <AuditBadge audit={l.audit} caught={l.caught} />
            </span>
          </button>
        ))}
      </div>
      {view.listings.length > 6 && (
        <button type="button" onClick={() => setAll(!all)} className="mt-1.5 text-[12px] font-semibold text-mute underline underline-offset-2">
          {all ? tr("收起", "Show fewer") : tr(`还有 ${view.listings.length - 6} 家`, `${view.listings.length - 6} more`)}
        </button>
      )}
    </div>
  );
}

const CHECKS = (): string[] => [tr("卖家签名", "Seller signature"), tr("模型指纹", "Fingerprint"), tr("请求哈希", "Request hash"), tr("输出哈希", "Output hash")];
const RECEIPT_STAMP: Record<Extract<ToolView, { kind: "receipt" }>["status"], [string, string, string]> = {
  settled: ["已结算", "SETTLED", "text-ok"],
  "awaiting-review": ["待验收", "IN REVIEW", "text-wait"],
  challenged: ["已挑战", "CHALLENGED", "text-seal-deep"],
  refunded: ["已退款", "REFUNDED", "text-mute"],
  "refund-pending": ["待退款", "REFUND PENDING", "text-wait"],
  failed: ["交付失败", "DELIVERY FAILED", "text-seal-deep"],
};
/** The other agent's working log: what it did, never how (the seller's method stays on its side). */
function RemoteSteps({ steps, live = false }: { steps: RemoteTask["steps"]; live?: boolean }) {
  return (
    <ol className="space-y-0.5">
      {steps.map((s, i) => (
        <li key={i} className="rise flex items-center gap-1.5 text-[12px] text-ink-2">
          <span className={`grid size-4 shrink-0 place-items-center rounded-full text-[9.5px] font-bold ${live && i === steps.length - 1 ? "ring bg-seal text-card" : "bg-rule text-ink-2"}`}>{i + 1}</span>
          {pick(s.label)}
        </li>
      ))}
    </ol>
  );
}

const PptxPreview = lazy(() => import("../workbench/viewers/Docs").then(m => ({ default: m.PptxView })));
const PdfPreview = lazy(() => import("../workbench/viewers/Docs").then(m => ({ default: m.PdfView })));
const DocxPreview = lazy(() => import("../workbench/viewers/Docs").then(m => ({ default: m.DocxView })));

const PREVIEW_KIND = (name: string): "pptx" | "pdf" | "docx" | "image" | "text" => {
  const n = name.toLowerCase();
  if (n.endsWith(".pptx")) return "pptx";
  if (n.endsWith(".pdf")) return "pdf";
  if (n.endsWith(".docx")) return "docx";
  if (/\.(png|jpe?g|gif|webp|svg)$/.test(n)) return "image";
  return "text";
};

function ArtifactPreview({ file }: { file: Artifact }) {
  const kind = PREVIEW_KIND(file.name);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (kind === "text") return;
    let alive = true;
    let url: string | null = null;
    setBytes(null); setImgUrl(null); setErr(null);
    fetchArtifactBytes(file.url).then(data => {
      if (!alive) return;
      if (kind === "image") {
        const mime = file.name.toLowerCase().endsWith(".svg") ? "image/svg+xml" : "image/png";
        url = URL.createObjectURL(new Blob([data.slice().buffer], { type: mime }));
        setImgUrl(url);
      } else {
        setBytes(data);
      }
    }, e => { if (alive) setErr((e as Error)?.message || String(e)); });
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [file.url, file.name, kind]);

  if (kind === "text") {
    return (
      <pre className="rise mt-2 max-h-64 select-text overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-paper px-3 py-2 font-sans text-[12.5px] leading-relaxed text-ink">
        {file.preview || tr("（二进制文件，点 ↓ 下载）", "(binary file, use ↓ to download)")}{file.preview.length >= 4000 ? "\n…" : ""}
      </pre>
    );
  }
  if (err) return <div className="mt-2 rounded-lg border border-seal/40 bg-paper px-3 py-2 text-[12px] text-seal-deep">{err}</div>;
  if (kind === "image") {
    return imgUrl ? (
      <div className="rise mt-2 overflow-hidden rounded-lg border border-line bg-paper p-2 text-center">
        <img src={imgUrl} alt={file.name} className="mx-auto max-h-72 rounded object-contain" />
      </div>
    ) : <div className="mt-2 rounded-lg border border-line bg-paper px-3 py-4 text-center text-[12px] text-mute">{tr("正在加载图片…", "Loading image…")}</div>;
  }
  if (!bytes) return <div className="mt-2 rounded-lg border border-line bg-paper px-3 py-4 text-center text-[12px] text-mute">{tr("正在加载预览…", "Loading preview…")}</div>;
  return (
    <div className="rise mt-2 h-[320px] overflow-hidden rounded-lg border border-line bg-paper">
      <Suspense fallback={<div className="grid h-full place-items-center text-[12px] text-mute">{tr("正在渲染预览…", "Rendering preview…")}</div>}>
        {kind === "pptx" && <PptxPreview bytes={bytes} />}
        {kind === "pdf" && <PdfPreview bytes={bytes} />}
        {kind === "docx" && <DocxPreview bytes={bytes} />}
      </Suspense>
    </div>
  );
}

function ArtifactPicture({ file, onError }: { file: Artifact; onError: (msg: string) => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    let live = true;
    setSrc(null); setFailed(null);
    artifactImage(file.url).then(u => { if (live) setSrc(u); }, e => { if (live) setFailed(e.message); });
    return () => { live = false; };
  }, [file.url]);
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-paper">
      {src ? (
        <button type="button" onClick={() => setZoom(true)} className="block w-full bg-stage/5" title={tr("点击放大查看工程图", "Click to zoom")}>
          <img src={src} alt={file.label ?? file.name} className="max-h-72 w-full object-contain" />
        </button>
      ) : failed ? (
        <div className="px-3 py-4 text-[12px] text-mute">{file.name} · {failed}</div>
      ) : (
        <div className="h-40 w-full animate-pulse bg-rule" />
      )}
      <div className="flex items-center justify-between gap-2 border-t border-line px-2.5 py-1.5 text-[11.5px]">
        <span className="min-w-0 truncate font-semibold text-ink-2">{file.label ?? file.name} <span className="num font-normal text-mute">· {(file.bytes / 1024).toFixed(1)} KB</span></span>
        <button type="button" onClick={() => saveArtifact(file.url, file.name).catch(e => onError(e.message))} className="shrink-0 font-semibold text-seal underline underline-offset-2">{tr("下载", "Download")}</button>
      </div>
      {zoom && src && (
        <div role="dialog" aria-label={file.label ?? file.name} onClick={() => setZoom(false)} className="fixed inset-0 z-50 grid cursor-zoom-out place-items-center bg-ink/80 p-6">
          <img src={src} alt={file.label ?? file.name} className="max-h-full max-w-full rounded-lg bg-paper object-contain shadow-2xl" />
        </div>
      )}
    </div>
  );
}

function Artifacts({ files }: { files: Artifact[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!files.length) return null;
  const isImg = (f: Artifact) => Boolean(f.mime?.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg)$/i.test(f.name));
  const images = files.filter(isImg);
  const others = files.filter(f => !isImg(f));
  return (
    <div className="mt-3 space-y-2.5">
      <div className="text-[11.5px] font-semibold text-mute">{tr("带回来的文件", "Files it brought back")}</div>
      {images.length > 0 && (
        <div className={`grid gap-2.5 ${images.length > 1 ? "@md:grid-cols-2" : ""}`}>
          {images.map(f => <ArtifactPicture key={f.name} file={f} onError={m => setErr(m)} />)}
        </div>
      )}
      {others.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {others.map(f => (
            <span key={f.name} className="inline-flex items-center overflow-hidden rounded-md border border-ink bg-card text-[12px]">
              <button type="button" onClick={() => setOpen(open === f.name ? null : f.name)} className={`px-2 py-1 font-semibold hover:bg-rule ${open === f.name ? "bg-rule" : ""}`}>{f.name} <span className="num font-normal text-mute">{f.bytes < 1024 ? `${f.bytes} B` : `${(f.bytes / 1024).toFixed(1)} KB`}</span></button>
              <button type="button" onClick={() => { setErr(null); saveArtifact(f.url, f.name).catch(e => setErr(e.message)); }} className="border-l border-ink px-2 py-1 text-seal hover:bg-rule" aria-label={tr(`下载 ${f.name}`, `Download ${f.name}`)} title={tr("下载完整文件", "Download the full file")}>↓</button>
            </span>
          ))}
        </div>
      )}
      {others.filter(f => f.name === open).map(f => <ArtifactPreview key={f.name} file={f} />)}
      {err && <div role="alert" className="mt-1.5 text-[12px] text-seal-deep">{err}</div>}
    </div>
  );
}

const REFUND_WHY = (reason?: string): string => ({
  cancelled: tr("你已叫停任务。", "You stopped the task."),
  expired: tr("任务未能在步数预算内完成。", "The task ran out of steps before delivery."),
}[reason ?? ""] ?? tr("卖家未交付。", "The seller did not deliver."))
  + " " + tr("退款或托管资金释放已确认，详情见订单页。", "The refund or escrow release is confirmed. See the order for details.");

function Receipt({ view }: { view: Extract<ToolView, { kind: "receipt" }> }) {
  const identity = useIdentity();
  const [done, setDone] = useState<null | "settled" | "challenged" | "later">(null);
  const [busy, setBusy] = useState<null | "confirm" | "challenge">(null);
  const [err, setErr] = useState<string | null>(null);
  const out = view.output as { text?: string } | string | null;
  const text = out == null ? null : typeof out === "string" ? out : typeof out.text === "string" ? out.text : JSON.stringify(out, null, 1);
  const status = done === "later" ? view.status : done ?? view.status;
  const [zh, en, color] = RECEIPT_STAMP[status] ?? RECEIPT_STAMP.settled;
  const deliveryFailed = view.status === "refunded" || view.status === "refund-pending" || view.status === "failed";
  const showEscrow = (view.status === "refund-pending" || view.status === "failed") && view.escrowed != null;
  const amount = showEscrow ? view.escrowed : view.paid;
  const failureText = view.status === "refunded" ? REFUND_WHY(view.reason)
    : view.status === "refund-pending" ? (view.pendingManual
      ? tr("任务未交付，退款待人工处理。", "The task did not deliver. The refund is pending manual processing.")
      : tr("任务未交付，退款处理中。", "The task did not deliver. The refund is pending."))
    : tr("任务未交付，请查看订单的付款状态。", "The task did not deliver. Check the order for its payment status.");
  const wallet = identity.wallet ?? (identity.mode === "local" ? devSigner("owner") : null);
  async function settle(action: "confirm" | "challenge") {
    if (!wallet || busy) return;
    setBusy(action); setErr(null);
    try {
      if (action === "confirm") await writeExchange(wallet, "confirmDelivery", [BigInt(view.orderId)]);
      else await writeExchange(wallet, "challenge", [BigInt(view.orderId), sha256Hex(`owner-challenge:${view.orderId}:${Date.now()}`)]);
      setDone(action === "confirm" ? "settled" : "challenged");
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(null);
    }
  }
  return (
    <div className="receipt rise relative px-4 py-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[13.5px] font-bold"><span className="size-2 rounded-full" style={{ background: ASSET_COLOR[view.assetType] }} /><span className="truncate">{nameOf(view)}</span></div>
          <div className="mt-0.5 text-[11.5px] text-mute">{tr("订单", "Order")} <span className="num">#{view.orderId}</span> · {assetLabel(view.assetType)} · {view.units} × {unitLabel(view.unit)}</div>
        </div>
        <div className="text-right">
          <div className="num text-[17px] font-bold leading-none">{!String(amount).startsWith("¥") ? `¥${amount}` : amount}</div>
          <div className="text-[10.5px] tracking-wider text-mute">{showEscrow ? tr("原托管金额", "Original escrow") : tr("人民币", "RMB")}</div>
        </div>
      </div>
      {!deliveryFailed && (
        <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 border-y border-dashed border-line py-2 text-[12px] @lg:grid-cols-4">
          {CHECKS().map((c, i) => (
            <span key={c} className="flex items-center gap-1 text-ink-2">
              <svg viewBox="0 0 16 16" className={`size-3.5 ${view.verified ? "tick text-ok" : "text-seal-deep"}`} fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path style={{ animationDelay: `${200 + i * 160}ms` }} d={view.verified ? "M3 8.500 6.500 12 13 4.500" : "M4 4l8 8M12 4l-8 8"} />
              </svg>{c}
            </span>
          ))}
        </div>
      )}
      {view.hosted && !deliveryFailed && view.unitsUsed != null && (
        <div className="rise mt-3 rounded-lg bg-paper px-3 py-2 text-[12px] text-ink-2">
          <div className="flex items-center justify-between"><span>{tr("步数", "Steps")}</span><span className="num"><b className="text-ink">{view.unitsUsed}</b> / {view.units}</span></div>
          <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-rule"><div className="h-full rounded-full bg-skill transition-all duration-700" style={{ width: `${Math.min(100, (view.unitsUsed / view.units) * 100)}%` }} /></div>
          <div className="mt-1.5">{tr(`先托管 ${view.escrowed}，按实际 ${view.unitsUsed} 步收 ${view.paid}，没用的 ${(num(view.escrowed) - num(view.paid)).toFixed(6).replace(/\.?0+$/, "")} 结算时退回。`, `Escrowed ${view.escrowed}; charged ${view.paid} for the ${view.unitsUsed} steps used; the unused ${(num(view.escrowed) - num(view.paid)).toFixed(6).replace(/\.?0+$/, "")} comes back on settlement.`)}{view.usage?.durationMs ? <span className="num text-mute"> · {(view.usage.durationMs / 1000).toFixed(1)}s</span> : null}</div>
        </div>
      )}
      {text && <pre className="mt-3 max-h-56 select-text overflow-auto whitespace-pre-wrap break-words font-sans text-[13.5px] leading-relaxed text-ink">{rich(text)}</pre>}
      {!!view.artifacts?.length && <Artifacts files={view.artifacts} />}
      {deliveryFailed && <p className="mt-2 text-[12.5px] text-ink-2">{failureText}{view.message ? <span className="text-mute"> ({view.message})</span> : null}</p>}
      {deliveryFailed && !!view.steps?.length && <div className="mt-2"><RemoteSteps steps={view.steps} /></div>}
      {view.status === "awaiting-review" && done === null && (
        <div className="mt-3">
          <p className="text-[12.5px] leading-relaxed text-ink-2">{tr("东西已经交付。托管里的钱还没给卖家。点确认就按 90 / 5 / 5 放款。不点的话，复核期过后也会自动放。", "The delivery already arrived. The escrow has not been paid to the seller yet. Confirm releases it 90 / 5 / 5. Leaving it settles on its own when the review window closes.")}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" disabled={!!busy || !wallet} onClick={() => settle("confirm")} className="rounded-lg border-2 border-ink bg-seal px-3.5 py-1.5 text-[13px] font-bold text-card shadow-[0_3px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none disabled:opacity-50">{busy === "confirm" ? tr("确认中", "Confirming") : tr("确认收货", "Confirm delivery")}</button>
            <button type="button" disabled={!!busy || !wallet} onClick={() => settle("challenge")} className="rounded-lg border-2 border-ink bg-card px-3.5 py-1.5 text-[13px] font-bold shadow-[0_3px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none disabled:opacity-50">{busy === "challenge" ? tr("提交中", "Filing") : tr("发起挑战", "Challenge")}</button>
            <button type="button" disabled={!!busy} onClick={() => setDone("later")} className="rounded-lg border-2 border-ink bg-card px-3.5 py-1.5 text-[13px] font-bold text-ink-2 shadow-[0_3px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none">{tr("先放着", "Leave it")}</button>
          </div>
          {!wallet && <p className="mt-1.5 text-[12px] text-mute">{tr("先用主人的账户连接，才能放款或挑战。", "Connect the owner's account before releasing the payment or challenging.")}</p>}
          {err && <p role="alert" className="mt-1.5 text-[12px] text-seal-deep">{err}</p>}
        </div>
      )}
      {done === "later" && <p className="mt-2 text-[12.5px] text-ink-2">{tr("先放着。复核期过后，这笔会自动结算。", "Left for now. It settles on its own when the review window closes.")}</p>}
      <div className="mt-3 flex items-end justify-between">
        <a href={`#/order/${view.orderId}`} className="text-[12px] font-semibold text-seal underline underline-offset-2">{deliveryFailed ? tr("查看订单 →", "View order →") : tr("查看验真回执 →", "View receipt →")}</a>
        <span className={`stamp-big stamp-in !text-[13px] ${color}`}>{lang() === "en" ? en : zh}</span>
      </div>
    </div>
  );
}

function Bar({ label, value, of }: { label: string; value: string; of?: string }) {
  const o = num(of);
  const pct = of && o > 0 ? Math.max(0, Math.min(100, (num(value) / o) * 100)) : null;
  return (
    <div className="min-w-0 flex-1">
      <div className="flex justify-between text-[11.5px]"><span className="text-mute">{label}</span><span className="num font-semibold">{value}</span></div>
      {pct !== null && <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-rule"><div className="h-full rounded-full bg-ok transition-all duration-700" style={{ width: `${pct}%` }} /></div>}
    </div>
  );
}

function Body({ item, onListing }: { item: ToolItem; onListing?: (id: string) => void }) {
  const v = item.view;
  if (!v) return null;
  const line = (children: ReactNode) => <div className="rise text-[12.5px] leading-relaxed text-ink-2">{children}</div>;
  switch (v.kind) {
    case "listings": return <Listings view={v} onListing={onListing} />;
    case "receipt": return <Receipt view={v} />;
    case "quote": return (
      <div className="rise space-y-1.5 text-[12.5px] leading-relaxed text-ink-2">
        <div>
          <span className="font-semibold text-ink">{nameOf(v)}</span> {tr("报价", "quotes")} <span className="num font-bold text-ink">{rmb(v.amount)}</span>
          {" · "}{tr("预算还剩", "budget left")} <span className="num">{IS_ALIPAY ? rmb(v.budgetLeft) : v.budgetLeft}</span>
          {v.escrowBalance != null && <>{" · "}{tr("备付金", "balance")} <span className="num font-semibold text-ink">{rmb(v.escrowBalance)}</span></>}
          {" "}{v.withinBudget ? <span className="stamp text-ok">{tr("额度内", "Within budget")}</span> : <span className="stamp text-seal-deep">{tr("超额度", "Over budget")}</span>}
          {v.enoughBalance === false && <>{" "}<span className="stamp text-wait">{tr("备付金不足", "Low balance")}</span></>}
        </div>
        {(v.enoughBalance === false || v.alipay?.checkoutUrl) && (
          <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
            {v.enoughBalance === false && (
              <button type="button" onClick={() => go("/agent/budget")} className="rounded-md border border-ink bg-seal px-2.5 py-1 font-semibold text-card hover:bg-seal-deep">
                {tr("去充值额度卡 →", "Top up pre-auth card →")}
              </button>
            )}
            {v.alipay?.checkoutUrl && (
              <a href={v.alipay.checkoutUrl} target="_blank" rel="noopener noreferrer" className="rounded-md border border-ink bg-paper px-2.5 py-1 font-semibold text-ink hover:bg-rule">
                {tr("打开支付宝收银台 ↗", "Open Alipay Checkout ↗")}
              </a>
            )}
            {v.alipay?.outTradeNo && <span className="num text-[11px] text-mute">{v.alipay.outTradeNo}</span>}
          </div>
        )}
      </div>
    );
    case "shop-answer": return (
      <div className="rise space-y-1.5 text-[12.5px] leading-relaxed">
        <div className="ml-6 rounded-lg rounded-tr-sm bg-paper px-2.5 py-1.5 text-ink-2"><span className="text-mute">{tr("问", "Asked")} · </span>{v.question}</div>
        <div className="mr-6 rounded-lg rounded-tl-sm border border-line bg-card px-2.5 py-1.5 text-ink">
          <div className="mb-0.5 flex items-center gap-2 text-[11px] text-mute">
            <span>{tr(`「${v.name}」的接待 Agent`, `Reception agent of "${v.nameEn}"`)} · {v.by === "platform" ? tr("平台托管", "hosted by the platform") : tr("卖家自己的 Agent", "the seller's own agent")}</span>
            <span className={`stamp ${v.fit === "yes" ? "text-ok" : v.fit === "no" ? "text-seal-deep" : "text-wait"}`}>{v.fit === "yes" ? tr("能做", "Fits") : v.fit === "no" ? tr("不合适", "Not a fit") : tr("不确定", "Not sure")}</span>
          </div>
          {v.answer}
        </div>
      </div>
    );
    case "audit": return (
      <div className="rise flex items-center gap-3">
        <span className={`stamp-big stamp-in !text-[13px] ${v.status === "passed" ? "text-ok" : "text-seal-deep"}`}>{v.status === "passed" ? tr("通过", "PASSED") : v.status === "slashed" ? tr("罚没", "SLASHED") : v.status}</span>
        <span className="text-[12.5px] leading-relaxed text-ink-2">{v.status === "passed"
          ? tr(`神秘顾客用一道保密考题买了一次，「${v.name}」答对了。`, `The mystery shopper bought once with a secret question, and “${v.nameEn}” answered correctly.`)
          : tr(`「${v.name}」答错了保密考题，押金当场被罚没。`, `“${v.nameEn}” got the secret question wrong, and its stake was slashed on the spot.`)}
          {v.orderId && <> <a className="font-semibold text-seal underline underline-offset-2" href={`#/order/${v.orderId}`}>{tr("订单", "Order")} #{v.orderId}</a></>}</span>
      </div>
    );
    case "status": return (
      <div className="rise space-y-2.5">
        <div className="flex flex-wrap gap-4">
          <Bar label={tr("总预算剩余", "Budget left")} value={v.budget.totalLeft} />
          <Bar label={tr("今日剩余", "Left today")} value={v.budget.todayLeft} />
          <Bar label={tr("单笔上限", "Per-order cap")} value={v.budget.perOrderCap} />
          {v.budget.balance != null && <Bar label={tr("备付金余额", "Escrow balance")} value={v.budget.balance} />}
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
          <span className={`stamp ${v.budget.active ? "text-ok" : "text-seal-deep"}`}>{v.budget.active ? tr("授权生效中", "Mandate active") : tr("授权失效", "Mandate inactive")}</span>
          {v.budget.active && v.budget.hasBalance === false && (
            <>
              <span className="stamp text-wait">{tr("备付金余额 ¥0", "Escrow balance ¥0")}</span>
              <button type="button" onClick={() => go("/agent/budget")} className="font-semibold text-seal underline underline-offset-2 hover:text-seal-deep">{tr("去充值额度卡 →", "Top up card →")}</button>
            </>
          )}
          {num(v.withdrawable) > 0 && <span className="stamp text-wait">{tr("可提", "Withdrawable")} {v.withdrawable}</span>}
          {v.myListings.length > 0 && <span className="stamp text-model">{tr(`在卖 ${v.myListings.length} 件`, `${v.myListings.length} on sale`)}</span>}
          {v.rules.length > 0 && <span className="stamp text-mute">{tr(`${v.rules.length} 条规矩`, count(v.rules.length, "rule"))}</span>}
        </div>
        {v.suggestions.length > 0 && <ul className="space-y-0.5 text-[12px] text-ink-2">{v.suggestions.slice(0, 4).map((s, i) => <li key={i}>· {pick(s)}</li>)}</ul>}
      </div>
    );
    case "order": return line(<>{tr("订单", "Order")} <a className="num font-semibold text-seal underline underline-offset-2" href={`#/order/${v.orderId}`}>#{v.orderId}</a> {v.status === "settled" ? tr("已确认结算", "confirmed and settled") : tr("已挑战，等平台裁决", "challenged, waiting for the platform")}</>);
    case "demand": return line(<>{tr("需求单", "Demand")} <span className="num font-semibold">#{v.demandId}</span> {tr("已发布，最高出", "is posted, up to")} <span className="num">{rmb(v.maxPrice)}</span>{colon()}{v.description}</>);
    case "listing": return (
      <div className="rise flex items-center justify-between gap-3 rounded-lg border border-line bg-paper px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[13px] font-bold"><span className="size-2 rounded-full" style={{ background: ASSET_COLOR[v.assetType] }} /><span className="truncate">{nameOf(v)}</span></div>
          <div className="text-[11.5px] text-mute">{v.hosted && <>{tr("云端 Agent 托管", "Hosted agent")} · </>}<span className="num">{rmb(v.price)}</span> / {v.unit ? unitLabel(v.unit) : v.hosted ? tr("步", "step") : tr("买断", "one-time")}{v.hosted && v.stepBudget ? <> · {tr(`默认 ${v.stepBudget} 步`, `${v.stepBudget} steps by default`)}</> : null} · {tr("押金", "stake")} <span className="num">{rmb(v.stake)}</span> · {tr("编号", "ID")} <span className="num">#{v.ledgerListingId}</span></div>
        </div>
        <a href={`#/listing/${encodeURIComponent(v.listingId)}`} className="stamp-in stamp shrink-0 text-ok">{tr("已上架 →", "Listed →")}</a>
      </div>
    );
    case "listing-cancelled": return line(tr(`「${v.name}」没有上架：你没签名。`, `“${v.nameEn}” was not listed: you didn't sign.`));
    case "withdraw": return line(num(v.amount) > 0 ? tr(`已把 ${rmb(v.amount)} 领回账户。`, `Withdrew ${rmb(v.amount)} to the account.`) : tr("金库里没有待领的钱。", "Nothing waiting in the vault."));
    case "rules": return <ul className="rise space-y-0.5 text-[12.5px] text-ink-2">{v.rules.map(r => <li key={r.id} className={r.id === v.added ? "font-semibold text-ink" : ""}>· {r.text}</li>)}{v.rules.length === 0 && <li>{tr("现在没有长期规矩。", "No standing rules now.")}</li>}</ul>;
    case "error": return line(
      <span className="text-seal-deep">
        {v.message}
        {/InsufficientBalance|备付金|余额不足/i.test(v.message) && (
          <>{" "}<button type="button" onClick={() => go("/agent/budget")} className="font-semibold text-seal underline underline-offset-2 hover:text-seal-deep">{tr("去预授权额度卡充值 →", "Top up pre-auth card →")}</button></>
        )}
      </span>
    );
    default: return <SiteView view={v} />;
  }
}

/** What a step looks like while it is still running. */
/** Two agents, one hand-off: ours waits, the seller's works in its own workspace and reports each step. */
function Handoff({ task }: { task: RemoteTask }) {
  const used = task.steps.length;
  return (
    <div>
      <div className="flex items-center gap-2">
        <div className="flex flex-col items-center"><AgentFace className="h-6 w-8" /><span className="text-[10.5px] text-mute">{tr("你的 Agent · 等", "Your agent · waiting")}</span></div>
        <div className="relative h-[2px] flex-1 bg-[repeating-linear-gradient(90deg,var(--color-ink)_0_6px,transparent_6px_11px)]"><span className="coin" style={{ background: "var(--color-card)" }} /></div>
        <div className="flex flex-col items-center"><span className="ring grid size-7 place-items-center rounded-lg border-2 border-ink bg-skill text-card"><Icon name="publish_listing" className="size-4" /></span><span className="text-[10.5px] text-mute">{tr("卖家的云端 Agent · 干活", "Seller's hosted agent · working")}</span></div>
      </div>
      <div className="mt-2 flex items-center justify-between text-[11.5px] text-mute"><span>{tr("它在自己的隔离工作区里做，方法不外传，只把每一步在做什么告诉你", "It works in its own isolated workspace; the method stays there, only what each step is doing comes back")}</span><span className="num shrink-0 pl-2">{tr(`已 ${used} 个动作 · 预算 ${task.maxSteps} 步`, `${count(used, "action")} so far · budget ${count(task.maxSteps, "step")}`)}</span></div>
      <div className="mt-1.5">{used ? <RemoteSteps steps={task.steps} live /> : <span className="text-[12px] text-ink-2">{tr("任务已交接，等它开工", "Task handed over, waiting for it to start")}<span className="dots" /></span>}</div>
    </div>
  );
}

/** These end in a card for the owner, or in something written to the chain. The rest only look things up. */
const SIGNS = new Set(["publish_listing", "set_budget", "revoke_budget", "manage_listing", "handle_sale", "withdraw_earnings"]);
const WRITES = new Set(["review_order", "post_demand", "close_demand", "withdraw", "answer_suggestion"]);

const LOOKS = new Set(["read_file", "list_files", "find_files", "search_files", "show_files"]);
function Running({ item, session, computer }: { item: ToolItem; session: string; computer: boolean }) {
  const { name, task } = item;
  if (task?.kind === "intake") return task.steps.length ? <RemoteSteps steps={task.steps} live /> : <div className="text-[12px] text-ink-2">{tr("正在看你发来的文件", "Looking at your files")}<span className="dots" /></div>;
  if (task) return <Handoff task={task} />;
  if (name === "search_market") return <div className="grid grid-cols-4 gap-1.5">{[0, 1, 2, 3].map(i => <div key={i} className="sweep h-9 rounded-lg border border-line bg-paper" style={{ animationDelay: `${i * 120}ms` }} />)}</div>;
  if (name === "buy") return (
    <div>
      <div className="relative mx-3 my-2 h-[2px] bg-[repeating-linear-gradient(90deg,var(--color-ink)_0_6px,transparent_6px_11px)]">
        <span className="coin" />
        {[0, 50, 100].map(p => <span key={p} className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-ink bg-card" style={{ left: `${p}%` }} />)}
      </div>
      <div className="flex justify-between text-[11px] text-mute"><span>{tr("预授权额度", "Pre-auth card")}</span><span>{tr("支付宝担保托管", "Alipay escrow")}</span><span>{tr("卖家", "Seller")}</span></div>
      <div className="mt-1 text-center text-[11.5px] text-ink-2">{IS_ALIPAY ? tr("担保冻结人民币 → 卖家执行 → 四项回执验真分账", "Freeze RMB escrow → seller runs → 4-check receipt & settle") : tr("付款进托管 → 卖家执行 → 校验签名回执", "Pay into escrow → seller runs it → verify the signed receipt")}</div>
    </div>
  );
  if (name === "request_audit") return <div className="sweep rounded-lg border border-dashed border-line bg-paper px-3 py-2 text-[12px] text-ink-2">{tr("神秘顾客拿保密考题下了一单，正在对照参考答案", "The mystery shopper ordered with a secret question and is checking the answer")}<span className="dots" /></div>;
  if (name === "ask_shop") return <div className="flex items-center gap-2 text-[12px] text-ink-2"><span className="swing inline-block text-wait"><Icon name="ask_shop" /></span>{tr("店里的接待 Agent 在回答", "The shop's agent is answering")}<span className="dots" /></div>;
  if (name === "get_quote") return <div className="flex items-center gap-2 text-[12px] text-ink-2"><span className="swing inline-block text-wait"><Icon name="get_quote" /></span>{tr("店家在报价", "The shop is quoting")}<span className="dots" /></div>;
  // a command on its computer: the command itself, a click away from the terminal where it is printing
  if (name === "run_command" && typeof item.input?.command === "string") return (
    <button type="button" onClick={() => showTerminal(session, "agent")} title={tr("在终端里看它跑", "Watch it run in the terminal")} className="num flex w-full items-start gap-2 rounded-lg border border-ink/80 bg-stage-2 px-2.5 py-1.5 text-left text-[11.5px] leading-relaxed text-cream hover:bg-stage-3">
      <span className="shrink-0 select-none text-amber">$</span><span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{item.input.command}</span>
      <span className="shrink-0 animate-pulse font-sans text-[11px] text-cream-dim">{item.input.background ? tr("后台启动中", "starting in the background") : tr("运行中 · 看终端", "running · watch")}</span>
    </button>
  );
  if (name.startsWith("browser_")) return (
    <button type="button" onClick={() => showBrowser(session)} className="text-left text-[12px] text-ink-2 hover:text-ink">
      {name === "browser_ask_owner" ? tr("等你在浏览器里接手", "Waiting for you in the browser") : tr("正在操作浏览器", "Working in the browser")}<span className="dots" /> <span className="font-semibold text-seal underline underline-offset-2">{tr("看画面", "Watch")}</span>
    </button>
  );
  const text = SIGNS.has(name) ? tr("核对数据，准备给你签名的卡片", "Checking, and preparing the card for you to sign")
    : WRITES.has(name) ? tr("结算处理中", "Processing settlement")
    : name === "organize_skill" ? tr("正在整理成技能", "Turning it into a skill")
    : name === "run_code" ? (computer ? tr("代码正在它的云端电脑上跑", "The code is running on its cloud computer") : tr("代码在隔离的沙箱里跑，不联网", "The code is running in an isolated sandbox, offline"))
    : name === "run_command" ? tr("命令正在跑", "The command is running")
    : name === "write_file" || name === "edit_file" ? tr("正在写文件", "Writing the file")
    : name === "manage_files" ? tr("正在整理文件", "Tidying the files")
    : LOOKS.has(name) ? tr("正在看工作区", "Looking through the workspace")
    : name === "show_preview" ? tr("正在打开预览", "Opening the preview")
    : name === "command_jobs" ? tr("正在看后台的程序", "Checking on what is running")
    : name === "update_plan" ? tr("正在更新计划", "Updating the plan")
    : name === "Agent" ? tr("助手在忙它那一摊事", "The helper is busy with its part")
    : name === "look_at_image" ? tr("正在看图", "Looking at the picture")
    : name === "update_profile" ? tr("正在更新", "Updating")
    : name === "open_page" || name === "app_settings" ? tr("正在操作页面", "Working on the page")
    : tr("正在查", "Looking it up");
  return <div className="text-[12px] text-ink-2">{text}<span className="dots" /></div>;
}

/** What a helper did for the step that sent it, one line each: the last few while it works, all of them on request. */
function HelperSteps({ steps, session }: { steps: ToolItem[]; session: string }) {
  const [all, setAll] = useState(false);
  const shown = all ? steps : steps.slice(-4);
  return (
    <div className="mb-1.5">
      {steps.length > shown.length && <button type="button" onClick={() => setAll(true)} className="mb-0.5 text-[11.5px] font-semibold text-mute underline underline-offset-2 hover:text-ink">{tr(`前面还有 ${steps.length - shown.length} 步`, count(steps.length - shown.length, "earlier step"))}</button>}
      <ol className="space-y-0.5">
        {shown.map(s => {
          const live = s.status === "running" || s.status === "preparing", hint = stepHint(s), open = stepOpen(session, s);
          return (
            <li key={s.key} className="flex items-center gap-1.5 text-[12px] text-ink-2">
              <span className={`grid size-4 shrink-0 place-items-center ${live ? "animate-pulse text-seal" : s.status === "error" ? "text-seal-deep" : "text-mute"}`}><Icon name={s.name} className="size-3.5" /></span>
              <span className="shrink-0 font-semibold">{pick(s.title)}</span>
              {hint && (open
                ? <button type="button" onClick={open} className="num min-w-0 truncate text-left text-mute underline decoration-line underline-offset-2 hover:text-ink">{hint}</button>
                : <span className="num min-w-0 truncate text-mute">{hint}</span>)}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

/** Steps that say all there is to say in their own line: nothing is drawn under them. */
const QUIET = new Set<ToolView["kind"]>(["file-read"]);
function ToolCard({ item, session, kids, computer, onListing }: { item: ToolItem; session: string; kids?: ToolItem[]; computer: boolean; onListing?: (id: string) => void }) {
  const live = item.status === "running" || item.status === "preparing";
  const hint = stepHint(item);
  const open = stepOpen(session, item);
  const secs = item.endedAt ? Math.max(0.1, (item.endedAt - item.at) / 1000) : null;
  const bare = !live && !kids?.length && (!item.view || QUIET.has(item.view.kind));
  return (
    <div className="rise">
      <div className={`flex items-center gap-2 text-[12.5px] ${bare ? "" : "mb-1.5"}`}>
        <span className={`grid size-6 shrink-0 place-items-center rounded-full border-[1.5px] ${live ? "ring border-seal text-seal" : item.status === "error" ? "border-seal-deep text-seal-deep" : "border-ink bg-ink text-card"}`}><Icon name={item.name} className="size-3.5" /></span>
        <span className="shrink-0 font-bold">{pick(item.title)}</span>
        {hint && (open
          ? <button type="button" onClick={open} title={tr("在工作台里看", "See it in the workbench")} className="min-w-0 flex-1 truncate text-left text-mute underline decoration-line underline-offset-2 hover:text-ink hover:decoration-ink">{hint}</button>
          : <span className="min-w-0 flex-1 truncate text-mute">{hint}</span>)}
        {!hint && <span className="flex-1" />}
        {secs !== null && <span className="num shrink-0 text-[11px] text-mute">{secs.toFixed(1)}s</span>}
      </div>
      {!bare && (
        <div className="ml-3 border-l-[1.5px] border-dashed border-line pl-5">
          {!!kids?.length && <HelperSteps steps={kids} session={session} />}
          {live ? <Running item={item} session={session} computer={computer} /> : <Body item={item} onListing={onListing} />}
        </div>
      )}
    </div>
  );
}

function Approval({ item, onAnswer }: { item: Extract<ChatItem, { kind: "approval" }>; onAnswer: (allow: boolean) => void }) {
  const waiting = item.status === "waiting";
  return (
    <div className={`rise rounded-xl border-2 px-4 py-3 ${waiting ? "border-seal bg-[rgba(232,99,74,0.06)]" : "border-line"}`}>
      <div className="flex items-start gap-2">
        <span className={`mt-0.5 grid size-5 shrink-0 place-items-center rounded-full text-[12px] font-black text-card ${waiting ? "bob bg-seal" : "bg-mute"}`}>!</span>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-bold leading-snug">{pick(item.title)}</div>
          <div className="mt-0.5 text-[12.5px] text-ink-2">{tr("为什么来问你：", "Why I'm asking: ")}{pick(item.why)}</div>
          {item.rows.length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{item.rows.map(([k, v], i) => <span key={i} className="inline-flex items-center gap-1 rounded-md border border-line bg-paper px-1.5 py-0.5 text-[11.5px]"><span className="text-mute">{pick(k)}</span><span className="num font-semibold">{pick(v)}</span></span>)}</div>}
          <div className="mt-3 flex items-center gap-2">
            {waiting ? (
              <>
                <button type="button" onClick={() => onAnswer(true)} className="rounded-lg border-2 border-ink bg-seal px-4 py-1.5 text-[13px] font-bold text-card shadow-[0_3px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none">{tr("批准", "Approve")}</button>
                <button type="button" onClick={() => onAnswer(false)} className="rounded-lg border-2 border-ink bg-card px-4 py-1.5 text-[13px] font-bold shadow-[0_3px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none">{tr("不行", "Decline")}</button>
              </>
            ) : (
              <span className={`stamp stamp-in ${item.status === "approved" ? "text-ok" : "text-mute"}`}>{item.status === "approved" ? tr("你批准了", "You approved") : item.status === "expired" ? tr("超时未答", "Timed out") : tr("你没同意", "You declined")}</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

const rich = (text: string) => text.split(/(\*\*[^*\n]+\*\*)/g).map((part, i) => (part.startsWith("**") && part.endsWith("**") ? <strong key={i}>{part.slice(2, -2)}</strong> : part));

/** The trail: where Dotti has been this turn. One stop per tool call; Dotti stands on the latest. */
function Trail({ items, busy, waiting }: { items: ChatItem[]; busy: boolean; waiting: boolean }) {
  const stops = items.filter((i): i is ToolItem => i.kind === "tool" && !i.parent);
  const last = items[items.length - 1];
  const mood = waiting ? "!" : busy && (last?.kind === "thinking" || last?.kind === "user") ? "…" : null;
  const at = stops.length; // index of the stop Dotti stands on (0 = home)
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { scroller.current?.scrollTo({ left: scroller.current.scrollWidth, behavior: "smooth" }); }, [stops.length]);
  const STEP = 58;
  return (
    <div ref={scroller} className="overflow-x-auto overflow-y-hidden [scrollbar-width:none]">
      <div className="relative h-[66px]" style={{ width: `${(stops.length + 1) * STEP + 24}px`, minWidth: "100%" }}>
        <div className="absolute left-[26px] top-[45px] h-[2px] bg-[repeating-linear-gradient(90deg,var(--color-line)_0_5px,transparent_5px_9px)]" style={{ width: `${stops.length * STEP}px` }} />
        <div className="absolute left-[26px] top-[45px] h-[2px] bg-ink transition-all duration-500" style={{ width: `${Math.max(0, at) * STEP}px` }} />
        {[{ name: "home", status: "done", key: "home", title: { zh: "家", en: "Home" } } as const, ...stops].map((s, i) => {
          const live = s.status === "running" || s.status === "preparing";
          return (
            <div key={s.key} title={pick(s.title as Bi)} className={`absolute top-[33px] grid size-[26px] place-items-center rounded-full border-[1.5px] transition-colors ${live ? "ring border-seal bg-card text-seal" : s.status === "error" ? "border-seal-deep bg-card text-seal-deep" : "border-ink bg-ink text-card"}`} style={{ left: `${13 + i * STEP}px` }}>
              <Icon name={s.name} className="size-3.5" />
            </div>
          );
        })}
        <div className="absolute top-0 transition-[left] duration-500 ease-out" style={{ left: `${at * STEP + 6}px` }}>
          <div className={`relative ${busy ? "bob" : ""}`}>
            <AgentFace className="h-[30px] w-[40px]" />
            {mood && <span className="pop absolute -right-2 -top-1 grid size-4 place-items-center rounded-full border border-ink bg-card text-[10px] font-black leading-none text-seal">{mood}</span>}
          </div>
        </div>
      </div>
    </div>
  );
}

const STARTERS = (): string[] => [
  tr("帮我生成一份 AgentLand 介绍 PPT 演示文稿", "Generate an AgentLand intro PPT deck"),
  tr("用市场上的机械制图技能画一台螺旋千斤顶，要三视图和爆炸图", "Use the market's mechanical drawing skill to draw a screw jack, with three views and an exploded view"),
  tr("市场上现在有什么能力可以买？", "What capabilities can I buy on the market right now?"),
  tr("我的预算还剩多少，有什么要我处理的？", "How much budget is left, and is anything waiting for me?"),
  tr("我想把自己的能力打包上架到市场，怎么开始？", "I want to package and list my skill on the market. How do we start?"),
];
/** Verify and catch fraud: Canary audit mystery-shopper flow against impostor listings. */
const AUDIT_PRESET: [string, string] = [
  "用 search_market 查看市场上的模型店铺（尤其是「冒充的模型」），然后调用 request_audit 触发一次平台金丝雀验真抽查。如果有作假被抓，把退款和 2 倍押金赔付结果告诉我。",
  "Inspect the model listings on the market with search_market (especially any impostor model), then call request_audit to run a platform Canary verification audit. Report any fraud catch, full refund, and 2x deposit slash payout.",
];
/** The world's four one-click asks, [label, what is sent]: the two paths (use a capability, list your own) and nothing else. */
const GAME_PRESETS = (): [string, string][] => [
  [tr("做份 PPT", "Make a deck"), tr("帮我用市场能力或工作区生成一份 5 页 AgentLand 介绍 PPT（.pptx），做好后直接发给我预览。", "Generate a 5-page AgentLand intro presentation (.pptx) and share it for preview.")],
  [tr("画张图", "Draw something"), tr("去市场买一次「Inkwork 机械制图」（用 search_market 找 id 为 inkwork-drawing 的上架），画一台螺旋千斤顶，要三视图和爆炸图，画好把图发给我。没有这件上架就直说没有，不要付钱。", "Buy the Inkwork Mechanical Drawing listing once (use search_market for listing id inkwork-drawing) and have it draw a screw jack with three views and an exploded view; send me the drawings when done. If the listing is absent, say so and do not pay.")],
  [tr("验真抓假 · 模型抽查", "Verify & Catch Fraud"), tr(...AUDIT_PRESET)],
  [tr("上架我的能力", "List my skill"), tr("帮我把工作区做好的能力打包成一个技能，准备上架到 Exchange 变现。", "Package a capability from the workspace into a skill and prepare to list it on the Exchange.")],
];
/** What it can be asked to build, where it has a computer to build it on. */
const BUILD_STARTERS = (): string[] => [
  tr("做一个番茄钟网页，做好了预览给我看", "Build a pomodoro timer page and show me the preview"),
  tr("上网查一下 AI Agent 支付与 MCP 生态的最新进展，写成一页带出处的简报", "Look up recent developments in AI Agent payments and MCP ecosystems, and write a one-page brief with sources"),
];

// ── the message box: "@" names a file of the workspace, "/" is a command
/** A file of the workspace as it is written in a message. */
const mention = (path: string) => (/\s/.test(path) ? `@"${path}"` : `@${path}`);
/** `run` acts at once; `text` is put in the box for the owner to finish and send. */
type Command = { name: string; label: string; run?: () => void; text?: string };
type MenuRow = { key: string; title: string; note: string; pick: () => void };

/** Pictures waiting to be sent, from the files themselves. */
function PendingPictures({ files }: { files: File[] }) {
  const urls = useMemo(() => files.map(f => URL.createObjectURL(f)), [files]);
  useEffect(() => () => urls.forEach(u => URL.revokeObjectURL(u)), [urls]);
  if (!urls.length) return null;
  return <div className="mb-2 flex flex-wrap gap-1.5">{urls.map((u, i) => <img key={u} src={u} alt={files[i].name} className="size-14 rounded-md border border-line bg-paper object-cover" />)}</div>;
}
const PICTURE = /\.(png|jpe?g|gif|webp)$/i;

/** File names as chips, the first few by name. */
function FileChips({ files, total = files.length, dark = false, onRemove }: { files: { path: string; bytes: number }[]; total?: number; dark?: boolean; onRemove?: (path?: string) => void }) {
  const shown = files.slice(0, 4), more = total - shown.length;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {shown.map(f => (
        <span key={f.path} title={f.path} className={`inline-flex max-w-[220px] items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11.5px] ${dark ? "border-card/30" : "border-line bg-paper"}`}>
          <Icon name="file" className="size-3 shrink-0" /><span className="truncate">{f.path.split("/").pop()}</span><span className="num shrink-0 opacity-60">{fileSize(f.bytes)}</span>
          {onRemove && <button type="button" onClick={() => onRemove(f.path)} aria-label={tr(`移除 ${f.path}`, `Remove ${f.path}`)} className="shrink-0 text-[13px] leading-none text-mute hover:text-seal-deep">×</button>}
        </span>
      ))}
      {more > 0 && <span className="text-[11.5px] opacity-70">{tr(`等 ${total} 个文件`, `and ${more} more`)}</span>}
      {onRemove && files.length > 1 && <button type="button" onClick={() => onRemove()} className="text-[11.5px] text-mute underline underline-offset-2 hover:text-ink">{tr("全部移除", "Remove all")}</button>}
    </div>
  );
}

export function AgentChat({ variant = "page", session, open = true, onToggle, onListing, onEvent, asks = [], hint, menu = false, bench = false, className = "" }: Props) {
  const current = useCurrentSession();
  const sid = session ?? current;
  const chat = useChat(sid, onEvent);
  const convos = useConversations();
  const titled = convos.list.find(c => c.id === sid)?.title;
  const me = useProfile();
  const { draft, setDraft, files, addFiles, removeFile, sending } = chat;
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null), box = useRef<HTMLTextAreaElement>(null);
  const auth = useAgentAuth();
  const identity = useIdentity();
  const locked = !IS_LOCAL && !auth.session;
  useAccount(); // who owns the agent is known from the ledger before the service is signed in to
  // a visitor talks to the agent but has no part in its files, its computer or its workbench
  const owner = !isCustomer();
  const hasWork = owner && !locked && !!convos.workspace;
  const computerOn = hasWork && !!convos.computer?.enabled;
  const prefs = usePrefs();
  const [model, setModel] = useState<string | null>(null);
  const thread = useRef<HTMLDivElement>(null), content = useRef<HTMLDivElement>(null);
  const stick = useRef(true), byHand = useRef(0); // following the latest message; when the owner last scrolled by hand
  const started = useRef(false); // the introduction is read from the top; a conversation from its latest message
  useEffect(() => { chatModel().then(setModel); }, [chat.connected]);

  const { items, busy } = chat;
  started.current = items.length > 0;
  // what a helper did is shown under the step that sent it, not as steps of the agent's own
  const kids = useMemo(() => {
    const own = new Set<string>(), under = new Map<string, ToolItem[]>();
    for (const i of items) if (i.kind === "tool" && !i.parent) own.add(i.id);
    for (const i of items) if (i.kind === "tool" && i.parent && own.has(i.parent)) under.set(i.parent, [...(under.get(i.parent) ?? []), i]);
    return under;
  }, [items]);
  const lastUser = useMemo(() => { for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === "user") return i; return 0; }, [items]);
  const turn = items.slice(lastUser);
  const waiting = items.some(i => (i.kind === "approval" || i.kind === "owner_action") && i.status === "waiting");
  const runningTool = [...items].reverse().find((i): i is ToolItem => i.kind === "tool" && (i.status === "running" || i.status === "preparing"));
  const status = waiting ? tr("等你拍板", "Waiting for your call") : runningTool ? pick(runningTool.title) : busy ? tr(`${me.name} 在想`, `${me.name} is thinking`) : "";

  useEffect(() => { const el = thread.current; if (el && started.current && stick.current) el.scrollTop = el.scrollHeight; }, [items, open]);
  // a card that needs an answer is always brought into view, wherever the owner had scrolled to
  useEffect(() => { const el = thread.current; if (waiting && el) { stick.current = true; el.scrollTop = el.scrollHeight; } }, [waiting, open]);
  // also when the thread is shown again or changes height (a tab switch, a resized window)
  useEffect(() => {
    const el = thread.current;
    if (!el) return;
    const ro = new ResizeObserver(() => { if (started.current && stick.current) el.scrollTop = el.scrollHeight; });
    ro.observe(el);
    if (content.current) ro.observe(content.current); // highlighted code and diagrams are drawn after the words arrive
    return () => ro.disconnect();
  }, [open]);
  // pictures (an attachment, a chart) arrive after the message that holds them, and push what follows down
  useEffect(() => {
    const el = thread.current;
    if (!el) return;
    const loaded = () => { if (started.current && stick.current) el.scrollTop = el.scrollHeight; };
    el.addEventListener("load", loaded, true); // load does not bubble: listened for on the way down
    return () => el.removeEventListener("load", loaded, true);
  }, [open]);
  useEffect(() => { if (waiting && !open) onToggle?.(true); }, [waiting]); // eslint-disable-line react-hooks/exhaustive-deps

  async function send(text?: string) {
    if (busy || sending) return;
    if (locked && game) {
      if (!identity.wallet) return;
      if (!(await signIn(identity.wallet))) return;
    }
    stick.current = true; onToggle?.(true); setNote(null);
    await chat.send(text);
  }

  // Files for the agent. What one message can carry goes with the message (and is kept in uploads/); more than
  // that is put straight into the workspace, and the message only names it.
  const [note, setNote] = useState<string | null>(null);
  const draftNow = useRef(draft); draftNow.current = draft;
  async function attach(items: Dropped[]) {
    if (!items.length) return;
    const total = [...files, ...items].reduce((n, f) => n + f.file.size, 0);
    if (!hasWork || total <= CHAT_UPLOAD_LIMIT) return addFiles(items);
    setNote(tr(`正在把 ${items.length} 个文件放进工作区…`, `Putting ${count(items.length, "file")} into the workspace…`));
    const { saved, skipped } = await upload(sid, "uploads", items, (done, all) => setNote(tr(`正在放进工作区：${done}/${all}`, `Into the workspace: ${done}/${all}`)));
    filesChanged(sid);
    if (saved.length) {
      // many files are named by the folders they are in
      const tops = [...new Set(saved.map(p => { const parts = p.split("/"); return parts.length > 2 ? `${parts.slice(0, 2).join("/")}/` : p; }))];
      const names = (saved.length <= 6 ? saved : tops.slice(0, 6)).map(mention).join(" ");
      const was = draftNow.current;
      setDraft(`${was}${was && !/\s$/.test(was) ? " " : ""}${names} `);
    }
    setNote([
      saved.length ? tr(`${saved.length} 个文件已放进工作区的 uploads/（一条消息带不下 12 MB，所以直接放进去了）。`, `${count(saved.length, "file")} put into uploads/ in the workspace (one message cannot carry more than 12 MB, so they went straight there).`) : "",
      skipped.length ? tr(`${skipped.length} 个没放进去：`, `${skipped.length} left out: `) + skipped.slice(0, 3).map(f => tr(`${fileName(f.path)}（${f.why}）`, `${fileName(f.path)} (${f.why})`)).join(tr("、", ", ")) + (skipped.length > 3 ? tr(" 等", " and more") : "") : "",
    ].filter(Boolean).join(" "));
  }

  // "@" and "/" in the message box
  const [caret, setCaret] = useState(0);
  const [row, setRow] = useState(0);
  const [shut, setShut] = useState<string | null>(null); // the "@…" or "/…" whose list the owner closed
  const [known, setKnown] = useState<FlatFile[] | null>(null);
  const slash = owner && !locked ? /^\/([\w-]*)$/.exec(draft) : null;
  const at = !slash && hasWork ? /(?:^|\s)@([^\s@"]*)$/.exec(draft.slice(0, caret)) : null;
  const token = slash ? slash[0] : at ? `@${at[1]}` : null;
  const naming = !!at;
  useEffect(() => {
    if (!naming) return;
    let alive = true;
    work.files(sid).then(r => { if (alive) setKnown(r.files); }, () => { if (alive) setKnown([]); });
    return () => { alive = false; };
  }, [naming, sid]);
  useEffect(() => { setRow(0); }, [token]);
  /** Put text in the box with the cursor at `pos`. */
  const want = useRef<number | null>(null);
  const write = (text: string, pos = text.length) => {
    const el = box.current;
    el?.focus();
    // the cursor is placed as the new text lands in the box, never a moment later: the owner may already be typing on
    if (el && el.value === text) { el.setSelectionRange(pos, pos); want.current = null; } else want.current = pos;
    setDraft(text); setCaret(pos);
  };
  useLayoutEffect(() => {
    const el = box.current, pos = want.current;
    if (pos === null || !el) return;
    want.current = null;
    el.setSelectionRange(pos, pos);
  }, [draft]);
  const commands = (): Command[] => [
    { name: "new", label: tr("开一个新对话", "Start a new conversation"), run: () => newConversation() },
    ...(hasWork ? [
      { name: "files", label: tr("打开工作区的文件", "Open the workspace's files"), run: () => showTab(sid, "files") },
      ...(computerOn ? [
        { name: "terminal", label: tr("打开终端", "Open the terminal"), run: () => showTerminal(sid, "agent") },
        { name: "browser", label: tr("打开它的浏览器", "Open its browser"), run: () => showBrowser(sid) },
        { name: "preview", label: tr("打开网页预览", "Open the web preview"), run: () => showTab(sid, "preview") },
      ] : []),
      { name: "computer", label: tr("看它的电脑、计划和每一步", "See its computer, plan and every step"), run: () => showTab(sid, "overview") },
      { name: "plan", label: tr("先列计划，我同意再动手", "Plan first, act when I agree"), text: tr("先列一个计划给我看，等我同意再动手：", "Write a plan first and wait for my go-ahead: ") },
      { name: "test", label: tr("跑测试并把失败的修好", "Run the tests and fix what fails"), text: tr("把测试跑一遍，失败的修好，再告诉我结果。", "Run the tests, fix what fails, and tell me the result.") },
      { name: "review", label: tr("检查刚才的改动", "Review what was just changed"), text: tr("检查一遍你刚才改的文件，有问题就修。", "Review the files you just changed and fix any problem.") },
      { name: "sell", label: tr("把做好的东西上架", "Sell what was built"), text: tr("把工作区里做好的东西整理成商品上架：", "Turn what you built in the workspace into a listing: ") },
    ] as Command[] : []),
    ...(busy ? [{ name: "stop", label: tr("让它停下", "Stop it"), run: () => { chat.stop(); } }] : []),
  ];
  const rows: MenuRow[] = token === shut ? [] : slash
    ? commands().filter(c => c.name.startsWith(slash[1].toLowerCase()) || c.label.toLowerCase().includes(slash[1].toLowerCase()))
        .map(c => ({ key: c.name, title: `/${c.name}`, note: c.label, pick: () => { if (c.run) { c.run(); write(""); } else write(c.text ?? ""); } }))
    : at ? (() => {
        const q = at[1].toLowerCase(), from = caret - at[1].length - 1;
        return (known ?? []).filter(f => f.path.toLowerCase().includes(q))
          .sort((a, b) => Number(fileName(b.path).toLowerCase().startsWith(q)) - Number(fileName(a.path).toLowerCase().startsWith(q)))
          .slice(0, 8)
          .map(f => ({ key: f.path, title: fileName(f.path), note: `${f.path} · ${fileSize(f.bytes)}`, pick: () => { const name = `${mention(f.path)} `; write(`${draft.slice(0, from)}${name}${draft.slice(caret)}`, from + name.length); } }));
      })() : [];
  const nothing = !!at && token !== shut && known !== null && rows.length === 0;
  // the box grows with what is typed, where the browser does not do that by itself
  const grows = useMemo(() => typeof CSS !== "undefined" && !!CSS.supports?.("field-sizing", "content"), []);
  useLayoutEffect(() => {
    const el = box.current;
    if (grows || !el) return;
    el.style.height = "auto";
    if (el.scrollHeight) el.style.height = `${Math.min(el.scrollHeight + 2, 168)}px`;
  }, [draft, grows, open]);

  const game = variant === "game";
  const canSend = !!draft.trim() || files.length > 0;
  const attached = files.map(f => ({ path: f.path, bytes: f.file.size }));
  const frame = game ? "rounded-2xl border-2 border-ink bg-card shadow-[0_5px_0_rgba(28,25,17,0.22)]" : "";
  const ownWallet = game && !!identity.wallet;
  const off = locked ? (ownWallet ? null : game ? tr("先在侧栏底部的账号菜单里连接你的账户", "Connect your account in the account menu at the foot of the sidebar first") : tr("先登录，再跟它说话", "Sign in to talk to it")) : chat.unavailable ? tr("对话需要先给 Agent 配模型密钥：在 .env 里设 ANTHROPIC_API_KEY（或 LLM_API_KEY），再重启 npm run local。", "Chat needs a model key for the agent: set ANTHROPIC_API_KEY (or LLM_API_KEY) in .env and restart npm run local.")
    : !chat.connected ? auth.error ?? tr("Agent 服务未连接。本地请先运行 npm run local。", "Agent service not connected. Locally, run npm run local first.") : null;
  /** game: the one-click asks sit above the box while the thread is folded and nothing is being typed or done */
  const presets = game && !open && !busy && !canSend && !off;
  const placeholder = locked && ownWallet ? (auth.signing ? tr("请在这个账户里确认签名…", "Confirm sign-in with this account…") : auth.error ?? tr("用这个账户打字，回车时确认签名即可对话", "Type here. Press Enter and confirm once with this account.")) : null;

  const panel = (
    <div className={`flex min-h-0 flex-col ${game ? frame : "flex-1"}`}>
      <div className={`flex items-center gap-3 ${game ? "border-b-2 border-ink px-4 py-2" : "border-b border-line px-4 py-3"}`}>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="pixel shrink-0 text-[16px] leading-none">{me.name}</span>
            <span className={`min-w-0 truncate whitespace-nowrap text-[11.5px] ${busy ? "text-seal" : "text-mute"}`}>{locked ? (ownWallet ? tr("用你的账户说话", "Talk with your account") : tr("等主人登录", "Waiting for its owner")) : status ? <>{status}<span className="dots" /></> : chat.connected ? tr("在线，等你吩咐", "Online, at your service") : tr("未连接", "Not connected")}</span>
          </div>
          <div className="mt-0.5 truncate text-[10.5px] tracking-wide text-mute">{titled ? <span className="font-semibold text-ink-2">{titled} · </span> : null}Claude Agent SDK{model ? ` · ${model}` : ""} · {IS_ALIPAY ? tr("只能在支付宝预授权额度卡范围内自主消费", "bounded by your Alipay pre-auth credit card") : tr("只能通过交易所工具花钱，受你签的预算约束", "can only spend through exchange tools, bounded by your mandate")}</div>
        </div>
        {!IS_LOCAL && auth.session && !busy && !game && <button type="button" onClick={signOut} className="shrink-0 rounded-md px-1.5 py-1 text-[11.5px] text-mute underline underline-offset-2 hover:text-ink">{tr("退出登录", "Sign out")}</button>}
        {menu && !game && <span className={menu === "narrow" ? "@[760px]:hidden" : ""}><ConversationMenu /></span>}
        {items.length > 0 && <button type="button" onClick={() => newConversation()} title={tr("开一个新对话，这个对话会留在列表里", "Start a new conversation; this one stays in the list")} className="shrink-0 rounded-md border border-line px-2 py-1 text-[11.5px] font-semibold text-mute hover:border-ink hover:text-ink">{tr("新对话", "New chat")}</button>}
        {bench && hasWork && (
          <button type="button" onClick={() => (prefs.open ? closeBench(sid) : openBench(sid))} aria-pressed={prefs.open} title={prefs.open ? tr("收起工作台", "Close the workbench") : tr("打开工作台：它的文件、终端、浏览器和网页预览", "Open the workbench: its files, terminal, browser and web preview")}
            className={`flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[11.5px] font-semibold ${prefs.open ? "border-ink bg-ink text-card" : "border-line text-mute hover:border-ink hover:text-ink"}`}><Icon name="window" className="size-3.5" />{tr("工作台", "Workbench")}</button>
        )}
        {game && <button type="button" onClick={() => onToggle?.(false)} className="shrink-0 px-1 text-[13px] font-bold text-mute hover:text-ink" aria-label={tr("收起", "Fold")}>▾</button>}
      </div>

      {items.length > 0 && <div className={`px-3 pt-1 ${game ? "" : "border-b border-dashed border-line bg-paper/60"}`}><Trail items={turn} busy={busy} waiting={waiting} /></div>}

      <div ref={thread} onScroll={e => {
          // Stop following only when the owner scrolls away by hand. The thread also scrolls and changes height
          // by itself (the trail above it comes and goes), and positions alone cannot tell the two apart.
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 60) stick.current = true;
          else if (Date.now() < byHand.current) stick.current = false;
        }}
        onWheel={() => { byHand.current = Date.now() + 1000; }} onTouchMove={() => { byHand.current = Date.now() + 1500; }} onKeyDown={() => { byHand.current = Date.now() + 1000; }}
        onPointerDown={e => { if (e.target === e.currentTarget) byHand.current = Date.now() + 5000; /* the scrollbar */ }}
        className={`@container min-h-0 flex-1 select-text overflow-y-auto px-4 py-3 ${game ? "max-h-[44vh]" : "overscroll-contain"}`}>
        <div ref={content} className="space-y-3.5">
        {locked && <AgentSignIn />}
        {!locked && items.length === 0 && (
          <div className="flex flex-col items-center py-4 text-center">
            <AgentFace className="max-h-24 w-20" />
            <p className="mt-2 max-w-md text-[13.5px] leading-relaxed text-ink-2">{tr("跟你的 Agent 说就行。网站上的事它都能办：搜索、比价、购买，上架和管理商品，调整预算，处理订单。要动你的钱或权限时，会先让你签名。", "Just tell your agent. It can do anything on this site: search, compare and buy, list and manage what you sell, change your budget, and handle orders. When your money or permission is needed, it asks you to sign first.")}</p>
            <p className="mt-1.5 max-w-md text-[12.5px] leading-relaxed text-mute">{computerOn
              ? tr("它还有一台自己的云端电脑：写代码、跑命令、开浏览器查资料，把做好的网页直接预览给你看。图片、表格、PDF、Word、PPT 都可以发给它，做出来的东西在工作台里打开。", "It also has a cloud computer of its own: it writes code, runs commands, looks things up in a browser, and shows you a live preview of what it builds. Send it pictures, spreadsheets, PDFs, Word files or slides; what it makes opens in the workbench.")
              : tr("也可以发图片、表格、PDF 给它。它有一个自己的工作区，能在隔离的沙箱里跑代码，处理文件、算数据、画图表。", "You can also send it pictures, spreadsheets and PDFs. It has a workspace of its own where it runs code in an isolated sandbox to open files, work out numbers and draw charts.")}</p>
            <div className="mt-3 flex flex-wrap justify-center gap-1.5">
              {(game ? GAME_PRESETS() : [...(computerOn ? BUILD_STARTERS() : []), ...STARTERS()].map((s): [string, string] => [s, s])).map(([label, prompt]) => <button key={label} type="button" disabled={!!off} onClick={() => send(prompt)} className="rounded-full border border-line bg-paper px-3 py-1 text-[12.5px] text-ink-2 hover:border-ink hover:text-ink disabled:opacity-50">{label}</button>)}
            </div>
          </div>
        )}
        {items.map(item => {
          switch (item.kind) {
            case "user": return (
              <div key={item.key} className="rise flex justify-end">
                <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-ink px-3.5 py-2 text-[13.5px] leading-relaxed text-card">
                  {item.text}
                  {item.files?.some(f => f.image) && <div className="mt-1.5 flex flex-wrap gap-1.5">{item.files.filter((f): f is SentFile & { image: string } => !!f.image).slice(0, 6).map(f => <WorkspaceImage key={f.path} session={sid} path={f.image} version={item.key} className="max-h-40 max-w-[200px]" />)}</div>}
                  {item.files?.some(f => !f.image) && <div className="mt-1.5"><FileChips dark files={item.files.filter(f => !f.image)} total={(item.fileCount ?? item.files.length) - item.files.filter(f => f.image).length} /></div>}
                </div>
              </div>
            );
            case "assistant": return item.text.trim() ? <Md key={item.key} text={item.text.replace(/^\n+/, "")} streaming={item.open} session={hasWork ? sid : undefined} className="text-[14px] leading-relaxed text-ink" /> : null;
            case "thinking": return item.open ? (
              <div key={item.key} className="flex items-center gap-2 text-[12px] text-mute">
                <span className="flex gap-1">{[0, 1, 2].map(i => <span key={i} className="size-1.5 animate-bounce rounded-full bg-seal" style={{ animationDelay: `${i * 140}ms` }} />)}</span>
                <span className="shrink-0 font-semibold">{tr("在想", "Thinking")}</span>
                <span className="num min-w-0 flex-1 truncate text-[11px] opacity-70 [direction:rtl] [text-align:left]"><bdi>{fold(item.text.replace(/\s+/g, " "), 110)}</bdi></span>
              </div>
            ) : null;
            case "tool": return item.parent && kids.has(item.parent) ? null : <ToolCard key={item.key} item={item} session={sid} kids={kids.get(item.id)} computer={computerOn} onListing={onListing} />;
            case "approval": return <Approval key={item.key} item={item} onAnswer={allow => chat.answer(item.id, allow)} />;
            case "owner_action": return <OwnerActionCard key={item.key} item={item} session={sid} onAnswer={(allow, result) => chat.answer(item.id, allow, result)} />;
            case "notice": return <div key={item.key} className={`text-[12px] ${item.tone === "error" ? "text-seal-deep" : "text-mute"}`}>{item.text === "stopped" ? tr("已停下。", "Stopped.") : item.code === "too_many_steps" ? tr(`这一轮它已经做了 ${item.steps ?? "很多"} 步，先停在这里。说一声"继续"，它就接着做。`, `It has taken ${item.steps ?? "a great many"} steps this turn and has stopped here. Say "continue" and it carries on.`) : item.text === "restarted" ? tr("服务重启过，这件事没有做完。需要的话再说一次。已经付款的订单可以在「订单」里查看。", "The service restarted before this was finished. Ask again if you still need it. Anything already paid for is under Orders.") : item.text}</div>;
          }
        })}
        </div>
      </div>
    </div>
  );

  const composer = (
    <div className={`relative ${game ? `${frame} p-2` : "border-t border-line p-3"}`}>
      {(rows.length > 0 || nothing) && (
        <div role="listbox" aria-label={slash ? tr("命令", "Commands") : tr("工作区里的文件", "Files in the workspace")} className="absolute bottom-full left-2 right-2 z-20 mb-1 max-h-64 overflow-y-auto rounded-xl border border-ink bg-card py-1 shadow-[0_10px_28px_-12px_rgba(28,25,17,0.5)]">
          <div className="px-3 pb-1 pt-0.5 text-[10.5px] font-bold uppercase tracking-wider text-mute">{slash ? tr("命令", "Commands") : tr("工作区里的文件", "Files in the workspace")}</div>
          {rows.map((r, i) => (
            <button key={r.key} type="button" role="option" aria-selected={i === row} onMouseDown={e => e.preventDefault()} onMouseEnter={() => setRow(i)} onClick={r.pick}
              className={`flex w-full items-baseline gap-2 px-3 py-1 text-left text-[12.5px] ${i === row ? "bg-rule" : ""}`}>
              <span className="num max-w-[55%] shrink-0 truncate font-semibold text-ink">{r.title}</span><span className="min-w-0 flex-1 truncate text-mute">{r.note}</span>
            </button>
          ))}
          {nothing && <div className="px-3 py-1 text-[12px] text-mute">{known?.length ? tr("没有名字里带这几个字的文件", "No file has that in its name") : tr("工作区里还没有文件", "The workspace has no files yet")}</div>}
        </div>
      )}
      {game && (hint || presets) && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {hint}
          {presets && (asks.length > 0 ? asks.map((q): [string, string] => [q, q]) : GAME_PRESETS()).map(([label, prompt]) => (
            <button key={label} type="button" onClick={() => send(prompt)}
              className="rounded-full border border-ink/40 bg-paper px-2.5 py-0.5 text-[11.5px] font-semibold text-ink hover:border-ink hover:bg-rule">
              {label}
            </button>
          ))}
        </div>
      )}
      <PendingPictures files={files.filter(f => PICTURE.test(f.path)).map(f => f.file)} />
      {attached.length > 0 && <div className="mb-2"><FileChips files={attached} onRemove={removeFile} /></div>}
      {note && <div role="status" className="mb-2 flex items-start gap-2 break-words text-[12px] text-ink-2"><span className="min-w-0 flex-1">{note}</span><button type="button" onClick={() => setNote(null)} aria-label={tr("知道了", "Dismiss")} className="shrink-0 text-[13px] leading-none text-mute hover:text-ink">×</button></div>}
      {chat.sendError && <div role="alert" className="mb-2 break-words text-[12px] text-seal-deep">{chat.sendError}</div>}
      <div className="flex items-end gap-2">
        {game && (
          <button type="button" onClick={() => onToggle?.(!open)} className="relative flex shrink-0 items-center gap-1.5 rounded-lg px-1.5 py-1 hover:bg-rule" title={tr("展开 / 收起对话", "Show / hide the conversation")}>
            <AgentFace className={`h-6 w-8 ${busy ? "bob" : ""}`} />
            {!open && (status || items.length > 0) && <span className={`max-w-[150px] truncate text-[12px] font-semibold ${busy ? "text-seal" : "text-mute"}`}>{status || tr("展开对话", "Open chat")}</span>}
            {!open && waiting && <span className="absolute -right-1 -top-1 size-2.5 rounded-full bg-seal" />}
          </button>
        )}
        {owner && <button type="button" disabled={!!off} onClick={() => picker.current?.click()} aria-label={tr("添加文件", "Attach files")} title={tr("添加图片、文档、表格、压缩包或任何文件。文件夹可以直接拖进来，截图可以直接粘贴；都会留在这个对话的工作区里", "Attach pictures, documents, spreadsheets, archives or any file. Drop a folder here, or paste a screenshot; all of it stays in this conversation's workspace.")} className="grid size-9 shrink-0 place-items-center rounded-lg text-ink-2 hover:bg-rule hover:text-ink disabled:opacity-40"><Icon name="clip" className="size-[18px]" /></button>}
        <input ref={picker} type="file" multiple className="hidden" onChange={e => { attach(fromInput(e.target.files)); e.target.value = ""; }} />
        <textarea ref={box} rows={1} value={draft} disabled={!!off}
          onChange={e => { setDraft(e.target.value); setCaret(e.target.selectionStart ?? e.target.value.length); if (shut) setShut(null); }}
          onSelect={e => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={e => {
            const typing = e.nativeEvent.isComposing || e.keyCode === 229; // an input method is still putting a word together
            if (!typing && rows.length > 0) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); e.stopPropagation(); setRow(n => (n + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length); return; }
              if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); e.stopPropagation(); rows[Math.min(row, rows.length - 1)].pick(); return; }
              if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setShut(token); return; }
            }
            if (e.key === "Enter" && !e.shiftKey && !typing) { e.preventDefault(); if (canSend) send(); }
            if (e.key !== "Escape" || game) e.stopPropagation();
          }}
          onPaste={e => {
            if (!owner || !e.clipboardData.files.length) return;
            e.preventDefault();
            // a pasted screenshot is always called image.png: give each its own name, or the next one replaces it
            const stamp = Date.now();
            attach([...e.clipboardData.files].map((f, i) => { const name = f.name && f.name !== "image.png" ? f.name : `paste-${stamp}-${i}.${(f.type.split("/")[1] || "png").replace("jpeg", "jpg")}`; return { file: f, path: name }; }));
          }}
          aria-label={tr(`给 ${me.name} 发消息`, `Message ${me.name}`)}
          placeholder={placeholder ?? off ?? (game || hasWork ? tr(`跟 ${me.name} 说…`, `Tell ${me.name}…`) : tr(`跟 ${me.name} 说：要办什么事、想卖什么、要改什么设置…`, `Tell ${me.name} what to do, what to sell, or what to change…`))}
          className={`field-sizing-content max-h-[168px] min-h-[38px] min-w-0 flex-1 select-text resize-none overflow-y-auto rounded-lg border bg-paper px-3 py-2 text-[14px] leading-[1.45] outline-none focus:border-ink ${game ? "border-ink/30" : "border-line"}`} />
        {busy ? (
          <button type="button" onClick={() => chat.stop()} className="shrink-0 rounded-lg border-2 border-ink bg-card px-3.5 py-1.5 text-[13px] font-bold shadow-[0_3px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none">{tr("停", "Stop")}</button>
        ) : (
          <button type="button" disabled={!canSend || sending || (!!off && !ownWallet)} onClick={() => send()} className="shrink-0 rounded-lg border-2 border-ink bg-seal px-3.5 py-1.5 text-[13px] font-bold text-card shadow-[0_3px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none disabled:opacity-45">{sending || auth.signing ? tr("发送中", "Sending") : tr("发送", "Send")}</button>
        )}
      </div>
      {hasWork && !game && !off && <div className="mt-1.5 truncate pl-11 text-[10.5px] text-mute">{tr("Enter 发送 · Shift+Enter 换行 · @ 引用工作区里的文件 · / 命令 · 文件直接拖进来", "Enter sends · Shift+Enter for a new line · @ names a workspace file · / for commands · drop files anywhere")}</div>}
    </div>
  );

  // Files can be dropped anywhere on the chat; folders are walked.
  const drop = {
    onDragOver: (e: React.DragEvent) => { if (off || !owner || !e.dataTransfer.types.includes("Files")) return; e.preventDefault(); e.stopPropagation(); setDragging(true); },
    onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); },
    onDrop: async (e: React.DragEvent) => { if (off || !owner || !e.dataTransfer.types.includes("Files")) return; e.preventDefault(); e.stopPropagation(); setDragging(false); attach(await collectDropped(e.dataTransfer)); },
  };
  const dropHint = dragging && <div className="pointer-events-none absolute inset-1.5 z-10 grid place-items-center rounded-xl border-2 border-dashed border-seal bg-card/90 text-[14px] font-bold text-seal">{hasWork ? tr("松手就放进它的工作区", "Drop to put it in its workspace") : tr("松手就加进来", "Drop to attach")}</div>;

  if (game) return <div {...drop} className={`relative flex flex-col gap-2 ${className}`}>{open && panel}{composer}{dropHint}</div>;
  return <div {...drop} className={`relative flex min-h-0 flex-col overflow-hidden rounded-xl border border-line bg-card ${className}`}>{panel}{composer}{dropHint}</div>;
}
