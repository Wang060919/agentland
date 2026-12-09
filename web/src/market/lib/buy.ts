// Browser version of exchange/gateway/client.mjs with step-by-step progress for the UI pipeline:
// ① quote (402) → ② pre-auth / balance check → ③ pay into escrow → ④ provider runs → ⑤ verify receipt → ⑥ settle / refund
import { deserializeReceipt, hashPayload, receiptDomain, taskAuthMessage, verifyReceipt } from "@trust/receipt.mjs";
import { extractAlipayQuote, getOrderToken, saveOrderToken, type AlipayCheckoutResponse, type AlipayTradeStatus } from "../../shell/lib/alipay";
import { GATEWAY_URL } from "../../shell/lib/config";
import { ASSET_TYPES, CNY_ASSET, balanceOf, formatAmount, getExchange, isAccountId, isZeroAccount, read, sameAccount, type Address, type Hex } from "../../shell/lib/ledger";
import { signText, writeExchange, type SignerClient } from "../../shell/lib/identity";
import { ensureDemoFunds } from "../../shell/lib/user";
import { tr } from "../../shell/lib/i18n";

export type StepId = "quote" | "budget" | "pay" | "execute" | "verify" | "settle";
export type StepState = { id: StepId; label: string; status: "idle" | "running" | "done" | "failed"; detail?: string; ms?: number; tx?: Hex };
export const STEP_IDS: StepId[] = ["quote", "budget", "pay", "execute", "verify", "settle"];
export const stepLabel = (id: StepId) => ({
  quote: tr("支付宝 402 询价", "402 quote"),
  budget: tr("身份与额度核验", "ID & budget check"),
  pay: tr("支付宝担保付款", "Alipay escrow pay"),
  execute: tr("卖家执行交付", "Seller runs"),
  verify: tr("回执四项验真", "4-check verify"),
  settle: tr("分账 / 原路退回", "Settle / refund"),
}[id]);
export const freshSteps = (): StepState[] => STEP_IDS.map(id => ({ id, label: "", status: "idle" }));

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

/** What the order cost, read back after settlement. */
export type RefundDisplayStatus = "completed" | "fallback_credit" | "pending_manual" | "ledger_only" | "pending_settle" | "none";
export type Bill = {
  units: number;
  unitsUsed: number;
  escrow: bigint;
  charged: bigint;
  refunded: bigint;
  asset: string;
  settled: boolean;
  refundStatus?: RefundDisplayStatus;
};
export type PaidResume = {
  listingId: string;
  buyerAgentId: string;
  input: unknown;
  units: number;
  nonce: string;
  secrets?: Record<string, string>;
  quote: any;
  alipayQuote: Partial<AlipayCheckoutResponse>;
  paid: AlipayTradeStatus;
  alipayOrderId?: string;
  taskToken?: string;
};
export type BuyResult = {
  orderId?: bigint;
  result?: unknown;
  checks?: { label: string; ok: boolean }[];
  error?: string;
  quote?: any;
  bill?: Bill;
  signedBy?: "seller" | "executor";
  pendingSettle?: boolean;
  alipayOutTradeNo?: string;
  alipayTradeNo?: string;
  paidResume?: PaidResume;
  refundOutcome?: { status: "refunded" | "pending" | "failed"; outTradeNo?: string; orderId?: string; message?: string };
};

