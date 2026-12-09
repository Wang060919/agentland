// One order: the receipt on the left, what happened on the right. The decision the buyer has to make
// (confirm or challenge) sits in the toolbar, so it is on screen however long the receipt is.
import { useEffect, useState, type ReactNode } from "react";
import { taskAuthMessage } from "@trust/receipt.mjs";
import { DEV_KEYS } from "@devkeys";
import { fetchAlipayOrder, getOrderToken, requestAlipayChallenge, requestAlipayRefund, useAlipayMode } from "../../shell/lib/alipay";
import { ORDER_STATUS, formatAmount, formatCnyFen, getEvents, getExchange, isZeroAccount, isZeroHash, lname, read, sameAccount, sha256Hex, statusLabel, unitOf, type Hex, type Order, type OrderStatus } from "../../shell/lib/ledger";
import { loadCatalog } from "../../shell/lib/data";
import { useAction, usePoll } from "../../shell/lib/hooks";
import { tr } from "../../shell/lib/i18n";
import { personalSigner, signText, useIdentity, writeExchange } from "../../shell/lib/identity";
import { useAccount } from "../../shell/lib/account";
import { Empty, Page, Pane, Panes } from "../../shell/components/shell";
import { Button, Hash, Notice, Seal } from "../../shell/components/ui";
import { AUDITOR_AGENT_ID } from "../../shell/lib/auditor";

const eventLabel = (name: string) => ({
  OrderCreated: tr("下单付款，钱进托管", "Ordered and paid into escrow"),
  OrderAccepted: tr("卖家接单", "Seller accepted"),
  OrderRejected: tr("卖家拒单", "Seller rejected"),
  OrderDelivered: tr("卖家交付，签名回执已存证", "Seller delivered; signed receipt recorded"),
  OrderSettled: tr("结算分账", "Settled and split"),
  OrderRefunded: tr("退款给买方", "Refunded to the buyer"),
  OrderChallenged: tr("买方发起挑战", "Buyer filed a challenge"),
  ChallengeResolved: tr("平台裁决", "Platform ruling"),
}[name] ?? name);

function Line({ k, v, strong }: { k: string; v: ReactNode; strong?: boolean }) {
  return (
    <div className={`flex justify-between gap-4 py-1 text-[13.5px] ${strong ? "font-bold" : ""}`}>
      <span className={strong ? "" : "text-ink-2"}>{k}</span>
      <span className="num shrink-0 text-right">{v}</span>
    </div>
  );
}
function Proof({ k, children }: { k: string; children: ReactNode }) {
  return <div className="flex justify-between gap-3"><span className="text-mute">{k}</span><span className="shrink-0">{children}</span></div>;
}

/** Seconds left until `at` (unix seconds), ticking once a second. */
function useCountdown(at: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  return Math.max(0, Math.round(at - now / 1000));
}

/** Where the order's money sits, matching the ledger: escrow until settlement, then a pending withdrawal. */
function moneyNow(status: OrderStatus): [string, string] {
  switch (status) {
    case "Funded":
    case "Accepted":
      return ["钱在托管里。交付之前，付款方和卖家都拿不走。", "The money is in escrow. Neither the payer nor the seller can take it before delivery."];
    case "Delivered":
    case "Challenged":
      return ["钱继续锁在托管。审核期内可以确认收货，也可以挑战。", "The money stays locked. During the review window it can be confirmed or challenged."];
    case "Settled":
      return ["实收按 90/5/5（无协作者时 95/5）记入各方清分台账待提取；未用部分按结算规则退回托管台账或原路。", "The charge is recorded 90/5/5 (or 95/5 solo) in pending ledger balances; unused units return per settlement rules."];
    case "Rejected":
    case "Refunded":
      return ["全额退回付款方的待提取。走预算的那一笔，额度也会减回去。", "The full amount returns to the payer's pending withdrawal. A budget that was charged is reduced back."];
    case "Slashed":
      return ["货款退回，押金罚没赔给付款方，两笔都记在待提取。", "The payment is refunded and the slashed stake is paid to the payer, both as pending withdrawals."];
  }
}

