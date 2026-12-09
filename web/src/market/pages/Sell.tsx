// The seller's side, in two places: what is on sale, each listing with its orders under it (and an inspector
// for the selected one), and publishing something new on a page of its own. Everything shown is read from the
// contract. #/sell/orders is the same page with every order unfolded: the address the old order inbox had.
import { useEffect, useState, type ReactNode } from "react";
import { clearPendingPayout, fetchAlipayHealth, loadPendingPayout, requestAlipayPayout, savePendingPayout, setSellerAlipayId, useSellerAlipayId, type AlipayMode, type PendingPayoutRecord } from "../../shell/lib/alipay";
import { ASSET_TYPES, CNY_ASSET, PRICING_MODELS, dateTime, fetchHealth, formatAmount, getExchange, parseAmount, read, timeAgo, unitOf } from "../../shell/lib/ledger";
import { GATEWAY_URL } from "../../shell/lib/config";
import { payoutAuthMessage } from "@trust/receipt.mjs";
import { AlipayCheckoutModal } from "../components/AlipayCheckoutModal";
import { useAction, usePoll } from "../../shell/lib/hooks";
import { count, getLang, tr } from "../../shell/lib/i18n";
import { ensureAllowance, loadSeller, setTypedAgentId, useSellerAgent, type MyListing, type MyOrder, type Reputation } from "../lib/sell";
import { roleLabel, signText, useIdentity, writeExchange } from "../../shell/lib/identity";
import { Empty, Page, Pane, Panes } from "../../shell/components/shell";
import { Amount, AssetChip, Button, Hash, Notice, Seal, StatusSeal, inputCls } from "../../shell/components/ui";
import { SellForm } from "../components/SellForm";

const nameOf = (l?: MyListing) => (l ? (getLang() === "en" ? l.nameEn : l.name) : "");

/**
 * The shop's reception agent: the one that answers buyers' agents before they buy (exchange/gateway/reception.mjs).
 * The platform hosts it; the seller only writes what it should know, and signs that with the listing's wallet.
 */
function Reception({ id }: { id: string }) {
  const { wallet } = useIdentity();
  const [notes, setNotes] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [state, setState] = useState<{ busy?: boolean; tone?: "ok" | "error"; text?: string }>({});
  useEffect(() => {
    let live = true;
    fetch(`${GATEWAY_URL}/listings/${encodeURIComponent(id)}/reception`).then(r => (r.ok ? r.json() : null)).then(b => { if (live && b) { setNotes(b.notes ?? ""); setSaved(b.notes ?? ""); } }).catch(() => {});
    return () => { live = false; };
  }, [id]);
  if (notes === null) return null;
  const save = async () => {
    setState({ busy: true });
    try {
      const health = await fetchHealth();
      const ledgerId = (health.ledgerId ?? health.exchange).toLowerCase();
      const text = notes.replace(/\s+/g, " ").trim().slice(0, 1200);
      const message = ["AgentLand: notes for my shop's reception agent.", "This moves no money and gives no permission to spend.", "", `Listing: ${id}`, `Notes: ${text}`, `Ledger: ${ledgerId}`].join("\n");
      const signature = await signText(wallet!, message);
      const res = await fetch(`${GATEWAY_URL}/listings/${encodeURIComponent(id)}/reception`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ notes: text, signature }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error === "not_the_seller" ? tr("要用上架这件商品的账户签名", "Sign with the account that published this listing") : tr(`没保存上（${res.status}）`, `Not saved (${res.status})`));
      setNotes(body.notes ?? text); setSaved(body.notes ?? text);
      setState({ tone: "ok", text: tr("已保存，接待从下一个问题起就知道了", "Saved: the reception knows it from the next question on") });
    } catch (e: any) { setState({ tone: "error", text: e.message }); }
  };
  return (
    <div className="mt-4 rounded-lg border border-line px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12.5px] font-semibold text-ink-2">{tr("店的接待 Agent", "The shop's reception agent")}</span>
        <span className="stamp text-ok">{tr("平台托管 · 在岗", "Hosted · on duty")}</span>
      </div>
      <p className="mt-1 text-[11.5px] leading-snug text-mute">{tr("买家的 Agent 下单前会先问它：能不能做、要发什么、多久交付。它只知道商品页上的信息和你在这里写的说明，看不到技能包。", "Buyers' agents ask it before they order: can you do this, what to send, how long. It knows only what the listing shows and what you write here; it never sees your pack.")}</p>
      <label htmlFor={`reception-${id}`} className="mt-2.5 mb-1 block text-[12px] text-ink-2">{tr("写给接待的说明", "Notes for the reception")}</label>
      <textarea id={`reception-${id}`} rows={3} maxLength={1200} className={`${inputCls} resize-y text-[12.5px]`} value={notes} onChange={e => setNotes(e.target.value)} placeholder={tr("比如：只接中英文简历；一般 3 分钟交付；不做排版设计", "e.g. Chinese and English resumes only; usually done in 3 minutes; no layout design")} />
      <div className="mt-1.5 flex items-center justify-between gap-2">
        <span className={`text-[11.5px] ${state.tone === "error" ? "text-seal-deep" : "text-mute"}`}>{state.text ?? tr("签名保存，不花钱", "Saved with a signature, no cost")}</span>
        <Button tone="ghost" className="shrink-0" busy={!!state.busy} disabled={!wallet || notes === saved} onClick={save}>{tr("签名保存", "Sign and save")}</Button>
      </div>
    </div>
  );
}