export async function buyOnce(opts: {
  listingId: string;
  buyerAgentId: bigint;
  input: unknown;
  units: number;
  agentWallet: SignerClient;
  autoConfirm: boolean;
  /** The wallet owns the buyer agent and pays itself: no mandate is involved, so its balance is checked instead. */
  ownerPays?: boolean;
  /** The buyer's own model key for an agent job on a computer: sent once, with the paid request only — never hashed, never kept. */
  secrets?: Record<string, string>;
  onStep: (id: StepId, patch: Partial<StepState>) => void;
}): Promise<BuyResult> {
  const { listingId, buyerAgentId, input, units, agentWallet, autoConfirm, ownerPays = false, secrets, onStep } = opts;
  const url = `${GATEWAY_URL}/invoke/${encodeURIComponent(listingId)}`;
  const body = { buyerAgentId: buyerAgentId.toString(), input, units, nonce: String(Date.now()) };
  const run = async <T,>(id: StepId, fn: () => Promise<T>, detail?: (r: T) => string, tx?: (r: T) => Hex | undefined): Promise<T> => {
    onStep(id, { status: "running" });
    const t0 = performance.now();
    try {
      const r = await fn();
      onStep(id, { status: "done", ms: Math.round(performance.now() - t0), detail: detail?.(r), tx: tx?.(r) });
      return r;
    } catch (error: any) {
      onStep(id, { status: "failed", ms: Math.round(performance.now() - t0), detail: error.message });
      throw error;
    }
  };

  let signedBy: "seller" | "executor" = "seller";
  try {
    const quote = await run("quote", async () => {
      const r = await post(url, body);
      if (r.status !== 402) throw new Error(tr(`网关没有返回报价（${r.status}）：${r.body?.message || r.body?.error || ""}`, `Gateway returned no quote (${r.status}): ${r.body?.message || r.body?.error || ""}`));
      return r.body.quote;
    }, q => tr(`报价 ${formatAmount(q.amount, q.settleAsset)} · 请求 ${String(q.requestHash).slice(0, 10)}…`, `Quote ${formatAmount(q.amount, q.settleAsset)} · request ${String(q.requestHash).slice(0, 10)}…`));

    const agent = (agentWallet.account.accountId || agentWallet.account.address) as Address;
    const settleAsset = quote.settleAsset ?? CNY_ASSET;
    if (ownerPays) await run("budget", async () => {
      await ensureDemoFunds(agent);
      const amount = BigInt(quote.amount);
      const balance = await balanceOf(agent);
      if (balance < amount) throw new Error(tr(`余额不够：本单 ${formatAmount(amount, settleAsset)}，账户里有 ${formatAmount(balance, settleAsset)}`, `Not enough balance: the order is ${formatAmount(amount, settleAsset)}, the account holds ${formatAmount(balance, settleAsset)}`));
      return balance;
    }, b => tr(`用自己的账户付款 · 余额 ${formatAmount(b, settleAsset)}`, `Paying from your own account · balance ${formatAmount(b, settleAsset)}`));
    else await run("budget", async () => {
      const [total, today] = await read<[bigint, bigint]>("remainingBudget", [buyerAgentId, agent]);
      const amount = BigInt(quote.amount);
      if (amount > today || amount > total) throw new Error(tr(`额度不够：本单 ${formatAmount(amount, settleAsset)}，今日剩余 ${formatAmount(today, settleAsset)}，总剩余 ${formatAmount(total, settleAsset)}`, `Not enough budget: order ${formatAmount(amount, settleAsset)}, left today ${formatAmount(today, settleAsset)}, left in total ${formatAmount(total, settleAsset)}`));
      return { total, today };
    }, b => tr(`今日剩余 ${formatAmount(b.today, settleAsset)} · 总剩余 ${formatAmount(b.total, settleAsset)}`, `Left today ${formatAmount(b.today, settleAsset)} · total ${formatAmount(b.total, settleAsset)}`));

    const ledgerId: string = quote.pay?.ledgerId ?? (await getExchange());
    const order = await run("pay", async () => {
      const a = quote.pay.args;
      return writeExchange(agentWallet, "createOrder", [
        BigInt(a.listingId),
        BigInt(a.buyerAgentId),
        BigInt(a.demandId ?? 0),
        a.units,
        a.requestHash,
        BigInt(a.fulfillmentSeconds),
        BigInt(a.reviewSeconds),
      ]);
    }, o => tr(`订单 #${o.result} · 资金已锁定托管`, `Order #${o.result} · funds locked in escrow`), o => o.hash);
    const orderId = BigInt(order.result);

    const delivered = await run("execute", async () => {
      let r = await post(url, secrets ? { ...body, secrets } : body, { "x-payment-order": orderId.toString() });
      if (r.status === 202) {
        // a hosted agent took the task: follow its public progress, then collect with the buyer's signature
        // the order is already paid and the task is running: a refusal here only means the result cannot be collected
        const signature = await signText(agentWallet, taskAuthMessage(ledgerId, orderId.toString())).catch(error => {
          throw new Error(tr(
            `${error.message}。订单 #${orderId} 已经付款，任务还在执行，但没有这个签名，页面取不回结果。请不要重复下单，先到订单页查看状态`,
            `${error.message}. Order #${orderId} is already paid and its task is still running, but without this signature the page cannot collect the result. Do not order again: check the order page first`,
          ));
        });
        for (;;) {
          const task = await (await fetch(`${GATEWAY_URL}/tasks/${orderId}`)).json();
          const last = task.steps?.at(-1)?.label;
          onStep("execute", { status: "running", detail: tr(`云端 Agent 第 ${task.steps?.length ?? 0} 个动作${last ? `：${last.zh}` : ""}`, `Hosted agent, action ${task.steps?.length ?? 0}${last ? `: ${last.en}` : ""}`) });
          if (task.status !== "running") break;
          await new Promise(resolve => setTimeout(resolve, 800));
        }
        r = await post(`${GATEWAY_URL}/tasks/${orderId}/result`, { signature });
      }
      if (r.status !== 200) throw new Error(r.body?.message || r.body?.error || tr(`网关返回 ${r.status}`, `Gateway returned ${r.status}`));
      return r.body;
    }, d => tr(`卖家已执行 ${d.latencyMs} ms · 回执已核验存证`, `Seller ran in ${d.latencyMs} ms · receipt verified`), d => d.deliveryTx);

    const checks = await run("verify", async () => {
      const listing = await read<any>("getListing", [BigInt(quote.pay.args.listingId)]);
      const domain = receiptDomain({ ledgerId });
      const receipt = deserializeReceipt(delivered.receipt);
      const executor = await read<string>("executorOf", [BigInt(quote.pay.args.listingId)]).catch(() => null);
      const sig = await verifyReceipt(domain, receipt, delivered.signature, [listing.provider, executor], {});
      signedBy = sig.ok && sig.signer && !sameAccount(sig.signer, listing.provider) ? "executor" : "seller";
      const ledgerOrder = await read<any>("getOrder", [orderId]);
      const list = [
        { label: signedBy === "executor" ? tr("签名来自卖家授权的托管执行人", "Signed by the executor the seller appointed") : tr("签名来自卖家", "Signed by the seller"), ok: sig.ok },
        { label: tr("模型指纹与上架一致", "Fingerprint matches the listing"), ok: receipt.fingerprint.toLowerCase() === listing.fingerprint.toLowerCase() },
        { label: tr("请求与付款订单一致", "Request matches the paid order"), ok: receipt.requestHash.toLowerCase() === ledgerOrder.requestHash.toLowerCase() },
        { label: tr("收到的结果就是签名的结果", "Result received is the result signed"), ok: hashPayload(delivered.result).toLowerCase() === receipt.outputHash.toLowerCase() },
      ];
      if (list.some(c => !c.ok)) throw Object.assign(new Error(tr("回执校验未通过", "Receipt verification failed")), { checks: list });
      return list;
    }, c => tr(`${c.filter(x => x.ok).length}/4 项通过`, `${c.filter(x => x.ok).length}/4 checks passed`));

    // The wallet already signed the payment. The gateway settles when the review window closes,
    // so a passed receipt does not ask for another signature. Unchecked: the owner confirms or challenges.
    if (autoConfirm) {
      onStep("settle", { status: "done", detail: tr("四项已通过。不用再签名，约两分钟后自动分账", "All 4 checks passed. No further signature; it settles in about two minutes") });
    } else {
      onStep("settle", { status: "idle", detail: tr("等主人验收（去订单页确认或挑战）", "Waiting for the owner (confirm or challenge on the order page)") });
    }
    const o = await read<any>("getOrder", [orderId]);
    const charged = o.unitsUsed ? (BigInt(o.amount) * BigInt(o.unitsUsed)) / BigInt(o.units) : 0n;
    const bill: Bill = { units: Number(o.units), unitsUsed: Number(o.unitsUsed), escrow: BigInt(o.amount), charged, refunded: BigInt(o.amount) - charged, asset: o.settleAsset, settled: false };
    return { orderId, result: delivered.result, checks, quote, bill, signedBy, pendingSettle: autoConfirm };
  } catch (error: any) {
    return { error: error.message, checks: error.checks };
  }
}

