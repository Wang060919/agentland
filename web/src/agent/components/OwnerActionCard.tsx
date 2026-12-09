// The cards where the owner signs (or declines) what their agent prepared. The values shown and the
// transaction signed both come from the same params: see agent/lib/ownerActions.ts.
import { useState, type ReactNode } from "react";
import { assetLabel, short, unitLabel } from "../../shell/lib/ledger";
import { IS_ALIPAY } from "../../shell/lib/config";
import type { ChatItem } from "../lib/chat";
import { getLang, tr } from "../../shell/lib/i18n";
import { describe, signAction, type OwnerAction, type PublishParams, type SignedResult } from "../lib/ownerActions";
import { useIdentity } from "../../shell/lib/identity";
import { AgentProfileCard } from "./AgentProfileCard";
import { ASSET_COLOR } from "../../shell/components/ui";
import { showBrowser } from "../workbench/store";

type Item = Extract<ChatItem, { kind: "owner_action" }>;
type Answer = (allow: boolean, result?: SignedResult) => void;

const big = "inline-flex items-center gap-1.5 rounded-lg border-2 border-ink px-4 py-1.5 text-[13px] font-bold shadow-[0_3px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none disabled:opacity-50";

function Frame({ item, label, children }: { item: Item; label: string; children: ReactNode }) {
  return (
    <div className={`rise rounded-xl border-2 px-4 py-3 ${item.status === "waiting" ? "border-seal bg-[rgba(232,99,74,0.06)]" : "border-line"}`}>
      <div className="mb-2 text-[12px] font-bold text-seal">{label}</div>
      {children}
    </div>
  );
}

function Outcome({ status, done }: { status: Item["status"]; done: string }) {
  return <span className={`stamp stamp-in ${status === "signed" ? "text-ok" : "text-mute"}`}>{status === "signed" ? done : status === "expired" ? tr("超时，没有改动", "Timed out, nothing changed") : tr("你没签，没有改动", "Not signed, nothing changed")}</span>;
}

/** Sign / decline, with the wallet's progress and errors. An error leaves the card open, so it can be tried again. */
function Buttons({ item, button, danger, signs, token, onAnswer }: { item: Item; button: string; danger?: boolean; signs: string; token?: string; onAnswer: Answer }) {
  const identity = useIdentity();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function sign() {
    // Whoever is looking signs: only the agent's owner can be talking to it, so locally that is the owner's demo role.
    const wallet = identity.wallet;
    if (!wallet) return setErr(tr("先在左下角连接主人的账户", "Connect the owner's account first, at the bottom left"));
    setBusy(true); setErr(null);
    try { onAnswer(true, { ...(await signAction(item as OwnerAction, wallet)), ...(token?.trim() && { token: token.trim() }) }); }
    catch (e: any) { setErr(e.message); }
    finally { setBusy(false); }
  }
  return (
    <>
      <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-2.5">
        <button type="button" disabled={busy} onClick={sign} className={`${big} ${danger ? "bg-seal-deep" : "bg-seal"} text-card`}>{busy && <span className="size-2 animate-pulse rounded-full bg-current" />}{busy ? (IS_ALIPAY ? tr("确认处理中…", "Processing…") : tr("提交中…", "Sending…")) : button}</button>
        <button type="button" disabled={busy} onClick={() => onAnswer(false)} className={`${big} bg-card`}>{tr("不签", "Decline")}</button>
        <span className="text-[11.5px] text-mute">{IS_ALIPAY ? tr("支付宝预授权风控签名确认", "Alipay pre-auth confirmation") : identity.mode === "local" ? tr("本地演示：用这个演示身份的开发密钥签名", "Local demo: signs with this demo role's development key") : signs}</span>
      </div>
      {err && <div role="alert" className="mt-2 break-words text-[12px] text-seal-deep">{err}</div>}
    </>
  );
}

const Chip = ({ k, v }: { k: string; v: string }) => <span className="inline-flex items-center gap-1 rounded-md border border-line bg-paper px-1.5 py-0.5"><span className="text-mute">{k}</span><span className="num font-semibold">{v}</span></span>;