export function OrderPage({ id }: { id: bigint }) {
  const identity = useIdentity();
  const account = useAccount();
  const alipayMode = useAlipayMode();
  const isMock = alipayMode === "mock";
  const data = usePoll(async () => {
    // asked first: reading a missing order fails cleanly on the ledger
    const [count, alipay] = await Promise.all([read<bigint>("orderCount").catch(() => 0n), fetchAlipayOrder(id)]);
    if (id === 0n || id > count) return alipay ? { order: null, events: [], listing: undefined, soloSeller: true, executor: null, alipay } : ("missing" as const);
    const [order, events, catalog] = await Promise.all([read<Order>("getOrder", [id]), getEvents(), loadCatalog()]);
    const mine = events.filter(e => e.args?.orderId !== undefined && BigInt(e.args.orderId) === id);
    const listing = catalog.byLedgerId.get(String(order.listingId));
    const [ledgerListing, executor] = await Promise.all([read<any>("getListing", [order.listingId]).catch(() => null), read<string>("executorOf", [order.listingId]).catch(() => null)]);
    const soloSeller = Boolean(ledgerListing) && (isZeroAccount(ledgerListing.collaborator) || sameAccount(ledgerListing.collaborator, ledgerListing.provider));
    return { order, events: mine, listing, soloSeller, executor: executor && !isZeroAccount(executor) ? executor : null, alipay };
  }, [String(id)], 4000);
  const { busy, msg, act, clear } = useAction(() => data.refresh());
  const found = data.data === "missing" ? null : data.data;
  const left = useCountdown(Number(found?.order?.reviewBy ?? 0));
  const fulfillLeft = useCountdown(Number(found?.order?.fulfillBy ?? 0));

  const title = `${tr("订单", "Order")} #${String(id)}`;
  if (!found) {
    return (
      <Page title={title} back="/market">
        <Panes cols="minmax(0, 1fr)"><Pane><Empty>
          {data.data === "missing" ? tr("台账里没有这个订单", "There is no such order in the ledger")
            : data.error ? tr("暂时读不到这个订单，正在重试…", "This order cannot be read right now. Trying again…")
            : tr("读取订单…", "Loading order…")}
          <a href="#/market" className="mt-2 block font-semibold text-seal underline underline-offset-2">{tr("回到市场", "Back to the market")}</a>
        </Empty></Pane></Panes>
      </Page>
    );
  }
  const { order, events, listing, soloSeller, executor, alipay } = found;
  const orderTaskToken = getOrderToken(String(id));

  if (!order && alipay) {
    const refundedFen = (alipay.refunds ?? []).reduce((s, r) => s + Number(r.refundFen ?? r.amountFen ?? 0), 0);
    const fraudSlash = (alipay.refunds ?? []).some(r => /slash|fraud/i.test(r.reason ?? ""));
    const canSyntheticRefund = Boolean(alipay.outTradeNo) && alipay.status !== "REFUNDED" && Boolean(identity.wallet || orderTaskToken);
    const syntheticChargedFen = alipay.chargedFen != null
      ? alipay.chargedFen
      : fraudSlash || alipay.status === "REFUNDED" ? 0 : alipay.amountFen;
    const syntheticRefundedFen = alipay.unusedFen != null ? alipay.unusedFen : refundedFen;
    return (
      <Page
        title={title}
        back="/market"
        notice={msg ? <Notice tone={msg.tone} onClose={clear}>{msg.text}</Notice> : undefined}
        actions={canSyntheticRefund ? (
          <Button
            tone="ghost"
            busy={busy === "alipay-refund"}
            disabled={busy !== null}
            onClick={() => act("alipay-refund", tr("申请支付宝退款", "Alipay Refund"), async () => {
              const ledgerId = await getExchange();
              const signature = identity.wallet
                ? await signText(identity.wallet, taskAuthMessage(ledgerId, String(id)))
                : undefined;
              return requestAlipayRefund({
                orderId: String(id),
                outTradeNo: alipay.outTradeNo ?? undefined,
                reason: "buyer_request",
                ...(signature && { signature }),
                ...(orderTaskToken && { taskToken: orderTaskToken }),
              });
            })}
          >
            {tr("申请原路退款", "Alipay Refund")}
          </Button>
        ) : undefined}
      >
        <Panes cols="minmax(0, 1fr)">
          <Pane bare bodyClass="px-2 py-4">
            <article className="receipt mx-auto max-w-2xl rounded-sm px-7 py-7">
              <header className="flex items-start justify-between gap-4 border-b-2 border-dashed border-line pb-4">
                <div>
                  <div className="pixel text-[13px] text-[var(--color-alipay)]">{tr("支付宝担保交易凭证", "ALIPAY ESCROW VOUCHER")}</div>
                  <div className="mt-1.5 text-[19px] font-bold">{title}</div>
                  {alipay.tradeNo && <div className="num mt-1 text-[12px] text-mute">{tr("支付宝交易流水号：", "Alipay Trade No.: ")}{alipay.tradeNo}</div>}
                  {alipay.outTradeNo && <div className="num text-[12px] text-mute">{tr("商户订单号：", "Merchant Order No.: ")}{alipay.outTradeNo}</div>}
                </div>
                <div className={`stamp-big shrink-0 ${fraudSlash ? "text-seal-deep" : "text-ok"}`}>
                  {fraudSlash ? tr("欺诈退款 · 2×赔付", "FRAUD REFUND · 2×") : tr(alipay.status || "已清算", alipay.status || "SETTLED")}
                </div>
              </header>
              <section className="border-b-2 border-dashed border-line py-4">
                <div className="grid grid-cols-3 gap-2 rounded-lg border border-line bg-paper p-3 text-center">
                  <div>
                    <div className="text-[11px] text-mute">{tr("预授权冻结", "Frozen Escrow")}</div>
                    <div className="num mt-0.5 text-[16px] font-bold">{formatCnyFen(alipay.amountFen)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-mute">{tr("实际用量实收", "Actual Charged")}</div>
                    <div className="num mt-0.5 text-[16px] font-bold text-ink">{formatCnyFen(syntheticChargedFen)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-mute">{tr("未用退回 / 待退", "Unused / Refunded")}</div>
                    <div className="num mt-0.5 text-[16px] font-bold text-ok">{formatCnyFen(syntheticRefundedFen)}</div>
                  </div>
                </div>
                {(alipay.refunds ?? []).length > 0 && (
                  <div className="mt-3 space-y-1 rounded-md border border-ok/40 bg-ok/5 px-3 py-2 text-[12px]">
                    {alipay.refunds!.map((rf, idx) => (
                      <div key={idx} className="flex items-center justify-between gap-2">
                        <span>{rf.fallbackCredit ? tr("沙箱部分退款（已入平台余额）", "Sandbox partial refund (platform credit ledger)") : alipay.hasAlipayTrade === false ? tr("托管台账退款", "Escrow ledger refund") : tr("支付宝原路退款", "Alipay source refund")} · {rf.reason || "refund"}</span>
                        <span className="num font-semibold text-ok">{formatCnyFen(rf.refundFen ?? rf.amountFen ?? 0)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {alipay.split && (() => {
                  const synthSolo = Boolean(alipay.soloSeller) || ((alipay.split.collaboratorFen ?? 0) === 0 && (alipay.split.providerFen ?? 0) > 0);
                  return (
                    <div className="mt-3 rounded-md bg-paper px-3 py-2">
                      <div className="mb-1 text-[11px] font-semibold text-mute">
                        {tr("托管清分台账（企业直付通自动分账可切换）", "Escrow settlement ledger (enterprise auto-split ready)")}
                      </div>
                      <Line
                        k={synthSolo ? tr("卖家 95%（含协作者份额）", "Seller 95% (incl. collaborator share)") : tr("卖家 90%", "Seller 90%")}
                        v={formatCnyFen(synthSolo ? (alipay.split.providerFen ?? 0) + (alipay.split.collaboratorFen ?? 0) : (alipay.split.providerFen ?? 0))}
                      />
                      {!synthSolo && <Line k={tr("协作者 5%", "Collaborator 5%")} v={formatCnyFen(alipay.split.collaboratorFen ?? 0)} />}
                      <Line k={tr("平台 5%", "Platform 5%")} v={formatCnyFen(alipay.split.platformFen ?? 0)} />
                    </div>
                  );
                })()}
              </section>
            </article>
          </Pane>
        </Panes>
      </Page>
    );
  }
  if (!order) return null;
  const status = ORDER_STATUS[Number(order.status)];
  const asset = order.settleAsset;
  const charged = order.unitsUsed ? (order.amount * BigInt(order.unitsUsed)) / BigInt(order.units) : 0n;
  const settled = events.find(e => e.name === "OrderSettled");
  const resolved = events.find(e => e.name === "ChallengeResolved");
  const reviewOpen = status === "Delivered" && left > 0;
  const delivering = status === "Funded" || status === "Accepted";
  const unit = unitOf(listing);
  const fraudSlashed = status === "Slashed" || Boolean(resolved?.args?.upheld);
  const bigStamp = fraudSlashed ? tr("欺诈退款 · 2×赔付", "FRAUD REFUND · 2×") : statusLabel(status).split("·")[0].trim();
  const name = listing ? lname(listing) : tr(`商品 #${order.listingId}`, `Listing #${order.listingId}`);
  const hasReceipt = !isZeroHash(order.receiptDigest);
  const alipayRefundTotalFen = (alipay?.refunds ?? []).reduce((s, r) => s + Number(r.refundFen ?? r.amountFen ?? 0), 0);
  const frozenText = alipay ? formatCnyFen(alipay.amountFen) : formatAmount(order.amount, asset);
  const chargedText = alipay && alipay.chargedFen != null
    ? formatCnyFen(alipay.chargedFen)
    : status === "Settled" ? formatAmount(charged, asset)
    : fraudSlashed || status === "Refunded" || status === "Rejected" ? formatAmount(0n, asset)
    : formatAmount(order.unitsUsed > 0 ? charged : 0n, asset);
  const unusedText = alipay && alipay.unusedFen != null
    ? formatCnyFen(alipay.unusedFen)
    : status === "Settled" && order.amount > charged ? formatAmount(order.amount - charged, asset)
    : fraudSlashed || status === "Refunded" || status === "Rejected" ? formatAmount(order.amount, asset)
    : alipayRefundTotalFen > 0 ? formatCnyFen(alipayRefundTotalFen) : formatAmount(0n, asset);

  // Only the buyer's side may confirm or challenge: the account that paid, the buyer agent's
  // owner, or a direct Alipay buyer holding this order's taskToken for refund authorization.
  const canSignBuyer = sameAccount(identity.address, order.payer) || account.mine(String(order.buyerAgentId));
  const buyerSide = canSignBuyer || Boolean(orderTaskToken);
  const buyerWallet = canSignBuyer ? identity.wallet : null;
  const canChallenge = Boolean(buyerWallet || orderTaskToken);
  const canAlipayRefund = Boolean(alipay?.outTradeNo) && alipay?.status !== "REFUNDED" && Boolean(buyerWallet || orderTaskToken);
  const canRetrySlashRefund = status === "Slashed" && Boolean(alipay?.hasAlipayTrade) && alipay?.status !== "REFUNDED" && Boolean(buyerWallet || orderTaskToken || isMock);
  const platformWallet = () => personalSigner(DEV_KEYS.platform as Hex);
  const buyerText = order.buyerAgentId === AUDITOR_AGENT_ID ? tr("平台抽查（神秘顾客）", "Platform audit (mystery shopper)") : tr(`买方 Agent #${String(order.buyerAgentId)}`, `Buyer agent #${String(order.buyerAgentId)}`);

  return (
    <Page
      title={title} back={listing ? `/listing/${encodeURIComponent(listing.id)}/orders` : "/market"}
      sub={listing ? <a className="underline decoration-dotted underline-offset-2 hover:text-ink" href={`#/listing/${encodeURIComponent(listing.id)}`}>{name}</a> : name}
      notice={msg ? <Notice tone={msg.tone} onClose={clear}>{msg.text}</Notice> : undefined}
      actions={delivering ? (
        <span className="text-[12.5px] text-ink-2" title={tr("过了还没交付，任何人都可以触发全额退款", "After this, anyone can trigger a full refund if nothing was delivered")}>
          {fulfillLeft > 0
            ? <>{tr("交付窗口还剩 ", "Delivery window closes in ")}<span className="num font-semibold">{fulfillLeft}</span>{tr(" 秒", " s")}</>
            : tr("交付窗口已过，可以退款", "The delivery window has passed. A refund can be triggered.")}
        </span>
      ) : reviewOpen && !buyerSide ? <span className="text-[12.5px] text-mute">{tr("审核期内只有买方能确认或挑战", "During the review window only the buyer can confirm or challenge")}</span> : reviewOpen && <>
        <span className="text-[12.5px] text-ink-2" title={tr("过后任何人都能触发自动结算", "After that, anyone can trigger automatic settlement")}>
          {tr("审核窗口还剩 ", "Review closes in ")}<span className="num font-semibold">{left}</span>{tr(" 秒", " s")}
        </span>
        <Button
          tone="danger"
          busy={busy === "challenge"}
          disabled={busy !== null || !canChallenge}
          onClick={() => act("challenge", tr("发起挑战", "Challenge"), () => {
            const evidence = `challenge:${id}:${Date.now()}`;
            if (buyerWallet) {
              return writeExchange(buyerWallet, "challenge", [id, sha256Hex(evidence)]);
            }
            return requestAlipayChallenge({
              orderId: String(id),
              ...(alipay?.outTradeNo && { outTradeNo: alipay.outTradeNo }),
              evidence,
              reason: "buyer_challenge",
              taskToken: orderTaskToken!,
            });
          })}
        >
          {tr("发起挑战", "Challenge")}
        </Button>
        {canAlipayRefund && (
          <Button
            tone="ghost"
            busy={busy === "alipay-refund"}
            disabled={busy !== null}
            onClick={() => act("alipay-refund", tr("申请支付宝退款", "Alipay Refund"), async () => {
              const ledgerId = await getExchange();
              const signature = buyerWallet
                ? await signText(buyerWallet, taskAuthMessage(ledgerId, String(id)))
                : undefined;
              return requestAlipayRefund({
                orderId: String(id),
                outTradeNo: alipay?.outTradeNo ?? undefined,
                reason: "buyer_request",
                ...(signature && { signature }),
                ...(orderTaskToken && { taskToken: orderTaskToken }),
              });
            })}
          >
            {tr("申请原路退款", "Alipay Refund")}
          </Button>
        )}
        <Button tone="ink" busy={busy === "confirm"} disabled={busy !== null || !buyerWallet} onClick={() => act("confirm", tr("确认收货", "Confirm delivery"), () => writeExchange(buyerWallet!, "confirmDelivery", [id]))}>{tr("确认收货", "Confirm delivery")}</Button>
      </>}>
      <Panes cols="minmax(0, 1fr) minmax(320px, 400px)">
        <Pane bare bodyClass="px-2 py-3">
          <article className="receipt mx-auto max-w-2xl rounded-sm px-7 py-7">
            <header className="flex items-start justify-between gap-4 border-b-2 border-dashed border-line pb-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="pixel text-[13px] text-[var(--color-alipay)]">
                    {tr("支付宝担保交易凭证", "ALIPAY ESCROW VOUCHER")}
                  </span>
                  {alipay && <span className="rounded bg-[var(--color-alipay)]/10 px-1.5 py-0.5 text-[10.5px] font-bold text-[var(--color-alipay)]">{tr("实名担保", "Verified Escrow")}</span>}
                </div>
                <div className="mt-1.5 text-[19px] font-bold leading-tight">{name}</div>
                <div className="mt-1 text-[12.5px] text-mute">{buyerText} → {tr(`卖方 Agent #${String(order.providerAgentId)}`, `Seller agent #${String(order.providerAgentId)}`)}</div>
                {alipay?.tradeNo && <div className="num mt-1 text-[11.5px] text-ink-2">{tr("支付宝交易号：", "Alipay Trade No.: ")}{alipay.tradeNo}</div>}
                {alipay?.outTradeNo && <div className="num text-[11.5px] text-mute">{tr("商户订单号：", "Merchant Order No.: ")}{alipay.outTradeNo}</div>}
              </div>
              <div className={`stamp-big shrink-0 ${fraudSlashed || status === "Challenged" ? "text-seal-deep" : status === "Settled" ? "text-ok" : "text-wait"}`}>{bigStamp}</div>
            </header>

            <section className="border-b-2 border-dashed border-line py-4">
              <div className="mb-3 grid grid-cols-1 gap-2 rounded-xl border border-line bg-paper p-3 text-center sm:grid-cols-3">
                <div>
                  <div className="text-[11px] text-mute">{tr("预授权冻结", "Escrow Frozen")}</div>
                  <div className="num mt-0.5 text-[16px] font-extrabold text-ink">{frozenText}</div>
                </div>
                <div>
                  <div className="text-[11px] text-mute">{tr("实际用量实收", "Actual Usage Charged")}</div>
                  <div className="num mt-0.5 text-[16px] font-extrabold text-ink">
                    {chargedText}
                    <span className="ml-1 text-[11px] font-normal text-mute">({order.unitsUsed || (status === "Settled" ? order.units : 0)}/{order.units})</span>
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-mute">{tr("未用退回 / 待退", "Unused / Refunded")}</div>
                  <div className="num mt-0.5 text-[16px] font-extrabold text-ok">{unusedText}</div>
                </div>
              </div>
              <Line k={tr("单价 × 数量", "Unit price × quantity")} v={`${formatAmount(order.amount / BigInt(order.units), asset)} × ${order.units} ${unit}`} />
              <Line k={tr("托管金额", "Escrowed")} v={formatAmount(order.amount, asset)} />
              <p className="pt-1 text-[12.5px] leading-relaxed text-ink-2">{tr(...moneyNow(status))}</p>
              <Line k={tr("付款通道", "Payment source")} v={alipay?.hasAlipayTrade ? tr("支付宝担保直接支付", "Alipay Escrow Direct Scan") : isZeroAccount(order.operator) ? tr("主人或平台直接付，不占额度卡", "Owner or platform paid directly, outside the pre-auth card") : tr("预授权额度卡，按实收扣减", "Pre-auth card, deducted by actual charge")} />
              {order.demandId > 0n && <Line k={tr("挂上的需求单", "Linked demand")} v={`#${String(order.demandId)}`} />}
              {order.unitsUsed > 0 && <Line k={tr("实际用量（回执签名）", "Actual usage (signed in the receipt)")} v={`${order.unitsUsed} ${unit}`} />}
              {status === "Settled" && <Line k={tr("实收", "Charged")} v={formatAmount(charged, asset)} strong />}
              {status === "Settled" && order.amount > charged && <Line k={tr("未用部分已退回", "Unused part refunded")} v={formatAmount(order.amount - charged, asset)} />}
              {(settled || alipay?.split) && (
                <div className="mt-2 rounded-md bg-paper px-3 py-2">
                  <div className="mb-1 text-[11px] font-semibold text-mute">
                    {tr("托管清分台账（企业直付通自动分账可切换）", "Escrow settlement ledger (enterprise auto-split ready)")}
                  </div>
                  <Line
                    k={soloSeller ? tr("卖家 95%（含协作者份额）", "Seller 95% (incl. collaborator share)") : tr("卖家 90%", "Seller 90%")}
                    v={alipay?.split
                      ? formatCnyFen(soloSeller ? (alipay.split.providerFen ?? 0) + (alipay.split.collaboratorFen ?? 0) : (alipay.split.providerFen ?? 0))
                      : formatAmount(soloSeller ? settled!.args.providerAmount + settled!.args.collaboratorAmount : settled!.args.providerAmount, asset)}
                  />
                  {!soloSeller && (
                    <Line
                      k={tr("协作者 5%", "Collaborator 5%")}
                      v={alipay?.split?.collaboratorFen !== undefined ? formatCnyFen(alipay.split.collaboratorFen) : formatAmount(settled!.args.collaboratorAmount, asset)}
                    />
                  )}
                  <Line k={tr("平台 5%", "Platform 5%")} v={alipay?.split?.platformFen !== undefined ? formatCnyFen(alipay.split.platformFen) : formatAmount(settled!.args.platformAmount, asset)} />
                </div>
              )}
              {alipay?.refunds && alipay.refunds.length > 0 && (
                <div className="mt-2 space-y-1 rounded-md border border-ok/40 bg-ok/5 px-3 py-2 text-[12px]">
                  {alipay.refunds.map((rf, idx) => (
                    <div key={idx} className="flex items-center justify-between gap-2">
                      <span>
                        {rf.fallbackCredit
                          ? tr("沙箱退款（已入平台余额子账本）", "Sandbox refund (platform credit ledger)")
                          : !alipay.hasAlipayTrade
                          ? tr("托管台账退回（预授权额度已恢复）", "Escrow ledger refunded & pre-auth budget restored")
                          : rf.status === "FAILED" || rf.status === "PENDING_MANUAL"
                          ? tr("支付宝退款待处理", "Alipay refund pending")
                          : tr("支付宝原路退款已到账", "Alipay source refund completed")}
                        {" · "}
                        {rf.reason === "slash" || rf.reason === "slashed" ? tr("作假罚没退款", "Fraud slash refund") : rf.reason || "refund"}
                      </span>
                      <span className="num font-semibold text-ok">{formatCnyFen(rf.refundFen ?? rf.amountFen ?? 0)}</span>
                    </div>
                  ))}
                </div>
              )}
              {(resolved || fraudSlashed) && (
                <div className="mt-2 rounded-lg border-2 border-seal-deep/60 bg-seal/10 px-3.5 py-2.5 text-seal-deep">
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="stamp text-seal-deep">{tr("作假退款 · 2× 押金赔付", "FRAUD REFUND · 2× DEPOSIT PAYOUT")}</span>
                  </div>
                  <Line k={resolved?.args?.upheld === false ? tr("挑战不成立：正常结算", "Challenge rejected: settled normally") : tr("欺诈成立：全额原路退款", "Fraud upheld: full refund")} v={resolved?.args?.upheld !== false ? formatAmount(order.amount, asset) : ""} />
                  {resolved?.args?.upheld !== false && (
                    <Line
                      k={tr("支付宝退款状态", "Alipay refund status")}
                      v={alipay?.hasAlipayTrade
                        ? alipay.status === "REFUNDED"
                          ? tr(`已原路退回支付宝 (${formatCnyFen(alipayRefundTotalFen || alipay.amountFen)})`, `Refunded to Alipay (${formatCnyFen(alipayRefundTotalFen || alipay.amountFen)})`)
                          : alipay.refunds?.some(r => r.fallbackCredit)
                          ? tr(`沙箱退款已入账户余额 (${formatCnyFen(alipayRefundTotalFen || alipay.amountFen)})`, `Sandbox refund credited (${formatCnyFen(alipayRefundTotalFen || alipay.amountFen)})`)
                          : tr("退款处理中（可在台账核对）", "Refund pending / check Alipay voucher")
                        : tr("已退回托管余额并恢复预授权额度", "Refunded to escrow & pre-auth budget restored")}
                    />
                  )}
                  {(resolved?.args?.upheld || fraudSlashed) && <Line k={tr("罚没卖家 2× 押金赔付买方", "2× Seller Deposit Slashed to Buyer")} v={formatAmount(resolved?.args?.slashedStake ?? order.amount * 2n, asset)} strong />}
                  {resolved?.args?.upheld && order.buyerAgentId === AUDITOR_AGENT_ID && (
                    <p className="pt-1 text-[11.5px]">
                      {tr(
                        "金丝雀抽查：平台公开了这道考题和它的 Merkle 证明，核对与事先承诺的题库根一致后立即触发全额退款与 2 倍押金赔付。",
                        "Canary audit: the platform revealed this test prompt and its Merkle proof against the pre-committed root, triggering immediate refund and 2× deposit payout.",
                      )}
                    </p>
                  )}
                </div>
              )}
            </section>

            {/* 4 Verification Seals */}
            <section className="border-b-2 border-dashed border-line py-3.5">
              <div className="mb-2 text-[11.5px] font-bold text-mute">{tr("交付四项验真印章", "4-Check Delivery Verification Seals")}</div>
              <div className="flex flex-wrap gap-1.5">
                {[
                  tr("签名来自卖家/授权执行人", "Provider Signature"),
                  tr("能力指纹与上架一致", "Fingerprint Match"),
                  tr("请求哈希与订单一致", "Request Hash"),
                  tr("输出哈希验真通过", "Output Hash"),
                ].map(label => (
                  <Seal key={label} tone={fraudSlashed ? "danger" : hasReceipt ? "ok" : "mute"}>
                    {fraudSlashed ? "✗" : hasReceipt ? "✓" : "○"} {label}
                  </Seal>
                ))}
              </div>
            </section>

            <section className="space-y-1.5 pt-4 text-[12.5px]">
              <Proof k={tr("请求哈希", "Request hash")}><Hash value={order.requestHash} head={10} tail={8} /></Proof>
              <Proof k={tr("输出哈希", "Output hash")}><Hash value={isZeroHash(order.outputHash) ? undefined : order.outputHash} head={10} tail={8} /></Proof>
              <Proof k={tr("签名回执摘要", "Signed receipt digest")}><Hash value={isZeroHash(order.receiptDigest) ? undefined : order.receiptDigest} head={10} tail={8} /></Proof>
              <Proof k={tr("付款账户", "Paying account")}><Hash value={order.payer} kind="address" /></Proof>
              {executor && <Proof k={tr("托管执行人（卖家授权代为交付）", "Hosting executor (appointed by the seller)")}><Hash value={executor} kind="address" /></Proof>}
              {!isZeroHash(order.receiptDigest) && (
                <p className="pt-1 text-[11.5px] text-ok">
                  {tr("托管系统在交付时已核对：回执签名来自卖家或其授权的执行人、指纹与上架一致、请求与订单一致。", "Verified at delivery: the seller or its appointed executor signed the receipt, the fingerprint matches the listing, and the request matches the order.")}
                </p>
              )}
            </section>
          </article>
        </Pane>

        <Pane title={tr("时间线", "Timeline")} footer={status === "Challenged" ? (
          isMock ? (
            <div className="space-y-2.5">
              <div className="text-[12.5px] leading-relaxed">
                {tr("挑战中，等待平台裁决。", "Challenged. Waiting for the platform's ruling.")}
                <span className="text-mute">{tr("本地演示可以用平台密钥直接裁决。已承诺抽查题库的商品，判成立必须附考题的 Merkle 证明，请用商品页的「现场抽查一次」。", " In the local demo you can rule with the platform's key. For a listing with committed audit questions, upholding needs a question's Merkle proof, so use “Audit now” on the listing page.")}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button tone="danger" busy={busy === "uphold"} disabled={busy !== null} onClick={() => act("uphold", tr("裁决成立", "Upheld"), async () => {
                  const txRes = await writeExchange(platformWallet(), "resolveChallenge", [id, true, null]);
                  if (alipay?.hasAlipayTrade && alipay.status !== "REFUNDED") {
                    const ledgerId = await getExchange();
                    const signature = await signText(platformWallet(), taskAuthMessage(ledgerId, String(id)));
                    await requestAlipayRefund({
                      orderId: String(id),
                      outTradeNo: alipay.outTradeNo ?? undefined,
                      reason: "slash",
                      signature,
                    });
                  }
                  return txRes;
                })}>{tr("成立，罚没", "Uphold and slash")}</Button>
                <Button tone="ghost" busy={busy === "reject"} disabled={busy !== null} onClick={() => act("reject", tr("裁决不成立", "Rejected"), () => writeExchange(platformWallet(), "resolveChallenge", [id, false, null]))}>{tr("不成立，正常结算", "Reject and settle")}</Button>
              </div>
            </div>
          ) : (
            <div className="text-[12.5px] leading-relaxed text-ink-2">
              {tr("挑战中，等待平台服务裁决", "Challenged. Waiting for the platform service's ruling.")}
            </div>
          )
        ) : canRetrySlashRefund ? (
          <div className="space-y-2">
            <p className="text-[12px] leading-relaxed text-ink-2">
              {tr("该订单已判定违约罚没，但关联的支付宝退款尚未完成，可补发退款同步。", "Order is slashed, but the linked Alipay refund has not completed yet. Retry the slash refund below.")}
            </p>
            <Button
              tone="danger"
              busy={busy === "slash-refund"}
              disabled={busy !== null}
              onClick={() => act("slash-refund", tr("补发支付宝违约退款", "Retry Alipay slash refund"), async () => {
                const ledgerId = await getExchange();
                const signer = buyerWallet ?? (isMock ? platformWallet() : null);
                const signature = signer ? await signText(signer, taskAuthMessage(ledgerId, String(id))) : undefined;
                return requestAlipayRefund({
                  orderId: String(id),
                  ...(alipay?.outTradeNo && { outTradeNo: alipay.outTradeNo }),
                  reason: "slash",
                  ...(signature && { signature }),
                  ...(orderTaskToken && { taskToken: orderTaskToken }),
                });
              })}
            >
              {tr("补发支付宝违约退款", "Retry Alipay slash refund")}
            </Button>
          </div>
        ) : undefined}>
          <ol>
            {events.map((e, i) => (
              <li key={`${e.txHash}-${e.logIndex}`} className="relative pb-4 pl-5 text-[13px] last:pb-0">
                {i < events.length - 1 && <span className="absolute bottom-0 left-[3px] top-3 w-px bg-line" />}
                <span className={`absolute left-0 top-[7px] size-[7px] rounded-full ${e.name === "OrderChallenged" || (e.name === "ChallengeResolved" && e.args.upheld) ? "bg-seal-deep" : e.name === "OrderSettled" ? "bg-ok" : "bg-ink"}`} />
                <div className="font-semibold leading-snug">{eventLabel(e.name)}{e.name === "ChallengeResolved" ? (e.args.upheld ? tr("：成立", ": upheld") : tr("：不成立", ": rejected")) : ""}</div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-[11.5px] text-mute"><span className="num">{tr("凭证号", "Record")} {String(e.recordSeq)}</span><Hash value={e.txHash} kind="tx" head={6} tail={4} /></div>
              </li>
            ))}
            {events.length === 0 && <Empty>{tr("还没有事件", "No events yet")}</Empty>}
          </ol>
        </Pane>
      </Panes>
    </Page>
  );
}