/** "Selling as …", for the toolbar. */
function SellingAs() {
  const identity = useIdentity();
  const { agentId } = useSellerAgent();
  const who = identity.mode === "local" ? roleLabel(identity.role) : identity.address ? tr("已连接账户", "Connected account") : tr("未连接账户", "No account connected");
  return <>{tr(`当前身份：${who}`, `Selling as ${who}`)}{agentId !== null && ` · Agent #${agentId}`}</>;
}

/** What stands between this identity and selling, or on external mode the one thing we have to ask. */
function useSellerNotice(): ReactNode {
  const identity = useIdentity();
  const { agentId, typedId } = useSellerAgent();
  const [err, setErr] = useState<string | null>(null);
  if (identity.mode === "local") {
    return agentId === null && <Notice tone="error">{tr("「Agent 托管账户」只负责支出，没有卖家身份，不能上架。请点左下角的身份切换为「主人」或「卖家」。", "The agent escrow account only handles spending and cannot sell. Use the role switcher at the bottom left to switch to “Owner” or “Seller”.")}</Notice>;
  }
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-card px-3.5 py-2.5 text-[13px]">
      {!identity.address && <Button tone="ink" onClick={() => { setErr(null); identity.connect().catch(e => setErr(e.message)); }}>{tr("连接账户", "Connect account")}</Button>}
      <label htmlFor="seller-agent-id" className="text-ink-2">{tr("你名下的 Agent 编号", "Your agent ID")}</label>
      <input id="seller-agent-id" className={`${inputCls} num !w-28 py-1.5`} value={typedId} onChange={e => setTypedAgentId(e.target.value)} placeholder="53" />
      <span className="text-mute">{tr("上架时平台会核对它确实属于你", "The platform checks that it belongs to you when publishing")}</span>
      {err && <span className="text-seal-deep">{err}</span>}
    </div>
  );
}

function Stat({ label, value, sub, accent, children }: { label: string; value: string; sub?: string; accent?: boolean; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 bg-card px-4 py-3">
      <div className="min-w-0">
        <div className="text-[12px] text-mute">{label}</div>
        <div className={`num mt-1 truncate text-[19px] font-semibold leading-none ${accent ? "text-seal-deep" : ""}`}>{value}</div>
        {sub && <div className="mt-1.5 text-[11.5px] leading-snug text-mute">{sub}</div>}
      </div>
      {children}
    </div>
  );
}

const listingStatus = (l: MyListing) => (!l.active ? <Seal tone="mute">{tr("已下架", "Paused")}</Seal>
  : !l.catalog ? <Seal tone="wait" title={tr("台账已有登记，但网关尚未接入，买家暂时调不到", "Recorded in the ledger, but not yet registered on the gateway for buyers")}>{tr("未接入网关", "Not on the gateway")}</Seal>
  : <Seal tone="ok">{tr("在售", "On sale")}</Seal>);

const plain = (v: bigint, asset: string) => formatAmount(v, asset, false).replace(/,/g, "");
/** A computer of the seller's own, sold by the minute: the one kind of listing "My computer" is about. */
const ownComputer = (l: MyListing) => l.catalog?.custom?.kind === "node" && ASSET_TYPES[Number(l.assetType)] === "Compute";
/** Still the seller's to act on: not yet accepted, or accepted and not delivered. */
const open = (o: MyOrder) => o.statusName === "Funded" || o.statusName === "Accepted";