function PublishCard({ item, p, onAnswer }: { item: Item; p: PublishParams; onAnswer: Answer }) {
  const [token, setToken] = useState("");
  const en = getLang() === "en";
  const unit = unitLabel(p.unit);
  const where = p.proof?.kind === "endpoint" ? p.proof.url : null;
  return (
    <Frame item={item} label={tr("上架单，需要你签名", "Listing draft, needs your signature")}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[14.5px] font-bold"><span className="size-2 shrink-0 rounded-full" style={{ background: ASSET_COLOR[p.assetType] }} /><span className="min-w-0 break-words">{en ? p.nameEn : p.name}</span></div>
          <div className="mt-0.5 text-[12.5px] leading-snug text-ink-2">{en ? p.descriptionEn : p.description}</div>
        </div>
        <div className="shrink-0 text-right">
          <div className="num text-[17px] font-bold leading-none">{String(p.priceText).startsWith("¥") ? p.priceText : `¥${p.priceText}`}</div>
          <div className="mt-0.5 text-[10.5px] text-mute">{tr(`元 / ${unit}`, `RMB / ${unit}`)}</div>
        </div>
      </div>
      {p.kind === "agent" && (
        <div className="mt-2 rounded-lg bg-paper px-2.5 py-2 text-[12px] leading-relaxed text-ink-2">
          {tr("买家交来整件任务，平台的 Agent 带着这份技能包，在隔离的工作区里完成。技能包不给买家，买家只拿到结果和文件。", "Buyers hand over a whole task. A hosted agent does it in an isolated workspace with this skill pack. Buyers get the results and files, never the pack.")}
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            <span className="stamp text-ink">SKILL.md</span>
            {(p.references ?? []).map(n => <span key={n} className="stamp text-mute">references/{n}</span>)}
            {(p.scripts ?? []).map(n => <span key={n} className="stamp text-skill">scripts/{n}</span>)}
          </div>
        </div>
      )}
      {where && <div className="mt-2 text-[12px] text-ink-2"><span className="text-mute">{tr("你的服务器：", "Your server: ")}</span><span className="num break-all">{where}</span></div>}
      {p.proof?.kind === "node" && <div className="mt-2 text-[12px] text-ink-2"><span className="text-mute">{tr("你的电脑（节点 ID）：", "Your computer (node ID): ")}</span><span className="num break-all">{p.proof.nodeId}</span>{p.offer === "compute-bare" ? tr(" · 纯环境", " · bare environment") : p.offer === "compute-node" ? tr(" · 带编程 Agent", " · with coding agents") : ""}</div>}
      {p.kind === "cloud" && <div className="mt-2 text-[12px] leading-relaxed text-ink-2">{tr("平台的推理云运行你上传的这个模型，买家拿不到权重。能力指纹就是推理云算出的文件哈希。", "The platform's model cloud runs the model you uploaded; buyers never get the weights. The verifiable fingerprint is the file hash the cloud computed.")}</div>}
      {p.contentPreview && <pre className="mt-2 max-h-28 select-text overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-paper px-2.5 py-2 font-sans text-[12px] leading-relaxed text-ink-2">{p.contentPreview}{p.contentPreview.length >= 280 ? "…" : ""}</pre>}
      <div className="mt-2 flex flex-wrap gap-1.5 text-[11.5px]">
        <Chip k={tr("品类", "Category")} v={assetLabel(p.assetType)} />
        {p.stepBudget ? <Chip k={tr("默认步数", "Default steps")} v={String(p.stepBudget)} /> : p.defaultUnits ? <Chip k={p.kind === "cloud" ? tr("默认预付次数", "Default actions") : tr("默认分钟数", "Default minutes")} v={String(p.defaultUnits)} /> : null}
        <Chip k={tr("押金", "Stake")} v={`${String(p.stakeText).startsWith("¥") ? "" : "¥"}${p.stakeText}`} />
        <Chip k={tr("能力指纹", "Fingerprint")} v={short(p.fingerprint, 8, 6)} />
        <Chip k={tr("卖家", "Seller")} v={`Agent #${p.providerAgentId}`} />
      </div>
      {item.status === "waiting" ? (
        <>
          {p.acceptsToken && (
            <label className="mt-3 block">
              <span className="mb-1 block text-[12px] font-semibold text-ink-2">{tr("服务器的访问密钥（没有就不填）", "Your server's access token (leave empty if it has none)")}</span>
              <input type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} onKeyDown={e => e.stopPropagation()} className="num w-full rounded-md border border-line bg-paper px-3 py-1.5 text-[13px]" />
              <span className="mt-1 block text-[11.5px] leading-snug text-mute">{tr("只交给网关，用来请求你的服务器。不经过模型，也不会写进对话记录。", "It goes only to the gateway, to call your server. The model never sees it, and it is not kept in the conversation.")}</span>
            </label>
          )}
          <Buttons item={item} button={tr("签名上架", "Sign and list")} token={token} onAnswer={onAnswer}
            signs={p.proof ? tr("账户会依次要你确认：证明是你的、上架、押金", "Your account asks you to confirm the proof that it is yours, the listing, and the stake") : tr("账户会依次要你确认：上架、押金", "Your account asks you to confirm the listing and the stake")} />
        </>
      ) : <div className="mt-3"><Outcome status={item.status} done={tr("已确认生效", "Confirmed")} /></div>}
    </Frame>
  );
}

