// Buyer-side client: pays a gateway HTTP 402 quote (either via Alipay HTTP 402 trade or
// owner-authorized Alipay Pre-Auth Mandate), retries with payment proof/order id, and verifies
// the seller's Ed25519 delivery receipt.
import { deserializeReceipt, hashPayload, receiptDomain, taskAuthMessage, verifyReceipt } from "../trust/receipt.mjs";

async function post(url, body, headers = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/**
 * A hosted agent answered 202: follow the task until it ends, then collect the result with an
 * Ed25519 signature (or secret taskToken) from the buyer. `signal` aborting cancels (→ refund).
 */
export async function awaitTask({ gatewayUrl, orderId, ledgerId, account, taskToken = null, onProgress = () => {}, signal, pollMs = 700 }) {
  const base = `${gatewayUrl.replace(/\/$/, "")}/tasks/${orderId}`;
  const signature = account ? await account.signMessage({ message: taskAuthMessage(ledgerId, orderId) }) : null;
  const authBody = { ...(signature && { signature }), ...(taskToken && { taskToken }) };
  const authHeaders = taskToken ? { "x-task-token": taskToken } : {};
  let cancelled = false;
  for (;;) {
    if (signal?.aborted && !cancelled) {
      cancelled = true;
      await post(`${base}/cancel`, authBody, authHeaders);
    }
    const res = await fetch(base);
    const task = await res.json();
    if (!res.ok) throw new Error(`task ${orderId}: ${task.error ?? res.status}`);
    onProgress(task);
    if (task.status !== "running") break;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  return post(`${base}/result`, authBody, authHeaders);
}

/**
 * @param {object} p
 * @param {string} p.gatewayUrl
 * @param {string} p.listingId
 * @param {string|bigint} p.buyerAgentId
 * @param {any} p.input
 * @param {number} [p.units]
 * @param {string} [p.nonce]
 * @param {{ ledger: object, account: object }} [p.wallet]   Ed25519 account + ledger client
 * @param {object} [p.ledger]                                ledger client (shorthand when not using wallet)
 * @param {object} [p.account]                               Ed25519 signer account
 * @param {"mandate"|"alipay-mock"} [p.payMode]              "mandate" (default pre-auth card) or "alipay-mock" (full Alipay trade binding in mock mode)
 * @param {string} [p.paymentProof]                          optional Alipay AI Pay Payment-Proof header
 * @param {string} [p.alipayTrade]                           optional paid Alipay outTradeNo
 * @param {(quote) => boolean|Promise<boolean>} [p.approveQuote]
 * @param {bigint} [p.demandId]
 * @param {(task) => void} [p.onProgress]
 * @param {(orderId: bigint) => void} [p.onOrder]
 * @param {AbortSignal} [p.signal]
 * @param {object} [p.secrets]
 */
export async function payAndInvoke({
  gatewayUrl,
  listingId,
  buyerAgentId,
  input,
  units,
  nonce,
  wallet,
  ledger: ledgerArg,
  account: accountArg,
  payMode = "mandate",
  paymentProof = null,
  alipayTrade = null,
  approveQuote,
  demandId,
  onProgress,
  onOrder,
  signal,
  secrets,
}) {
  const ledger = ledgerArg ?? wallet?.ledger;
  const account = accountArg ?? wallet?.account;
  const base = gatewayUrl.replace(/\/$/, "");
  const url = `${base}/invoke/${encodeURIComponent(listingId)}`;
  const body = { buyerAgentId: String(buyerAgentId), input, units, nonce };
  const first = await post(url, body);
  if (first.status !== 402) throw new Error(`expected 402 quote, got ${first.status}: ${JSON.stringify(first.body)}`);
  const { quote } = first.body;
  if (approveQuote && !(await approveQuote(quote))) return { declined: true, quote };

  const txs = [];
  let orderId = null;
  let payHeaders = {};
  let outTradeNo = alipayTrade ?? null;

  if (paymentProof) {
    payHeaders = { "Payment-Proof": String(paymentProof) };
  } else if (outTradeNo) {
    payHeaders = { "X-Alipay-Trade": String(outTradeNo) };
  } else if (payMode === "alipay-mock" && quote.alipay?.outTradeNo && quote.alipay?.mode === "mock") {
    outTradeNo = quote.alipay.outTradeNo;
    const confirmed = await post(`${base}/payments/alipay/sandbox-confirm`, { outTradeNo });
    if (confirmed.status !== 200 || !confirmed.body?.ok) {
      throw new Error(`Alipay mock confirmation failed: ${confirmed.body?.reason || confirmed.status}`);
    }
    payHeaders = { "X-Alipay-Trade": outTradeNo };
  } else {
    if (!ledger || !account) throw new Error("payAndInvoke requires ledger + account (or Payment-Proof / X-Alipay-Trade)");
    const a = quote.pay.args;
    const created = await ledger.write(account, "createOrder", [
      BigInt(a.listingId),
      BigInt(a.buyerAgentId),
      BigInt(demandId ?? a.demandId ?? 0),
      a.units,
      a.requestHash,
      BigInt(a.fulfillmentSeconds),
      BigInt(a.reviewSeconds),
    ]);
    orderId = BigInt(created.result);
    txs.push({ functionName: "createOrder", hash: created.txHash });
    onOrder?.(orderId);
    payHeaders = { "x-payment-order": orderId.toString() };
  }

  let second = await post(url, secrets ? { ...body, secrets } : body, payHeaders);
  if (orderId === null && second.body?.orderId) {
    orderId = BigInt(second.body.orderId);
    onOrder?.(orderId);
  }
  const ledgerId = quote.pay?.ledgerId ?? ledger?.ledgerId;
  if (second.status === 202) {
    second = await awaitTask({
      gatewayUrl,
      orderId: orderId ?? BigInt(second.body.orderId),
      ledgerId,
      account,
      taskToken: second.body.taskToken ?? null,
      onProgress,
      signal,
    });
  }
  if (second.status !== 200) {
    return { orderId, outTradeNo, quote, txs, failed: true, status: second.status, ...second.body };
  }

  const finalOrderId = orderId ?? BigInt(second.body.orderId);
  const listing = await ledger.getListing(BigInt(quote.pay.args.listingId));
  const domain = receiptDomain({ ledgerId });
  const executor = await ledger.getExecutor(BigInt(quote.pay.args.listingId)).catch(() => null);
  const verification = await verifyReceipt(
    domain,
    deserializeReceipt(second.body.receipt),
    second.body.signature,
    [listing.provider, executor],
    {
      orderId: finalOrderId,
      fingerprint: listing.fingerprint,
      requestHash: quote.pay.args.requestHash,
      outputHash: hashPayload(second.body.result),
    },
  );
  return { orderId: finalOrderId, outTradeNo, quote, txs, ...second.body, verified: verification.ok, verification };
}