/** One listing's orders, under its row: the newest three and every one still open, or all of them. */
function ListingOrders({ orders, all, action }: { orders: MyOrder[]; all: boolean; action: ReturnType<typeof useAction> }) {
  const { wallet } = useIdentity();
  const { busy, act } = action;
  const [more, setMore] = useState(false);
  const shown = all || more ? orders : orders.filter((o, i) => i < 3 || open(o));
  return (
    <div className="border-b border-dashed border-line bg-paper/70 py-1 pl-7 pr-4">
      {shown.map(o => {
        const key = String(o.id);
        return (
          <div key={key} className="grid grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 py-1.5 text-[13px] @3xl:grid-cols-[44px_minmax(0,1fr)_auto_auto_auto]">
            <a className="num text-mute underline decoration-dotted underline-offset-2 hover:text-seal" href={`#/order/${key}`}>#{key}</a>
            <a className="min-w-0 truncate hover:text-seal" href={`#/order/${key}`}>{tr(`买方 Agent #${o.buyerAgentId}`, `Buyer agent #${o.buyerAgentId}`)}<span className="text-mute"> · {timeAgo(o.createdTs)}</span></a>
            <span className="num text-right" title={tr("按实际用量收费，没用完的退给买家", "Charged for what was used; the rest goes back to the buyer")}>
              {formatAmount(o.unitsUsed > 0 ? (o.amount * BigInt(o.unitsUsed)) / BigInt(o.units) : o.amount, o.settleAsset)}
              {o.units > 1 && <span className="text-mute"> · {o.unitsUsed > 0 ? `${o.unitsUsed}/${o.units}` : `×${o.units}`}</span>}
            </span>
            <span className="col-span-2 col-start-2 flex flex-wrap items-center justify-end gap-2 @3xl:contents">
              <span className="@3xl:w-[120px] @3xl:text-right"><StatusSeal status={o.statusName} /></span>
              {open(o) && (
                <span className="flex gap-2" title={tr("买家调用时网关会自动接单，这里可以手动处理", "The gateway accepts when a buyer calls. You can also decide by hand here.")}>
                  {o.statusName === "Funded" && <Button tone="ink" busy={busy === `acc${key}`} disabled={busy !== null || !wallet} onClick={() => act(`acc${key}`, tr("接单", "Accept"), () => writeExchange(wallet!, "acceptOrder", [o.id]))}>{tr("接单", "Accept")}</Button>}
                  <Button tone="danger" busy={busy === `rej${key}`} disabled={busy !== null || !wallet} onClick={() => act(`rej${key}`, tr("拒单并退款", "Reject and refund"), () => writeExchange(wallet!, "rejectOrder", [o.id]))}>{tr("拒单退款", "Reject and refund")}</Button>
                </span>
              )}
            </span>
          </div>
        );
      })}
      {!all && orders.length > shown.length && <button type="button" className="py-1.5 text-[12.5px] font-semibold text-seal underline underline-offset-2" onClick={() => setMore(true)}>{tr(`看全部 ${orders.length} 笔`, `See all ${orders.length}`)}</button>}
    </div>
  );
}