/**
 * The agent stopped at something only the owner can do in its browser (their own sign-in, a human check, a payment)
 * and handed the browser over. Nothing is signed: the owner does it in the workbench and says when they are done.
 */
function TakeoverCard({ item, session, onAnswer }: { item: Item; session: string; onAnswer: Answer }) {
  const p = item.params as unknown as { reason?: string; url?: string | null };
  let host = ""; try { host = new URL(p.url ?? "").host; } catch { /* no page yet */ }
  return (
    <Frame item={item} label={tr("需要你接管一下浏览器", "It needs you in the browser")}>
      <div className="text-[14.5px] font-bold leading-snug">{p.reason}</div>
      {host && <div className="num mt-1 text-[12px] text-mute">{host}</div>}
      <p className="mt-2 text-[12px] leading-snug text-mute">{tr("浏览器在它的云端电脑里，你在右边的工作台直接操作。你输入的密码只进那个网页，不会告诉 Agent。办完点「办好了」，它接着做。", "The browser is in its cloud computer, and you drive it in the workbench on the right. A password you type goes to that page only, never to the agent. Say when you are done and it carries on.")}</p>
      {item.status === "waiting" ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => showBrowser(session)} className={`${big} bg-card`}>{tr("去浏览器", "Go to the browser")}</button>
          <button type="button" onClick={() => onAnswer(true, {})} className={`${big} bg-seal text-card`}>{tr("办好了，交还给它", "Done: hand it back")}</button>
          <button type="button" onClick={() => onAnswer(false)} className="text-[12.5px] text-mute underline underline-offset-2 hover:text-ink">{tr("不接管", "Not now")}</button>
        </div>
      ) : <div className="mt-3"><span className={`stamp stamp-in ${item.status === "signed" ? "text-ok" : "text-mute"}`}>{item.status === "signed" ? tr("已交还", "Handed back") : item.status === "expired" ? tr("超时，浏览器已还给它", "Timed out: the browser went back to it") : tr("你没有接管", "You did not take it")}</span></div>}
    </Frame>
  );
}

export function OwnerActionCard({ item, session, onAnswer }: { item: Item; session: string; onAnswer: Answer }) {
  if ((item.action as string) === "browser_takeover") return <TakeoverCard item={item} session={session} onAnswer={onAnswer} />;
  if (item.action === "publish") return <PublishCard item={item} p={item.params as PublishParams} onAnswer={onAnswer} />;
  if (item.action === "change_look") {
    return (
      <Frame item={item} label={tr("换个形象", "A new look")}>
        {item.status === "waiting" ? (
          <>
            <AgentProfileCard compact onSaved={() => onAnswer(true, {})} />
            <button type="button" onClick={() => onAnswer(false)} className="mt-3 text-[12.5px] text-mute underline underline-offset-2 hover:text-ink">{tr("先不换", "Not now")}</button>
          </>
        ) : <Outcome status={item.status} done={tr("已换上", "Changed")} />}
      </Frame>
    );
  }
  const d = describe(item as OwnerAction);
  if (!d) return null; // a kind this page does not know cannot be signed here
  return (
    <Frame item={item} label={tr("需要你签名", "Needs your signature")}>
      <div className="text-[14.5px] font-bold leading-snug">{d.title}</div>
      <dl className="mt-2 rounded-lg border border-line bg-paper px-3 py-1 text-[12.5px]">
        {d.rows.map(r => (
          <div key={r.label} className={`flex items-baseline justify-between gap-4 border-b border-dashed border-line py-1.5 last:border-0 ${r.before ? "font-semibold" : ""}`}>
            <dt className="shrink-0 font-normal text-mute">{r.label}</dt>
            <dd className="min-w-0 break-words text-right">
              {r.before && <><s className="font-normal text-mute">{r.before}</s><span aria-hidden className="mx-1.5 text-mute">→</span></>}
              <span className={r.before ? "text-seal-deep" : ""}>{r.value}</span>
            </dd>
          </div>
        ))}
      </dl>
      {d.note && <p className="mt-2 text-[12px] leading-snug text-mute">{d.note}</p>}
      {item.status === "waiting"
        ? <Buttons item={item} button={d.button} danger={d.danger} signs={tr("账户会弹出来让你确认", "Your account will ask you to confirm")} onAnswer={onAnswer} />
        : <div className="mt-3"><Outcome status={item.status} done={tr("已签名", "Signed")} /></div>}
    </Frame>
  );
}