/** Direct Alipay Escrow purchase flow: 402 Quote -> AlipayCheckoutModal -> X-Alipay-Trade -> 4-Check Verify -> Settle / Auto-Refund. */
export async function buyWithAlipay(opts: {
  listingId: string;
  buyerAgentId?: bigint | string;
  operator?: Address | null;
  signer?: SignerClient | null;
  assetType?: string;
  input: unknown;
  units: number;
  autoConfirm?: boolean;
  secrets?: Record<string, string>;
  resume?: PaidResume | null;
  awaitPayment: (checkout: Partial<AlipayCheckoutResponse>) => Promise<AlipayTradeStatus>;
  onStep: (id: StepId, patch: Partial<StepState>) => void;
}): Promise<BuyResult> {
  const { listingId, buyerAgentId = "0", operator = null, signer, assetType, input, units, autoConfirm = true, secrets, resume = null, awaitPayment, onStep } = opts;
  const effectiveListingId = resume?.listingId ?? listingId;
  const effectiveBuyerAgentId = resume?.buyerAgentId ?? String(buyerAgentId);
  const effectiveInput = resume ? resume.input : input;
  const effectiveUnits = resume ? resume.units : units;
  const effectiveSecrets = resume?.secrets ?? secrets;
  const url = `${GATEWAY_URL}/invoke/${encodeURIComponent(effectiveListingId)}`;
  const body = { buyerAgentId: String(effectiveBuyerAgentId), input: effectiveInput, units: effectiveUnits, nonce: resume?.nonce ?? String(Date.now()) };
  const run = async <T,>(id: StepId, fn: () => Promise<T>, detail?: (r: T) => string, tx?: (r: T) => Hex | undefined): Promise<T> => {
    onStep(id, { status: "running" });
    const t0 = performance.now();
    try {
      const r = await fn();
      onStep(id, { status: "done", ms: Math.round(performance.now() - t0), detail: detail?.(r), tx: tx?.(r) });
      return r;
    } catch (error: any) {
      onStep(id, { status: "failed", ms: Math.round(performance.now() - t0), detail: error.message });
      throw error;
    }
  };

  let signedBy: "seller" | "executor" = "seller";
  let activeResume: PaidResume | undefined = resume ? { ...resume } : undefined;
  try {
    let quoted: { raw?: any; quote: any; alipay: Partial<AlipayCheckoutResponse> };
    let paid: AlipayTradeStatus;
    if (resume) {
      quoted = { quote: resume.quote, alipay: resume.alipayQuote };
      paid = resume.paid;
      onStep("quote", {
        status: "done",
        detail: tr(
          `复用报价 ${resume.alipayQuote?.displayAmount || formatAmount(resume.quote?.amount, resume.quote?.settleAsset)} · 商户单号 ${String(resume.alipayQuote?.outTradeNo || paid.outTradeNo).slice(-8)}`,
          `Reusing quote ${resume.alipayQuote?.displayAmount || formatAmount(resume.quote?.amount, resume.quote?.settleAsset)} · Trade ${String(resume.alipayQuote?.outTradeNo || paid.outTradeNo).slice(-8)}`,
        ),
      });
      onStep("budget", { status: "done", detail: tr("使用已付款订单继续", "Resuming already-paid order") });
      onStep("pay", {
        status: "done",
        detail: tr(
          `支付宝已冻结 ${resume.alipayQuote?.displayAmount || `¥${((paid.paidFen || 0) / 100).toFixed(2)}`} · ${paid.tradeNo || paid.outTradeNo}`,
          `Escrowed ${resume.alipayQuote?.displayAmount || `¥${((paid.paidFen || 0) / 100).toFixed(2)}`} · ${paid.tradeNo || paid.outTradeNo}`,
        ),
      });
    } else {
      quoted = await run("quote", async () => {
        const r = await post(url, { ...body, ...(operator ? { operator } : {}) });
        if (r.status !== 402) throw new Error(tr(`网关没有返回 402 报价（${r.status}）：${r.body?.message || r.body?.error || ""}`, `Gateway returned no 402 quote (${r.status}): ${r.body?.message || r.body?.error || ""}`));
        const alipay = extractAlipayQuote(r.body);
        if (!alipay) {
          throw new Error(tr("网关返回的支付宝 402 报价缺少商户订单号 (outTradeNo)", "Alipay 402 quote is missing outTradeNo"));
        }
        return { raw: r.body, quote: r.body.quote ?? r.body, alipay };
      }, q => tr(
        `报价 ${q.alipay?.displayAmount || formatAmount(q.quote?.amount, q.quote?.settleAsset)} · 商户单号 ${String(q.alipay?.outTradeNo || "").slice(-8)}`,
        `Quote ${q.alipay?.displayAmount || formatAmount(q.quote?.amount, q.quote?.settleAsset)} · Trade ${String(q.alipay?.outTradeNo || "").slice(-8)}`,
      ));

      await run("budget", async () => {
        const idStr = String(effectiveBuyerAgentId ?? "0");
        if (!operator || !isAccountId(operator) || isZeroAccount(operator) || !/^\d+$/.test(idStr) || BigInt(idStr) <= 0n) {
          return { enforced: false as const };
        }
        const agentBigInt = BigInt(idStr);
        const [m, remaining] = await Promise.all([
          read<any>("getMandate", [agentBigInt, operator]).catch(() => null),
          read<[bigint, bigint]>("remainingBudget", [agentBigInt, operator]).catch(() => null),
        ]);
        const hasMandate = Boolean(
          m && (!isZeroAccount(m.operator) || m.revoked || BigInt(m.totalLimit ?? 0n) > 0n || BigInt(m.validUntil ?? 0n) > 0n),
        );
        if (!hasMandate) {
          return { enforced: false as const };
        }
        if (m.revoked) {
          throw new Error(tr("预授权额度卡已冻结，请先恢复或重签后再下单", "Pre-auth card is frozen; unfreeze or re-authorize before ordering"));
        }
        const validUntilSec = Number(BigInt(m.validUntil ?? 0n));
        if (validUntilSec > 0 && validUntilSec * 1000 <= Date.now()) {
          throw new Error(tr("预授权额度卡已过期，请重新签发", "Pre-auth card has expired; please re-authorize"));
        }
        const amount = quoted.quote?.amount !== undefined && quoted.quote?.amount !== null
          ? BigInt(quoted.quote.amount)
          : BigInt(quoted.alipay?.amountFen ?? 0) * 10_000n;
        const asset = quoted.quote?.settleAsset ?? CNY_ASSET;
        const perOrderLimit = BigInt(m.perOrderLimit ?? 0n);
        if (perOrderLimit > 0n && amount > perOrderLimit) {
          throw new Error(tr(
            `超出单笔免密上限 ${formatAmount(perOrderLimit, asset)}（本单 ${formatAmount(amount, asset)}）`,
            `Exceeds per-order limit ${formatAmount(perOrderLimit, asset)} (order ${formatAmount(amount, asset)})`,
          ));
        }
        const [totalLeft, todayLeft] = remaining ?? [0n, 0n];
        if (amount > todayLeft || amount > totalLeft) {
          throw new Error(tr(
            `预授权剩余额度不足（本单 ${formatAmount(amount, asset)}，今日剩余 ${formatAmount(todayLeft, asset)}，总剩余 ${formatAmount(totalLeft, asset)}）`,
            `Insufficient pre-auth budget (order ${formatAmount(amount, asset)}, today ${formatAmount(todayLeft, asset)}, total ${formatAmount(totalLeft, asset)})`,
          ));
        }
        const cat = assetType ?? quoted.quote?.assetType;
        const catIdx = cat ? ASSET_TYPES.indexOf(cat as any) : -1;
        if (catIdx >= 0 && (Number(m.allowedAssetTypes ?? 0) & (1 << catIdx)) === 0) {
          throw new Error(tr("该商品品类未在预授权额度卡的允许范围内", "Listing category is not enabled in the pre-auth card category lock"));
        }
        return { enforced: true as const, today: todayLeft, total: totalLeft, asset };
      }, b => b.enforced
        ? tr(`预授权核验通过 · 今日剩余 ${formatAmount(b.today, b.asset)} · 总剩余 ${formatAmount(b.total, b.asset)}`, `Pre-auth verified (today ${formatAmount(b.today, b.asset)}, total ${formatAmount(b.total, b.asset)})`)
        : tr("人工支付宝收银台直付（未绑定额度卡，由您本人确认付款）", "Direct Alipay Checkout (no pre-auth card; confirmed by you)"));

      paid = await run("pay", async () => {
        const res = await awaitPayment(quoted.alipay);
        if (!res?.outTradeNo) throw new Error(tr("支付宝付款未完成", "Alipay payment not completed"));
        return res;
      }, p => tr(
        `支付宝已冻结 ${quoted.alipay?.displayAmount || `¥${((p.paidFen || 0) / 100).toFixed(2)}`} · ${p.tradeNo || p.outTradeNo}`,
        `Escrowed ${quoted.alipay?.displayAmount || `¥${((p.paidFen || 0) / 100).toFixed(2)}`} · ${p.tradeNo || p.outTradeNo}`,
      ));

      activeResume = {
        listingId: effectiveListingId,
        buyerAgentId: String(effectiveBuyerAgentId),
        input: effectiveInput,
        units: effectiveUnits,
        nonce: body.nonce,
        ...(effectiveSecrets && { secrets: effectiveSecrets }),
        quote: quoted.quote,
        alipayQuote: quoted.alipay,
        paid,
      };
    }

    const delivered = await run("execute", async () => {
      let r = await post(url, effectiveSecrets ? { ...body, secrets: effectiveSecrets } : body, { "x-alipay-trade": paid.outTradeNo });
      if (r.status === 202 || (r.status === 200 && !r.body?.receipt && r.body?.task && r.body?.orderId !== undefined)) {
        const orderId = r.body?.orderId;
        if (orderId === undefined || orderId === null) {
          throw new Error(tr("网关未返回云端任务订单号", "Gateway did not return a hosted task order ID"));
        }
        const taskToken = (r.body?.taskToken ? String(r.body.taskToken) : undefined)
          ?? activeResume?.taskToken ?? getOrderToken(String(orderId)) ?? undefined;
        if (activeResume) {
          activeResume.alipayOrderId = String(orderId);
          activeResume.taskToken = taskToken;
        }
        if (taskToken) saveOrderToken(String(orderId), taskToken);

        const taskUrl = `${GATEWAY_URL}/tasks/${orderId}`;
        for (;;) {
          const res = await fetch(taskUrl);
          if (!res.ok) {
            throw new Error(tr(`无法读取订单 #${orderId} 的任务状态（${res.status}）`, `Could not read task status for order #${orderId} (${res.status})`));
          }
          const task = await res.json();
          const last = task.steps?.at(-1)?.label;
          onStep("execute", { status: "running", detail: tr(`云端 Agent 第 ${task.steps?.length ?? 0} 个动作${last ? `：${last.zh}` : ""}`, `Hosted agent, action ${task.steps?.length ?? 0}${last ? `: ${last.en}` : ""}`) });
          if (task.status !== "running") break;
          await new Promise(resolve => setTimeout(resolve, 800));
        }
        const signature = !taskToken && signer
          ? await signText(signer, taskAuthMessage(await getExchange(), String(orderId)))
          : undefined;
        r = await post(`${taskUrl}/result`, taskToken ? { taskToken } : { signature }, taskToken ? { "X-Task-Token": taskToken } : {});
      }
      if (r.body?.orderId !== undefined) {
        const resOrderId = String(r.body.orderId);
        if (activeResume) activeResume.alipayOrderId = resOrderId;
        if (r.body?.taskToken) {
          const resToken = String(r.body.taskToken);
          saveOrderToken(resOrderId, resToken);
          if (activeResume) activeResume.taskToken = resToken;
        }
      } else if (r.body?.taskToken && activeResume) {
        activeResume.taskToken = String(r.body.taskToken);
      }
      if (r.status !== 200) {
        const { alipayRefund, alipayRefunded, ledgerRejected, refunded, pending, error } = r.body ?? {};
        const refundPending = alipayRefund?.pendingManual === true || alipayRefund?.pending === true || pending === true || error === "refund_pending";
        const refundCompleted = refunded === true || alipayRefunded === true || error === "order_refunded";
        if (refundPending || refundCompleted || ledgerRejected === true) {
          const orderId = r.body?.orderId ?? activeResume?.alipayOrderId;
          activeResume = undefined;
          const refundOutcome: NonNullable<BuyResult["refundOutcome"]> = {
            status: refundPending ? "pending" : refundCompleted ? "refunded" : "failed",
            outTradeNo: paid.outTradeNo,
            ...(orderId != null && { orderId: String(orderId) }),
          };
          let detail: string;
          if (alipayRefund?.pendingManual === true) {
            detail = tr("交付失败，退款待商家在后台处理。", "Delivery failed. The refund is pending in the merchant portal.");
          } else if (refundPending) {
            detail = tr("交付失败，退款结果待核对。", "Delivery failed. The refund is pending reconciliation.");
          } else if (!refundCompleted) {
            detail = tr("交付失败，台账已撤销订单。支付宝退款未成功。", "Delivery failed and the ledger cancelled the order. The Alipay refund failed.");
          } else if (alipayRefund?.fallbackCredit === true) {
            detail = tr("交付失败，款项已退至平台子账本。", "Delivery failed. Funds were credited to the platform sub-ledger.");
          } else {
            detail = tr("交付失败，网关显示款项已退款或释放。", "Delivery failed. The gateway marked the funds as refunded or released.");
          }
          const message = `${detail} ${tr(`商户单号 ${paid.outTradeNo}`, `Merchant trade ${paid.outTradeNo}`)}`;
          refundOutcome.message = message;
          throw Object.assign(new Error(message), { refundOutcome });
        }
        throw new Error(r.body?.message || error || tr(`网关返回 ${r.status}`, `Gateway returned ${r.status}`));
      }
      return r.body;
    }, d => tr(`卖家已交付 (${d.latencyMs ?? 0} ms) · 四项回执已生成`, `Delivered in ${d.latencyMs ?? 0} ms · receipt generated`), d => d.deliveryTx);

    const orderId = delivered.orderId !== undefined ? BigInt(delivered.orderId) : undefined;
    const checks = await run("verify", async () => {
      if (!delivered.receipt || !delivered.signature) {
        const missing = [
          { label: tr("服务方回执签名有效", "Provider receipt signature valid"), ok: Boolean(delivered.signature) },
          { label: tr("能力指纹与上架一致", "Capability fingerprint matches listing"), ok: false },
          { label: tr("请求与支付宝担保订单一致", "Request matches Alipay escrow order"), ok: false },
          { label: tr("输出哈希验真通过", "Output hash verified"), ok: false },
        ];
        throw Object.assign(new Error(tr("回执或签名缺失，拒绝盲目通过", "Receipt or signature missing (fail-closed)")), { checks: missing });
      }

      let receipt: ReturnType<typeof deserializeReceipt>;
      try {
        receipt = deserializeReceipt(delivered.receipt);
      } catch {
        const malformed = [
          { label: tr("服务方回执签名有效", "Provider receipt signature valid"), ok: false },
          { label: tr("能力指纹与上架一致", "Capability fingerprint matches listing"), ok: false },
          { label: tr("请求与支付宝担保订单一致", "Request matches Alipay escrow order"), ok: false },
          { label: tr("输出哈希验真通过", "Output hash verified"), ok: false },
        ];
        throw Object.assign(new Error(tr("回执格式无效，无法验真", "Invalid receipt payload (fail-closed)")), { checks: malformed });
      }

      const listingIdArg = quoted.quote?.pay?.args?.listingId ?? quoted.quote?.ledgerListingId;
      const [listing, executor, ledgerOrder] = await Promise.all([
        listingIdArg !== undefined ? read<any>("getListing", [BigInt(listingIdArg)]).catch(() => null) : Promise.resolve(null),
        listingIdArg !== undefined ? read<string>("executorOf", [BigInt(listingIdArg)]).catch(() => null) : Promise.resolve(null),
        orderId !== undefined ? read<any>("getOrder", [orderId]).catch(() => null) : Promise.resolve(null),
      ]);

      const quoteProvider = isAccountId(quoted.quote?.provider)
        ? String(quoted.quote.provider)
        : isAccountId(quoted.quote?.providerAddress)
        ? String(quoted.quote.providerAddress)
        : null;
      const allowedSigners = [listing?.provider, executor, quoteProvider].filter(
        (a): a is string => typeof a === "string" && isAccountId(a) && !isZeroAccount(a),
      );

      let sigOk = false;
      let sigSigner = "";
      const ledgerId: string | null = quoted.quote?.pay?.ledgerId ?? (await getExchange().catch(() => null));
      if (ledgerId && allowedSigners.length > 0) {
        try {
          const domain = receiptDomain({ ledgerId });
          const sig = await verifyReceipt(domain, receipt, delivered.signature, allowedSigners, {});
          sigOk = sig.ok;
          sigSigner = sig.signer ?? "";
        } catch {
          sigOk = false;
        }
      }
      if (sigOk && listing?.provider && sigSigner && !sameAccount(sigSigner, listing.provider)) {
        signedBy = "executor";
      }

      const expectedFingerprint = listing?.fingerprint ?? quoted.quote?.fingerprint;
      const expectedRequestHash = ledgerOrder?.requestHash ?? quoted.quote?.requestHash ?? quoted.quote?.pay?.args?.requestHash;

      const fpOk = Boolean(expectedFingerprint) && receipt.fingerprint.toLowerCase() === String(expectedFingerprint).toLowerCase();
      const reqOk = Boolean(expectedRequestHash) && receipt.requestHash.toLowerCase() === String(expectedRequestHash).toLowerCase();
      const outOk = hashPayload(delivered.result).toLowerCase() === receipt.outputHash.toLowerCase();

      const list = [
        {
          label: signedBy === "executor"
            ? tr("签名来自卖家授权的托管执行人", "Signed by the executor the seller appointed")
            : tr("签名来自卖家", "Signed by the seller"),
          ok: sigOk,
        },
        { label: tr("模型指纹与上架一致", "Fingerprint matches the listing"), ok: fpOk },
        { label: tr("请求与付款订单一致", "Request matches the paid order"), ok: reqOk },
        { label: tr("收到的结果就是签名的结果", "Result received is the result signed"), ok: outOk },
      ];
      if (list.some(c => !c.ok)) {
        throw Object.assign(
          new Error(sigOk ? tr("回执校验未通过", "Receipt verification failed") : tr("回执密码学验签未通过（拒绝未验签放行）", "Receipt cryptographic signature verification failed (fail-closed)")),
          { checks: list },
        );
      }
      return list;
    }, c => tr(`${c.filter(x => x.ok).length}/4 项验真通过`, `${c.filter(x => x.ok).length}/4 checks passed`));

    onStep("settle", {
      status: "done",
      detail: autoConfirm
        ? tr("四项验真通过 · 已计入 90/5/5 清分台账（企业版直付通自动分账）；未用部分支持收银台原路退回（AI Pay 协议单由商户后台处理）", "4 checks passed · 90/5/5 settlement ledger recorded (enterprise split auto-routed); unused units support cashier refund (AI Pay manual)")
        : tr("待确认收货（可在担保凭证页确认或发起退款挑战）", "Awaiting confirmation on the escrow voucher page"),
    });

    let bill: Bill | undefined;
    if (orderId !== undefined) {
      const o = await read<any>("getOrder", [orderId]).catch(() => null);
      if (o) {
        const charged = o.unitsUsed ? (BigInt(o.amount) * BigInt(o.unitsUsed)) / BigInt(o.units) : BigInt(o.amount);
        bill = {
          units: Number(o.units),
          unitsUsed: Number(o.unitsUsed || o.units),
          escrow: BigInt(o.amount),
          charged,
          refunded: BigInt(o.amount) - charged,
          asset: o.settleAsset || CNY_ASSET,
          settled: Boolean(delivered.alipay?.finalized || delivered.alipay?.settled || Number(o.status) === 4),
        };
      }
    }
    if (!bill && quoted.alipay?.amountFen) {
      const escrow = BigInt(quoted.alipay.amountFen) * 10_000n;
      const charged = delivered.alipay?.chargedFen !== undefined && delivered.alipay?.chargedFen !== null ? BigInt(delivered.alipay.chargedFen) * 10_000n : escrow;
      bill = {
        units: effectiveUnits,
        unitsUsed: Number(delivered.unitsUsed || effectiveUnits),
        escrow,
        charged,
        refunded: escrow > charged ? escrow - charged : 0n,
        asset: quoted.quote?.settleAsset ?? CNY_ASSET,
        settled: Boolean(delivered.alipay?.finalized ?? true),
      };
    }
    if (bill) {
      const refundItems = Array.isArray(delivered.alipay?.refunds)
        ? delivered.alipay.refunds
        : delivered.alipay?.refund
          ? [delivered.alipay.refund]
          : [];
      let refundStatus: RefundDisplayStatus = "none";
      if (bill.refunded > 0n) {
        if (!bill.settled) {
          refundStatus = "pending_settle";
        } else if (refundItems.some((rf: any) => rf?.status === "PENDING_MANUAL" || rf?.pendingManual)) {
          refundStatus = "pending_manual";
        } else if (refundItems.some((rf: any) => rf?.fallbackCredit)) {
          refundStatus = "fallback_credit";
        } else if (refundItems.some((rf: any) => rf?.status === "REFUNDED" || rf?.status === "SUCCESS" || rf?.ok === true)) {
          refundStatus = "completed";
        } else {
          refundStatus = "ledger_only";
        }
      }
      bill.refundStatus = refundStatus;
    }
    return { orderId, result: delivered.result, checks, quote: quoted.quote, bill, signedBy, pendingSettle: autoConfirm, alipayOutTradeNo: paid.outTradeNo, alipayTradeNo: paid.tradeNo };
  } catch (error: any) {
    return {
      error: error.message,
      checks: error.checks,
      ...(error.refundOutcome && { refundOutcome: error.refundOutcome }),
      ...(activeResume && {
        alipayOutTradeNo: activeResume.paid.outTradeNo,
        alipayTradeNo: activeResume.paid.tradeNo,
        paidResume: activeResume,
      }),
    };
  }
}
