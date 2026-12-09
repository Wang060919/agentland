// The live screen, in two frames: a page of the app, and a full-screen stage for projection.
// Both fill one screen. In the app the feed and the side column scroll on their own; on stage nothing
// scrolls, so the newest trades stay in view and older ones run off the bottom.
import { CNY_ASSET, formatAmount, isZeroAccount, lname, type LedgerEvent } from "../../shell/lib/ledger";
import { DEMO_ASSET, DEMO_LISTINGS, useLedgerEvents } from "../../shell/lib/demo";
import { loadCatalog, marketStats } from "../../shell/lib/data";
import { usePoll } from "../../shell/lib/hooks";
import { networkName, txUrl } from "../../shell/lib/config";
import { LangToggle, count, getLang, quoted, tr } from "../../shell/lib/i18n";
import { Page, Pane, Panes } from "../../shell/components/shell";
import { ASSET_COLOR } from "../../shell/components/ui";
import { DecisionView } from "../components/TaskPanel";
import { listDecisions, logText } from "../../agent/lib/tasks";
import { ownerReady } from "../../agent/lib/agentAuth";
import { AUDITOR_AGENT_ID, auditLabel, listAudits } from "../../shell/lib/auditor";
import { useProfile } from "../../agent/lib/profile";

type Tone = "start" | "quiet" | "deliver" | "ok" | "alarm";
const KIND: Record<string, { zh: string; en: string; tone: Tone }> = {
  OrderCreated: { zh: "支付宝冻结托管", en: "Alipay escrow locked", tone: "start" },
  OrderAccepted: { zh: "接单执行", en: "Accepted", tone: "quiet" },
  OrderDelivered: { zh: "交付 · 四项验真回执", en: "Delivered · 4-check receipt", tone: "deliver" },
  OrderSettled: { zh: "分账结算 90/5/5", en: "Settled 90/5/5", tone: "ok" },
  OrderRefunded: { zh: "原路退回", en: "Auto-refunded", tone: "quiet" },
  OrderRejected: { zh: "拒单退回", en: "Rejected · refunded", tone: "quiet" },
  OrderChallenged: { zh: "发起验真挑战", en: "Challenged", tone: "alarm" },
  ChallengeResolved: { zh: "裁决 · 赔付", en: "Ruling · payout", tone: "alarm" },
  MandateSet: { zh: "预授权额度卡生效", en: "Pre-auth card set", tone: "start" },
  MandateRevoked: { zh: "一键冻结额度卡", en: "Pre-auth card frozen", tone: "alarm" },
  ListingPublished: { zh: "新能力上架", en: "New listing", tone: "quiet" },
  ReputationUpdated: { zh: "信用分变化", en: "Reputation updated", tone: "quiet" },
};

// Two skins for one screen: the paper ledger the rest of the app uses, and a dark stage for projection.
const PAPER = {
  dim: "text-mute", live: "text-seal", panelTitle: "text-[13.5px] font-semibold", pad: "p-4",
  card: "border-line bg-card", button: "border-line text-ink-2 hover:border-ink hover:text-ink", row: "text-[13.5px]", tile: "text-[22px]",
  slashRow: "border-seal-deep/50 bg-seal/10", slashTile: "border-seal-deep/50 bg-seal/10", alarm: "text-seal-deep", slashBox: "border-seal-deep bg-card",
  tones: { start: "var(--color-wait)", quiet: "var(--color-mute)", deliver: "var(--color-model)", ok: "var(--color-ok)", alarm: "var(--color-seal-deep)" } as Record<Tone, string>,
};
const STAGE = {
  dim: "text-cream-dim", live: "text-amber", panelTitle: "pixel text-[15px] text-amber", pad: "p-5",
  card: "border-[#b67c4238] bg-stage-2", button: "border-[#b67c4238] text-cream hover:border-amber", row: "text-[15px]", tile: "text-[36px]",
  slashRow: "border-[#e8634a] bg-[#e8634a1f]", slashTile: "border-[#e8634a] bg-[#e8634a14]", alarm: "text-[#e8634a]", slashBox: "border-[#e8634a]",
  tones: { start: "var(--color-amber)", quiet: "var(--color-cream-dim)", deliver: "#8fb3d9", ok: "#7fb38a", alarm: "#e8634a" } as Record<Tone, string>,
};