/** Everything about one listing that its seller can look at or change. */
function Inspector({ l, action, alipayMode }: { l: MyListing; action: ReturnType<typeof useAction>; alipayMode?: AlipayMode }) {
  const { wallet } = useIdentity();
  const { busy, act } = action;
  const alipayStakeAllowed = alipayMode === "mock";
  const [deposit, setDeposit] = useState("5.00");
  const [withdraw, setWithdraw] = useState(() => plain(l.stake, l.settleAsset));
  const [price, setPrice] = useState(() => plain(l.price, l.settleAsset));
  const [stakeModalOpen, setStakeModalOpen] = useState(false);
  const [paidStakeTrade, setPaidStakeTrade] = useState<{ trade: string; amount: string } | null>(null);
  const off = busy !== null || !wallet;
  const row = (k: string, v: ReactNode) => <div className="flex justify-between gap-4 py-1.5 text-[13px]"><span className="shrink-0 text-mute">{k}</span><span className="text-right">{v}</span></div>;
  const edit = (id: string, label: string, value: string, set: (v: string) => void, button: ReactNode, hint?: string) => (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-[12.5px] font-semibold text-ink-2">{label}</label>
      <div className="flex gap-2"><input id={id} className={`${inputCls} num`} inputMode="decimal" value={value} onChange={e => set(e.target.value)} />{button}</div>
      {hint && <p className="mt-1 text-[11.5px] text-mute">{hint}</p>}
    </div>
  );
  return (
    <Pane
      title={nameOf(l)}
      aside={<a href="#/sell" aria-label={tr("关闭详情", "Close details")} title={tr("关闭详情", "Close details")} className="grid size-7 shrink-0 place-items-center rounded-md text-[17px] leading-none text-mute hover:bg-rule hover:text-ink">×</a>}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2">
          {l.catalog ? <a href={`#/listing/${encodeURIComponent(l.catalog.id)}`} className="text-[13px] font-semibold text-seal underline underline-offset-2">{tr("看买家看到的页面", "View as a buyer")}</a> : <span />}
          <Button tone={l.active ? "danger" : "ink"} busy={busy === "active"} disabled={off} onClick={() => act("active", l.active ? tr("下架", "Pause") : tr("重新上架", "Resume"), () => writeExchange(wallet!, "updateListing", [l.listingId, l.price, 0, !l.active]))}>{l.active ? tr("下架", "Pause") : tr("重新上架", "Resume")}</Button>
        </div>
      }>
      <div className="flex items-center justify-between"><AssetChip type={ASSET_TYPES[Number(l.assetType)]} />{listingStatus(l)}</div>
      <div className="mt-2 border-y border-dashed border-line py-1.5">
        {row(tr("登记编号", "Listing ID"), <span className="num">#{String(l.listingId)}</span>)}
        {row(tr("进行中订单", "Open orders"), <span className="num">{l.openOrders}</span>)}
        {row(tr("上架时间", "Listed"), <span className="num">{dateTime(Number(l.createdAt) * 1000)}</span>)}
        {row(tr("能力指纹", "Verifiable fingerprint"), <Hash value={l.fingerprint} head={8} tail={6} />)}
      </div>
      {ownComputer(l) && <a href="#/sell/node" className="mt-3 block rounded-lg border border-line px-3.5 py-2.5 text-[13px] hover:border-ink">
        <span className="font-semibold">{tr("我的电脑 →", "My computer →")}</span>
        <span className="mt-0.5 block text-[12px] leading-snug text-mute">{tr("用你自己的编程套餐，给这台电脑派任务", "Send this computer a job on your own coding plan")}</span>
      </a>}
      {l.catalog && <Reception id={l.catalog.id} />}
      <div className="mt-4 space-y-4">
        {edit("edit-price", tr(`价格（RMB ¥ / ${unitOf({ unit: l.catalog?.unit, pricingModel: PRICING_MODELS[Number(l.pricingModel)] })}）`, `Price (RMB ¥ / ${unitOf({ unit: l.catalog?.unit, pricingModel: PRICING_MODELS[Number(l.pricingModel)] })})`), price, setPrice,
          <Button tone="ghost" className="shrink-0" busy={busy === "price"} disabled={off} onClick={() => act("price", tr("改价", "Change price"), async () => writeExchange(wallet!, "updateListing", [l.listingId, parseAmount(price, l.settleAsset), 0, l.active]))}>{tr("改价", "Save")}</Button>)}
        {edit("edit-deposit", tr("补充担保押金（RMB ¥）", "Add guarantee stake (RMB ¥)"), deposit, setDeposit,
          <div className="flex shrink-0 gap-1.5">
            {alipayStakeAllowed && (
              <button
                type="button"
                disabled={busy !== null || !(Number(deposit) > 0) || !!paidStakeTrade}
                onClick={() => setStakeModalOpen(true)}
                className="rounded-md bg-[var(--color-alipay)] px-2.5 py-2 text-[12.5px] font-bold text-white hover:opacity-95 disabled:opacity-45"
              >
                {paidStakeTrade ? tr("已付款待同步", "Paid · sync") : tr("支付宝缴押", "Alipay")}
              </button>
            )}
            <Button
              tone="ghost"
              className="shrink-0"
              busy={busy === "deposit"}
              disabled={off || !(Number(paidStakeTrade?.amount ?? deposit) > 0)}
              onClick={() => act("deposit", tr("加押金", "Add stake"), async () => {
                const v = parseAmount(paidStakeTrade?.amount ?? deposit, l.settleAsset);
                await ensureAllowance(wallet!, l.settleAsset, v);
                const res = await writeExchange(wallet!, "depositStake", [l.listingId, v]);
                setPaidStakeTrade(null);
                return res;
              })}
            >
              {paidStakeTrade ? tr("重试同步台账", "Retry sync") : alipayStakeAllowed ? tr("台账直扣", "Ledger add") : tr("台账加押", "Ledger stake")}
            </Button>
          </div>,
          alipayStakeAllowed
            ? tr("「支付宝缴押」走收银台并同步台账；「台账直扣」直接从本地余额加押（二选一，避免重复扣款）", "Use Alipay for checkout + ledger sync, or Ledger add for local balance only (no double charge)")
            : tr("当前非模拟模式下，请直接使用右侧「台账加押」从托管台账余额锁定担保押金", "In non-mock mode, use Ledger stake on the right to lock guarantee collateral from your escrow ledger balance"))}
        {paidStakeTrade && (
          <Notice tone="error">
            {tr(
              `支付宝已收款 ¥${paidStakeTrade.amount}（流水 ${paidStakeTrade.trade}），但托管台账同步未完成；请点击上方「重试同步台账」，不要重复支付人民币。`,
              `Alipay payment ¥${paidStakeTrade.amount} (${paidStakeTrade.trade}) succeeded, but ledger sync failed; click "Retry sync" above instead of paying again.`,
            )}
          </Notice>
        )}
        {edit("edit-withdraw", tr("撤回押金（RMB ¥）", "Withdraw stake (RMB ¥)"), withdraw, setWithdraw,
          <Button tone="ghost" className="shrink-0" busy={busy === "unstake"} disabled={off || l.openOrders > 0 || l.stake === 0n} onClick={() => act("unstake", tr("撤押金", "Withdraw stake"), async () => writeExchange(wallet!, "withdrawStake", [l.listingId, parseAmount(withdraw, l.settleAsset)]))}>{tr("取回", "Withdraw")}</Button>,
          l.openOrders > 0 ? tr(`有 ${l.openOrders} 单未完成，押金锁定中`, `The stake is locked while ${l.openOrders === 1 ? "an order is" : `${l.openOrders} orders are`} open`)
            : tr(`现在押了 ${formatAmount(l.stake, l.settleAsset)}，没有未完成订单时才能取回`, `${formatAmount(l.stake, l.settleAsset)} staked now. You can withdraw only while no order is open.`))}
      </div>
      <AlipayCheckoutModal
        open={alipayStakeAllowed && stakeModalOpen}
        onClose={() => setStakeModalOpen(false)}
        title={tr(`补充担保押金 · ${nameOf(l)}`, `Add Guarantee Stake · ${nameOf(l)}`)}
        subtitle={tr(`上架编号 #${String(l.listingId)}`, `Listing #${String(l.listingId)}`)}
        request={alipayStakeAllowed && stakeModalOpen ? {
          kind: "stake",
          amountFen: Math.max(1, Math.round((Number(deposit) || 0) * 100)),
          subject: tr(`补充担保押金 · ${nameOf(l)}`, `Add stake · ${nameOf(l)}`),
          meta: { listingId: String(l.listingId) },
          channel: "auto",
        } : null}
        onPaid={async s => {
          const trade = s.tradeNo || s.outTradeNo;
          const paidAmount = s.paidFen ? (s.paidFen / 100).toFixed(2) : deposit;
          setPaidStakeTrade({ trade, amount: paidAmount });
          setStakeModalOpen(false);
          if (!wallet) {
            throw new Error(tr(
              `支付宝已收款（${trade}），但账户未连接，无法同步至托管台账`,
              `Alipay payment received (${trade}), but account is disconnected; cannot sync to escrow ledger`,
            ));
          }
          await act("deposit", tr("加押金", "Add stake"), async () => {
            const v = parseAmount(paidAmount, l.settleAsset);
            await ensureAllowance(wallet, l.settleAsset, v);
            const res = await writeExchange(wallet, "depositStake", [l.listingId, v]);
            setPaidStakeTrade(null);
            return res;
          });
        }}
      />
    </Pane>
  );
}

export function SellPage({ tab, selected }: { tab: "listings" | "orders"; selected?: string }) {
  const { address, wallet } = useIdentity();
  const { agentId } = useSellerAgent();
  const blocked = useSellerNotice();
  const sellerAlipayId = useSellerAlipayId();

  const seller = usePoll(async () => (address ? loadSeller(address) : null), [address], 5000);
  const rep = usePoll(async () => (agentId !== null ? read<Reputation>("reputationOf", [agentId]) : null), [String(agentId)], 6000);
  const alipayHealth = usePoll(() => fetchAlipayHealth().catch(() => null), [], 60_000);
  const liveTransfer = Boolean(alipayHealth.data?.alipay?.enterpriseTransfer);
  const [pendingPayout, setPendingPayout] = useState<PendingPayoutRecord | null>(null);
  useEffect(() => {
    setPendingPayout(address ? loadPendingPayout(address) : null);
  }, [address]);

  const executeAlipayPayout = async (txHash: string, payeeAccount: string) => {
    if (!wallet || !address) throw new Error(tr("账户未连接", "Account disconnected"));
    savePendingPayout(address, { txHash, payeeAccount });
    setPendingPayout({ txHash, payeeAccount, savedAt: Date.now() });
    const ledgerId = await getExchange();
    const signature = await signText(wallet, payoutAuthMessage(ledgerId, txHash, payeeAccount));
    const res = await requestAlipayPayout({ txHash, payeeAccount, signature });
    if (res.pending) {
      const nextRec: PendingPayoutRecord = { txHash, payeeAccount, status: res.status || "DEALING", pending: true, savedAt: Date.now() };
      savePendingPayout(address, nextRec);
      setPendingPayout(nextRec);
    } else {
      clearPendingPayout(address);
      setPendingPayout(null);
    }
    return res;
  };
  const action = useAction(() => { seller.refresh(); rep.refresh(); });
  const { busy, msg, act, clear } = action;
  const d = seller.data;
  const settleAsset = d?.settleAsset ?? CNY_ASSET;
  const sold = Number(rep.data?.totalSold ?? 0n), lost = Number(rep.data?.challengesLost ?? 0n), settled = Number(rep.data?.settled ?? 0n);
  const waiting = (d?.orders ?? []).filter(o => o.statusName === "Funded").length;
  const current = selected ? d?.listings.find(l => String(l.listingId) === selected) : undefined;
  const ordersOf = new Map<string, MyOrder[]>();
  for (const o of d?.orders ?? []) { const k = String(o.listingId); ordersOf.set(k, [...(ordersOf.get(k) ?? []), o]); }
  const loading = <Empty>{seller.error ? tr(`读取失败：${seller.error}`, `Failed to read: ${seller.error}`) : tr("读取中…", "Loading…")}</Empty>;

  return (
    <Page
      title={tr("卖家", "Sell")} sub={<SellingAs />}
      notice={blocked || msg ? <div className="space-y-2">{blocked}{msg && <Notice tone={msg.tone} onClose={clear}>{msg.text}</Notice>}</div> : undefined}
      actions={<a href="#/sell/new" className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-seal px-3.5 py-2 text-[13.5px] font-semibold text-card hover:bg-seal-deep"><span aria-hidden className="text-[16px] leading-none">+</span>{tr("上架新能力", "New listing")}</a>}>
      <div className="@container flex h-full min-h-0 flex-col">
        <div className="mx-3.5 mt-3.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--color-alipay)]/35 bg-[var(--color-alipay)]/5 px-3.5 py-2 text-[12.5px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-[var(--color-alipay)]">{tr("支付宝收款账号：", "Alipay payout ID: ")}</span>
            <input
              className={`${inputCls} num !w-64 !py-1 !text-[12.5px]`}
              value={sellerAlipayId}
              onChange={e => setSellerAlipayId(e.target.value)}
              aria-label={tr("支付宝收款账号", "Alipay payout ID")}
              placeholder={tr("例如 creator-demo@alipay.sandbox", "e.g. creator-demo@alipay.sandbox")}
            />
          </div>
          <span className="text-[11.5px] text-mute">{liveTransfer
            ? tr("已开启支付宝企业商家转账：点击提现将按此收款账号自动划转至支付宝", "Alipay enterprise auto-transfer enabled: withdrawals route directly to this payee account")
            : tr("托管结算台账（支持模拟提现，企业版接入直付通自动打款）· 90%（或 95%）成交款按此账号记账结算", "Escrow settlement ledger (ledger withdrawal; enterprise auto-payout ready) · 90% (or 95%) earnings settle to this account")}</span>
        </div>
        {liveTransfer && pendingPayout && (
          <div className="mx-3.5 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warn/50 bg-warn/10 px-3.5 py-2 text-[12.5px]">
            <span className="min-w-0 text-ink">
              {pendingPayout.pending
                ? tr(`有一笔支付宝商家转账正在处理中（${pendingPayout.status || "DEALING"} · ${pendingPayout.payeeAccount}）`, `Alipay payout processing (${pendingPayout.status || "DEALING"} to ${pendingPayout.payeeAccount})`)
                : tr(`有一笔已确认台账提现尚未完成支付宝打款（${pendingPayout.payeeAccount}）`, `A confirmed ledger withdrawal has a pending Alipay transfer (${pendingPayout.payeeAccount})`)}
            </span>
            <div className="flex shrink-0 gap-2">
              <Button
                tone="ink"
                className="!px-3 !py-1 !text-[12px]"
                disabled={!wallet || busy !== null}
                busy={busy === "retry-payout"}
                onClick={() => act("retry-payout", tr("重试打款", "Retry payout"), () => executeAlipayPayout(pendingPayout.txHash, pendingPayout.payeeAccount))}
              >
                {tr("重试支付宝打款", "Retry Alipay payout")}
              </Button>
              <Button
                tone="ghost"
                className="!px-2.5 !py-1 !text-[12px]"
                disabled={busy !== null}
                onClick={() => { if (address) clearPendingPayout(address); setPendingPayout(null); }}
              >
                {tr("忽略", "Dismiss")}
              </Button>
            </div>
          </div>
        )}
        <div className="mx-3.5 mt-3.5 grid shrink-0 grid-cols-2 gap-px overflow-hidden rounded-xl border border-line bg-line @[760px]:grid-cols-4">
          <Stat
            label={liveTransfer ? tr("待提现（实时支付宝划转）", "Available to withdraw (Alipay transfer)") : tr("待提现（托管结算台账）", "Available to withdraw (ledger)")}
            value={formatAmount(d?.pending ?? 0n, settleAsset)}
            sub={liveTransfer ? tr("提现后将触发 alipay.fund.trans.uni.transfer 自动到账", "Triggers live alipay.fund.trans.uni.transfer payout to your Alipay account") : tr("托管结算台账（支持模拟提现，企业版接入直付通自动打款）", "Escrow settlement ledger (ledger withdrawal; enterprise auto-payout ready)")}
          >
            <Button
              tone="ink"
              className="shrink-0 !px-3 !py-1.5 !text-[12.5px]"
              disabled={!wallet || !d?.pending || busy !== null}
              busy={busy === "withdraw"}
              onClick={() => act("withdraw", tr("提现", "Withdraw"), async () => {
                if (!liveTransfer) {
                  return writeExchange(wallet!, "withdraw", [settleAsset]);
                }
                const payee = sellerAlipayId.trim();
                if (!payee) {
                  throw new Error(tr("请先在上方填写您的支付宝收款账号（邮箱、手机号或 2088 ID）", "Enter your Alipay payout account above before withdrawing"));
                }
                const txRes = await writeExchange(wallet!, "withdraw", [settleAsset]);
                try {
                  await executeAlipayPayout(txRes.hash, payee);
                } catch (err: any) {
                  throw new Error(tr(
                    `台账提现已确认（${txRes.hash}），但支付宝商家转账失败（可点击上方重试按钮恢复）：${err?.message || String(err)}`,
                    `Ledger withdrawal confirmed (${txRes.hash}), but Alipay transfer failed (use Retry above): ${err?.message || String(err)}`,
                  ));
                }
                return txRes;
              })}
            >
              {liveTransfer ? tr("提现至支付宝", "Withdraw to Alipay") : tr("提现（台账）", "Withdraw (ledger)")}
            </Button>
          </Stat>
          <Stat label={tr("累计收入（90%）", "Earned so far (90%)")} value={formatAmount(d?.earned ?? 0n, settleAsset)} sub={tr(`托管账户余额 ${formatAmount(d?.balance ?? 0n, settleAsset)}`, `Ledger balance ${formatAmount(d?.balance ?? 0n, settleAsset)}`)} />
          <Stat label={tr("成交次数", "Sales")} value={String(sold)} sub={tr(`已结算 ${settled} 单，等你处理 ${waiting} 单`, `${settled} settled, ${waiting} waiting for you`)} />
          <Stat label={tr("信誉", "Reputation")} value={sold + lost > 0 ? `${(rep.data?.qualityScoreBps ?? 0) / 100}%` : "—"} accent={lost > 0} sub={tr(`被挑战成立 ${lost} 次，每次抵 4 次成交`, `${count(lost, "challenge")} lost, each cancels 4 sales`)} />
        </div>

        <div className="min-h-0 flex-1">
          <Panes cols={current ? "minmax(0, 1fr) 360px" : "minmax(0, 1fr)"} className={current ? "has-selection" : "no-selection"}>
            <Pane className="pane-fill master" bodyClass="@container"
              title={tr("我的上架", "My listings")} aside={<span className="truncate text-[12px] text-mute">{tr("订单列在各自的商品下面", "Each listing's orders are under it")}</span>}>
              {!d ? loading : d.listings.length === 0 ? (
                <Empty>
                  <p>{tr("这个身份还没有上架任何东西。", "This identity has nothing on sale yet.")}</p>
                  {agentId !== null && <a href="#/sell/new" className="mt-2 inline-block font-semibold text-seal underline underline-offset-2">{tr("上架第一个", "Publish the first one")}</a>}
                </Empty>
              ) : d.listings.map(l => {
                const key = String(l.listingId), on = current === l, orders = ordersOf.get(key) ?? [];
                return (
                  <div key={key}>
                    <a href={on ? "#/sell" : `#/sell/listings/${key}`} aria-current={on ? "true" : undefined}
                      className={`ledger-row grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-5 gap-y-1 px-4 py-3 @3xl:grid-cols-[minmax(0,1fr)_150px_110px_90px_120px] ${on ? "bg-rule/80" : ""}`}>
                      <span className="min-w-0">
                        <span className="block truncate text-[14px] font-semibold">{nameOf(l)}</span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[12px] text-mute"><AssetChip type={ASSET_TYPES[Number(l.assetType)]} /><span className="num">#{key}</span><span>{timeAgo(Number(l.createdAt))}</span></span>
                      </span>
                      <span className="text-right text-[13px] @3xl:text-left"><span className="block text-[11.5px] text-mute">{tr("价格", "Price")}</span><Amount value={l.price} asset={l.settleAsset} /> <span className="text-mute">/ {unitOf({ unit: l.catalog?.unit, pricingModel: PRICING_MODELS[Number(l.pricingModel)] })}</span></span>
                      <span className="hidden text-[13px] @3xl:block"><span className="block text-[11.5px] text-mute">{tr("押金", "Stake")}</span><Amount value={l.stake} asset={l.settleAsset} /></span>
                      <span className="hidden text-[13px] @3xl:block"><span className="block text-[11.5px] text-mute">{tr("订单", "Orders")}</span><span className="num">{orders.length}</span>{l.openOrders > 0 && <span className="text-mute">{tr(` · ${l.openOrders} 笔进行中`, ` · ${l.openOrders} open`)}</span>}</span>
                      <span className="hidden justify-self-end @3xl:block">{listingStatus(l)}</span>
                    </a>
                    {orders.length > 0 && <ListingOrders orders={orders} all={tab === "orders"} action={action} />}
                  </div>
                );
              })}
            </Pane>
            {current && <Inspector key={String(current.listingId)} l={current} action={action} alipayMode={alipayHealth.data?.alipay?.mode} />}
          </Panes>
        </div>
      </div>
    </Page>
  );
}

/** Publishing gets the whole window. App.tsx keeps this page mounted, so a half-filled form survives a look around. */
export function NewListingPage() {
  const { address, wallet } = useIdentity();
  const { agentId } = useSellerAgent();
  const blocked = useSellerNotice();
  const seller = usePoll(async () => (address ? loadSeller(address) : null), [address], 8000);
  return (
    <Page title={tr("上架新能力", "New listing")} back="/sell" sub={<SellingAs />} notice={blocked || undefined}>
      <SellForm wallet={wallet} agentId={agentId} settleAsset={seller.data?.settleAsset} balance={seller.data?.balance ?? 0n} onPublished={() => seller.refresh()} />
    </Page>
  );
}