/** @param tv projection mode: the live screen alone, with its own slim title bar. */
export function LivePage({ tv = false }: { tv?: boolean }) {
  const events = useLedgerEvents(2000);
  const decisions = usePoll(() => listDecisions(), [], 1500);
  const latest = decisions.data?.[0];
  const audits = usePoll(() => listAudits(), [], 2000);
  const auditorOrders = new Set((events.data ?? []).filter(e => e.name === "OrderCreated" && BigInt(e.args.buyerAgentId) === AUDITOR_AGENT_ID).map(e => String(e.args.orderId)));
  const catalog = usePoll(loadCatalog, [], 10000);
  const list = (events.data ?? []).filter(e => KIND[e.name]).slice(tv ? -16 : -60).reverse();
  const stats = events.data ? marketStats(events.data) : null;
  const settleAsset = catalog.data?.listings.find(l => l.settleAsset && !isZeroAccount(l.settleAsset))?.settleAsset ?? (events.demo ? DEMO_ASSET : CNY_ASSET);
  const orderListing = new Map<string, string>();
  for (const e of events.data ?? []) if (e.name === "OrderCreated") orderListing.set(String(e.args.orderId), String(e.args.listingId));
  const nameOf = (e: LedgerEvent) => {
    const lid = e.args.listingId !== undefined ? String(e.args.listingId) : orderListing.get(String(e.args.orderId));
    // The recording has its own listings. The same number on the live chain is somebody else's: naming that one would accuse the wrong seller.
    return lid ? (events.demo ? DEMO_LISTINGS[lid] : catalog.data?.byLedgerId.get(lid)) : undefined;
  };
  const lastSlash = [...(events.data ?? [])].reverse().find(e => e.name === "ChallengeResolved" && e.args.upheld);
  const lastLog = latest?.log.at(-1);
  const k = tv ? STAGE : PAPER;
  const { name } = useProfile();
  const tiles: [string, string][] = [
    [tr("订单", "Orders"), stats ? String(stats.orders) : "—"],
    [tr("结算", "Settled"), stats ? String(stats.settled) : "—"],
    [tr("结算额 (RMB)", "Volume (RMB)"), stats ? `¥${formatAmount(stats.volume, settleAsset, false)}` : "—"],
    [tr("作假拦截", "Fraud caught"), stats ? String(stats.caught) : "—"],
  ];

  const source = events.demo ? tr("离线舞台回放", "Offline stage replay") : `${networkName(tr)} · ${tr("每 2 秒同步实时清算与验真流水", "syncing live RMB settlement & audit stream every 2 s")}`;
  const badge = <span className={`pixel text-[14px] ${events.demo ? k.dim : k.live}`}>{events.demo ? tr("回放", "REPLAY") : tr("实时", "LIVE")}</span>;
  const controls = <>
    <button type="button" className={`rounded-md border px-3 py-1.5 text-[12.5px] ${events.demo ? "border-amber text-amber" : k.button}`} onClick={() => events.setDemo(!events.demo)}>{events.demo ? tr("回到实时流水", "Back to live rail") : tr("离线回放", "Offline replay")}</button>
    {tv && <LangToggle dark />}
    <a href={tv ? "#/live" : "#/live/tv"} className={`rounded-md border px-3 py-1.5 text-[12.5px] ${k.button}`}>{tv ? tr("退出投屏", "Exit projection") : tr("投屏模式", "Projection mode")}</a>
  </>;
  const feed = (
    <ol className={tv ? "space-y-2.5" : "space-y-2"}>
      {list.length === 0 && <li className={k.dim}>{events.error ? tr(`读取失败：${events.error}`, `Failed to read: ${events.error}`) : tr("等待第一笔交易…", "Waiting for the first trade…")}</li>}
      {list.map(e => {
        const kind = KIND[e.name];
        const listing = nameOf(e);
        const slash = e.name === "ChallengeResolved" && e.args.upheld;
        return (
          <li key={`${e.txHash}-${e.logIndex}`} className={`slide-in flex items-center gap-4 rounded-lg border ${tv ? "px-4 py-3" : "px-3.5 py-2"} ${slash ? k.slashRow : tv ? k.card : "border-line bg-paper/60"}`}>
            <span className={`w-44 shrink-0 font-semibold ${tv ? "text-[14px]" : "text-[13px]"}`} style={{ color: k.tones[slash ? "alarm" : kind.tone] }}>
              {slash ? tr("抓到作假 · 罚没", "Fraud caught · slashed") : tr(kind.zh, kind.en)}
              {e.args.orderId !== undefined && auditorOrders.has(String(e.args.orderId)) && !slash ? <span className={`block text-[11px] font-normal ${k.dim}`}>{tr("平台抽查", "Platform audit")}</span> : null}
            </span>
            <span className={`flex min-w-0 flex-1 items-center gap-2 ${k.row}`}>
              {listing && <span className="size-2.5 shrink-0 rounded-full" style={{ background: ASSET_COLOR[listing.assetType ?? ""] }} />}
              <span className="truncate">{listing ? lname(listing) : e.name.startsWith("Mandate") ? `Agent #${e.args.buyerAgentId}` : e.name === "ReputationUpdated" ? `Agent #${e.args.providerAgentId}` : ""}</span>
              {e.args.orderId !== undefined && <a href={`#/order/${String(e.args.orderId)}`} className={`num text-[13px] underline decoration-dotted underline-offset-2 ${k.dim}`}>#{String(e.args.orderId)}</a>}
            </span>
            <span className={`num shrink-0 text-right ${tv ? "text-[14px]" : "text-[13px]"}`}>
              {e.name === "OrderCreated" && formatAmount(e.args.amount, settleAsset)}
              {e.name === "OrderSettled" && (
                <span title={tr("按实际用量 90/5/5 分账清算，未用金额原路退回", "Settled 90/5/5 on actual usage; unused balance auto-refunds")}>
                  <span className="block">{formatAmount(BigInt(e.args.providerAmount) + BigInt(e.args.collaboratorAmount) + BigInt(e.args.platformAmount), settleAsset)}</span>
                  <span className={`block text-[11px] font-normal ${k.dim}`}>
                    {tr(`卖 ¥${formatAmount(e.args.providerAmount, settleAsset, false)} · 协 ¥${formatAmount(e.args.collaboratorAmount, settleAsset, false)} · 平 ¥${formatAmount(e.args.platformAmount, settleAsset, false)}`, `seller ¥${formatAmount(e.args.providerAmount, settleAsset, false)} · collab ¥${formatAmount(e.args.collaboratorAmount, settleAsset, false)} · platform ¥${formatAmount(e.args.platformAmount, settleAsset, false)}`)}
                  </span>
                </span>
              )}
              {e.name === "ReputationUpdated" && <span>{Number(e.args.qualityScoreBps) / 100}%</span>}
              {slash && <span className={k.alarm}>{tr("罚没", "slashed")} {formatAmount(e.args.slashedStake, settleAsset)}</span>}
            </span>
            {txUrl(e.txHash) ? <a href={txUrl(e.txHash)} target="_blank" rel="noreferrer" className={`num shrink-0 text-[12px] underline decoration-dotted underline-offset-2 ${tv ? "text-amber" : "text-seal"}`}>{tr("回执", "Receipt")}</a> : null}
          </li>
        );
      })}
    </ol>
  );
  const side = (
    <div className={tv ? "space-y-5" : "space-y-3.5"}>
      <div className="grid grid-cols-2 gap-3">
        {tiles.map(([label, v], i) => (
          <div key={label} className={`rounded-xl border px-4 py-3 ${i === 3 ? k.slashTile : k.card}`}>
            <div className={`text-[12.5px] ${k.dim}`}>{label}</div>
            <div className={`num mt-1 font-semibold leading-none ${k.tile} ${i === 3 ? k.alarm : ""}`}>{v}</div>
          </div>
        ))}
      </div>

      <div className={`rounded-xl border ${k.pad} ${k.card}`}>
        <h2 className={k.panelTitle}>{tr(`${name} 在想什么`, `What ${name} is thinking`)}</h2>
        {latest ? (
          <div className="mt-3 space-y-3">
            <p className={tv ? "text-[17px] leading-snug" : "text-[14.5px] leading-snug"}>{tr("主人：", "Owner: ")}{quoted(latest.task)}</p>
            <DecisionView decision={latest} dark={tv} />
            {lastLog && <p className={`text-[13px] ${k.dim}`}>{logText(lastLog)}</p>}
          </div>
        ) : (
          <p className={`mt-3 leading-relaxed ${tv ? "text-[15px]" : "text-[13.5px]"} ${k.dim}`}>
            {!ownerReady() ? tr("Agent 的主人登录后才能看到", "Only the agent's owner can see this, after signing in") : decisions.error ? tr("Agent 服务未连接（本地请运行 npm run local）", "Agent service not connected (locally, run npm run local)") : tr("等主人派任务…", "Waiting for the owner's task…")}
          </p>
        )}
      </div>

      <div className={`rounded-xl border ${k.pad} ${k.card}`}>
        <h2 className={k.panelTitle}>{tr("平台验真 · 金丝雀拦截", "Platform Verification · Canary Intercepts")}</h2>
        <div className="mt-3 space-y-2">
          {(audits.data?.audits ?? []).slice(0, 4).map(a => (
            <div key={`${a.at}-${a.probe}`} className={`flex items-center justify-between gap-3 ${k.row}`}>
              <span className="truncate">{getLang() === "en" ? a.nameEn || a.name : a.name}</span>
              <span className="shrink-0" style={{ color: k.tones[a.status === "slashed" ? "alarm" : a.status === "passed" ? "ok" : "quiet"] }}>{auditLabel(a.status).text}</span>
            </div>
          ))}
          {!audits.data?.audits.length && (
            <p className={`${tv ? "text-[14px]" : "text-[13.5px]"} ${k.dim}`}>
              {audits.error ? tr("抽查服务未连接", "Audit service not connected") : tr(`已承诺题库 ${audits.data?.sets.length ?? 0} 套，等待第一次抽查…`, `${count(audits.data?.sets.length ?? 0, "question set")} committed, waiting for the first audit…`)}
            </p>
          )}
        </div>
      </div>

      {lastSlash && (
        <div className={`rounded-xl border-2 p-5 text-center ${k.slashBox}`}>
          <div className={`stamp-big ${k.alarm}`}>{tr("罚没", "SLASHED")}</div>
          <p className={`mt-3 text-[14px] ${k.dim}`}>
            {tr(
              `订单 #${String(lastSlash.args.orderId)}：冒充模型被抽查抓到，押金 ${formatAmount(lastSlash.args.slashedStake, settleAsset)} 赔给买方，卖家信誉清零`,
              `Order #${String(lastSlash.args.orderId)}: an audit caught an impostor model. ${formatAmount(lastSlash.args.slashedStake, settleAsset)} of its stake went to the buyer, and the seller's reputation dropped to zero.`,
            )}
          </p>
        </div>
      )}
    </div>
  );

  if (tv) {
    return (
      <div className="flex h-dvh flex-col overflow-hidden bg-stage text-cream">
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[#b67c4238] px-8 py-3">
          <div className="flex items-center gap-3">
            <img src="/dotti.png" alt="" className="size-9 object-contain [image-rendering:pixelated]" />
            <span className="pixel text-[20px]">AgentLand Exchange</span>
            <span className="rounded bg-[var(--color-alipay)] px-2 py-0.5 text-[11.5px] font-bold text-white">{tr("PAYATHON 2026 · 支付宝担保清算", "PAYATHON 2026 · Alipay Escrow")}</span>
            {badge}
            <span className={`text-[13px] ${k.dim}`}>{source}</span>
          </div>
          <div className="flex items-center gap-3">{controls}</div>
        </div>
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] gap-8 px-8 pt-6">
          <section className="flex min-h-0 flex-col">
            <h2 className="pixel mb-4 shrink-0 text-[15px] text-amber">{tr("交易流", "Trade feed")}</h2>
            <div className="min-h-0 flex-1 overflow-hidden [mask-image:linear-gradient(#000_88%,transparent)]">{feed}</div>
          </section>
          <div className="min-h-0 overflow-y-auto pb-6 [scrollbar-width:none]">{side}</div>
        </div>
      </div>
    );
  }
  return (
    <Page title={tr("实时", "Live")} sub={<span className="inline-flex items-center gap-2">{badge}{source}</span>} actions={controls}>
      <Panes cols="minmax(0, 1.5fr) minmax(320px, 1fr)">
        <Pane className="pane-fill" title={tr("交易流", "Trade feed")} bodyClass="p-3">{feed}</Pane>
        <Pane bare bodyClass="">{side}</Pane>
      </Panes>
    </Page>
  );
}
