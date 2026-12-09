// End-to-end on the local Alipay Escrow Ledger: ledger + gateway HTTP server + buyer client.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createInternalBuyer } from "../../stack/services.mjs";
import { base64UrlDecode, base64UrlEncode } from "../alipay/aipay.mjs";
import { createAlipayRail } from "../alipay/index.mjs";
import { AGENT_IDS, createLocalLedger } from "../ledger/client.mjs";
import { CNY_ASSET, accountFromKey, generateSecretKey, sha256Hex } from "../ledger/crypto.mjs";
import { ORDER_STATUS } from "../ledger/types.mjs";
import { budgetCreditAuthMessage, requestHashFor, taskAuthMessage } from "../trust/receipt.mjs";
import { createLedgerAdapter } from "./ledger-adapter.mjs";
import { createGateway, startServer } from "./gateway.mjs";
import { payAndInvoke } from "./client.mjs";
import { createProviders } from "../providers/index.mjs";

const CATALOG = [
  { id: "wordlink-inference", name: "WordLink 1.5B Inference", assetType: "Model", pricingModel: "PerCall", provider: "echo", local: { priceUnits: 2000, stakeUnits: 1_000_000 } },
  { id: "gpu-minute", name: "GPU minute", assetType: "Compute", pricingModel: "PerMinute", provider: "meter", local: { priceUnits: 100, delivery: "Async" } },
  { id: "pose-session", name: "RTMPose pose session", assetType: "Physical", pricingModel: "PerCall", provider: "rtmpose", local: { priceUnits: 1000, delivery: "Async" } },
  { id: "flaky-skill", name: "Flaky skill", assetType: "Skill", pricingModel: "PerCall", provider: "broken", local: { priceUnits: 500 } },
  { id: "not-listed", name: "Not in ledger", assetType: "Data", pricingModel: "PerCall", provider: "echo" },
];

let stack, server, base, wallet;
let echoCalls = 0;
const status = async orderId => ORDER_STATUS[Number((await stack.client.getOrder(BigInt(orderId))).status)];
const pending = (who, asset = CNY_ASSET) => stack.client.read("pendingWithdrawal", [who, asset]);
const exWrite = (account, fn, args) => stack.client.write(account, fn, args);

before(async () => {
  stack = createLocalLedger({ listings: CATALOG });
  const chain = createLedgerAdapter(stack.client);
  const listings = CATALOG.map(entry => stack.listings.find(l => l.id === entry.id) || entry);
  const providers = {
    echo: async input => { echoCalls += 1; return { result: { echo: input }, unitsUsed: 1 }; },
    meter: async () => ({ result: { minutesRun: 3 }, unitsUsed: 3 }),
    broken: async () => { throw new Error("model server down"); },
    rtmpose: createProviders().rtmpose,
  };
  const signers = { [stack.accounts.provider.accountId]: stack.accounts.provider };
  server = await startServer(createGateway({ listings, chain, ledgerEngine: stack.engine, providers, signers }), 0);
  base = `http://127.0.0.1:${server.address().port}`;
  wallet = { ledger: stack.client, account: stack.accounts.operator };
});
after(async () => {
  server?.close();
  await stack?.stop();
});

test("catalog merges ledger price, stake and reputation", async () => {
  const catalog = await (await fetch(`${base}/listings`)).json();
  const wordlink = catalog.listings.find(l => l.id === "wordlink-inference");
  assert.equal(wordlink.price, "2000");
  assert.equal(wordlink.assetType, "Model");
  assert.equal(wordlink.stake, "1000000");
  assert.equal(wordlink.currency, "CNY");
  assert.equal(catalog.listings.find(l => l.id === "not-listed").ledgerListingId, null);
});

test("agent pays the 402 quote, gateway delivers with a verified Ed25519 receipt, agent confirms → 90/5/5", async () => {
  const out = await payAndInvoke({ gatewayUrl: base, listingId: "wordlink-inference", buyerAgentId: AGENT_IDS.buyer, input: { word: "ubiquitous" }, wallet });
  assert.equal(out.quote.amount, "2000");
  assert.equal(out.quote.currency, "CNY");
  assert.deepEqual(out.result, { echo: { word: "ubiquitous" } });
  assert.equal(out.verified, true, JSON.stringify(out.verification));
  assert.match(out.deliveryTx, /^0x[0-9a-f]{64}$/);
  assert.equal(await status(out.orderId), "Delivered");

  await exWrite(stack.accounts.operator, "confirmDelivery", [out.orderId]);
  assert.equal(await status(out.orderId), "Settled");
  assert.equal(await pending(stack.accounts.provider.accountId), 1800n);

  const replay = await (await fetch(`${base}/invoke/wordlink-inference`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-payment-order": out.orderId.toString() },
    body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input: { word: "ubiquitous" }, units: 1 }),
  })).json();
  assert.equal(replay.idempotentReplay, true);
  assert.equal(echoCalls, 1, "provider ran exactly once for the order");
});

test("the same question can be bought again with a new nonce; an unknown order id is refused", async () => {
  const first = await payAndInvoke({ gatewayUrl: base, listingId: "wordlink-inference", buyerAgentId: AGENT_IDS.buyer, input: { word: "candid" }, nonce: "1", wallet });
  const second = await payAndInvoke({ gatewayUrl: base, listingId: "wordlink-inference", buyerAgentId: AGENT_IDS.buyer, input: { word: "candid" }, nonce: "2", wallet });
  assert.equal(first.verified && second.verified, true);
  assert.notEqual(first.orderId, second.orderId);
  const res = await fetch(`${base}/invoke/wordlink-inference`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-payment-order": "999999" },
    body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input: { word: "candid" } }),
  });
  assert.equal(res.status, 500);
});

test("per-minute compute: gateway accepts, meters 3 of 5 minutes, unused minutes refund on settlement", async () => {
  const before = await pending(stack.accounts.operator.accountId);
  const out = await payAndInvoke({ gatewayUrl: base, listingId: "gpu-minute", buyerAgentId: AGENT_IDS.buyer, input: { job: "fine-tune" }, units: 5, wallet });
  assert.equal(out.verified, true);
  assert.equal(out.unitsUsed, 3);
  await exWrite(stack.accounts.operator, "confirmDelivery", [out.orderId]);
  assert.equal(await pending(stack.accounts.operator.accountId), before + 200n);
});

test("demo sellers meter from the input but never past the escrow: 12 reps on 1 paid → charged 1, not refused", async () => {
  const input = { exercise: "squat", reps: 12 };
  const short = await payAndInvoke({ gatewayUrl: base, listingId: "pose-session", buyerAgentId: AGENT_IDS.buyer, input, units: 1, nonce: "short", wallet });
  assert.equal(short.failed, undefined, short.message);
  assert.equal(short.verified, true);
  assert.equal(short.unitsUsed, 1);
  assert.equal(short.result.verifiedReps, 12, "the session still reports what it counted");
  assert.equal(await status(short.orderId), "Delivered");
  const full = await payAndInvoke({ gatewayUrl: base, listingId: "pose-session", buyerAgentId: AGENT_IDS.buyer, input, units: 12, nonce: "full", wallet });
  assert.equal(full.unitsUsed, 12);
  const gpu = createProviders()["gpu-node"];
  assert.deepEqual(await gpu({ job: "fine-tune", minutes: 3 }, { units: 1 }), { result: { stub: true, minutesRun: 1 }, unitsUsed: 1 });
  assert.deepEqual(await gpu({ job: "fine-tune", minutes: 3 }, { units: 5 }), { result: { stub: true, minutesRun: 3 }, unitsUsed: 3 });
});

test("provider failure → gateway rejects the order in the ledger → buyer refunded", async () => {
  const before = await pending(stack.accounts.operator.accountId);
  const out = await payAndInvoke({ gatewayUrl: base, listingId: "flaky-skill", buyerAgentId: AGENT_IDS.buyer, input: {}, wallet });
  assert.equal(out.failed, true);
  assert.equal(out.status, 502);
  assert.equal(out.refunded, true);
  assert.equal(await status(out.orderId), "Rejected");
  assert.equal(await pending(stack.accounts.operator.accountId), before + 500n);
});

test("a paid order cannot be redeemed for a different request", async () => {
  const quoteRes = await fetch(`${base}/invoke/wordlink-inference`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input: { word: "A" }, nonce: "m1" }) });
  const { quote } = await quoteRes.json();
  const a = quote.pay.args;
  const { result: orderId } = await exWrite(stack.accounts.operator, "createOrder", [BigInt(a.listingId), AGENT_IDS.buyer, 0n, 1, a.requestHash, BigInt(a.fulfillmentSeconds), BigInt(a.reviewSeconds)]);
  const res = await fetch(`${base}/invoke/wordlink-inference`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-payment-order": orderId.toString() },
    body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input: { word: "B" }, nonce: "m1" }),
  });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, "request_hash_mismatch");
});

test("listing that is not in the ledger yet → 503; unknown → 404", async () => {
  const notListed = await fetch(`${base}/invoke/not-listed`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer) }) });
  assert.equal(notListed.status, 503);
  const unknown = await fetch(`${base}/invoke/nope`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer) }) });
  assert.equal(unknown.status, 404);
});

test("fulfil delivery failure (e.g. Expired) catches error, rejects order, and refunds buyer", async () => {
  const { quote } = await (await fetch(`${base}/invoke/wordlink-inference`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input: { word: "expire-deliver" }, nonce: "exp1" }),
  })).json();
  const p = quote.pay.args;
  const before = await pending(stack.accounts.operator.accountId);
  const { result: orderId } = await exWrite(stack.accounts.operator, "createOrder", [
    BigInt(p.listingId), AGENT_IDS.buyer, 0n, 1, p.requestHash, 30n, 10n,
  ]);
  const slowOrderServer = await startServer(createGateway({
    listings: CATALOG.map(entry => stack.listings.find(l => l.id === entry.id) || entry),
    chain: createLedgerAdapter(stack.client),
    ledgerEngine: stack.engine,
    providers: {
      echo: async input => {
        stack.engine.advanceTime(60);
        return { result: { echo: input }, unitsUsed: 1 };
      },
    },
    signers: { [stack.accounts.provider.accountId]: stack.accounts.provider },
  }), 0);
  try {
    const slowBase = `http://127.0.0.1:${slowOrderServer.address().port}`;
    const res = await fetch(`${slowBase}/invoke/wordlink-inference`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-payment-order": orderId.toString() },
      body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input: { word: "expire-deliver" }, nonce: "exp1" }),
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error, "provider_failed");
    assert.equal(body.refunded, true);
    assert.equal(body.ledgerRejected, true);
    assert.equal(await status(orderId), "Rejected");
    assert.equal(await pending(stack.accounts.operator.accountId), before + 2000n);
  } finally {
    slowOrderServer.close();
  }
});

test("confirmFulfillment failure returns 502 retryable without saving pending settlement or crediting seller; retry settles/credits", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const localCatalog = [
    { id: "wordlink-inference", name: "WordLink", assetType: "Model", pricingModel: "PerCall", provider: "echo", alipay: { priceFen: 100, stakeFen: 1000 }, local: { priceUnits: 1_000_000, stakeUnits: 10_000_000 } },
  ];
  const localStack = createLocalLedger({ listings: localCatalog });
  const chain = createLedgerAdapter(localStack.client);
  const providerAcct = localStack.accounts.provider;

  let issuedOutTradeNo = null;
  let confirmCalls = 0;
  let execCalls = 0;
  const aipaySdk = {
    async exec(method, params) {
      if (method === "alipay.aipay.agent.payment.precreate") {
        return { code: "10000", outTradeNo: params.bizContent.outTradeNo, amtPrePayId: `PP_${params.bizContent.outTradeNo}`, amtPaymentLink: `https://aipay.alipay.com/${params.bizContent.outTradeNo}` };
      }
      if (method === "alipay.aipay.agent.payment.verify") {
        return {
          alipay_aipay_agent_payment_verify_response: {
            code: "10000",
            active: true,
            trade_no: params.bizContent.tradeNo || "TR_CONFIRM_GATE_1",
            out_trade_no: issuedOutTradeNo,
            amount: "1.00",
            buyer_id: "2088102100007777",
          },
        };
      }
      if (method === "alipay.aipay.agent.fulfillment.confirm") {
        confirmCalls += 1;
        if (confirmCalls === 1 || confirmCalls === 3) {
          return { alipay_aipay_agent_fulfillment_confirm_response: { code: "40004", sub_code: "ACQ.SYSTEM_ERROR", sub_msg: "transient failure" } };
        }
        return { alipay_aipay_agent_fulfillment_confirm_response: { code: "10000", trade_no: params.bizContent.trade_no } };
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const rail = createAlipayRail({
    env: {
      ALIPAY_MODE: "aipay",
      ALIPAY_AIPAY_APP_ID: "2021000122000001",
      ALIPAY_AIPAY_PRIVATE_KEY: privateKey,
      ALIPAY_AIPAY_PUBLIC_KEY: publicKey,
      ALIPAY_AIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
    },
    aipaySdk,
  });

  // Part 1: Real ledger order (with internalBuyer) -> 502 must NOT save pendingSettlement or credit seller; retry 200 saves pendingSettlement & alipay receipt
  const internalBuyer = createInternalBuyer({
    ledger: localStack.client,
    engine: localStack.engine,
    account: localStack.accounts.buyerOwner,
    buyerAgentId: AGENT_IDS.buyer,
  });
  const srv1 = await startServer(createGateway({
    listings: localStack.listings,
    chain,
    ledgerEngine: localStack.engine,
    providers: { echo: async input => { execCalls += 1; return { result: { ok: input }, unitsUsed: 1 }; } },
    signers: { [providerAcct.accountId]: providerAcct },
    alipay: rail,
    internalBuyer,
  }), 0, "127.0.0.1");

  // Part 2: Synthetic order (without internalBuyer -> finalizeNow = true) -> 502 must NOT credit seller; retry 200 immediately credits seller
  const srv2 = await startServer(createGateway({
    listings: localStack.listings,
    chain,
    ledgerEngine: localStack.engine,
    providers: { echo: async input => { execCalls += 1; return { result: { ok: input }, unitsUsed: 1 }; } },
    signers: { [providerAcct.accountId]: providerAcct },
    alipay: rail,
  }), 0, "127.0.0.1");

  try {
    // Part 1: ledger-backed order
    const base1 = `http://127.0.0.1:${srv1.address().port}`;
    const body1Req = { buyerAgentId: String(AGENT_IDS.buyer), input: { step: "ledger-gate" }, nonce: "cg1" };
    const r402 = await fetch(`${base1}/invoke/wordlink-inference`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body1Req) });
    assert.equal(r402.status, 402);
    issuedOutTradeNo = JSON.parse(base64UrlDecode(r402.headers.get("payment-needed"))).protocol.out_trade_no;
    const proof1 = base64UrlEncode({ protocol: { trade_no: "TR_CONFIRM_GATE_1", payment_proof: "SIG_CG_1" } });

    const rFail1 = await fetch(`${base1}/invoke/wordlink-inference`, { method: "POST", headers: { "content-type": "application/json", "Payment-Proof": proof1 }, body: JSON.stringify(body1Req) });
    assert.equal(rFail1.status, 502);
    const failJson1 = await rFail1.json();
    assert.equal(failJson1.error, "fulfillment_confirm_failed");
    assert.equal(failJson1.retryable, true);
    assert.match(failJson1.taskToken, /^[0-9a-f]{48}$/);
    assert.deepEqual(rail.listPendingSettlements(), []);
    assert.equal(rail.getSellerBalance(providerAcct.accountId), 0);
    assert.equal(rail.getOrderPayment(failJson1.orderId).settledAt, null);

    const rOk1 = await fetch(`${base1}/invoke/wordlink-inference`, { method: "POST", headers: { "content-type": "application/json", "Payment-Proof": proof1 }, body: JSON.stringify(body1Req) });
    assert.equal(rOk1.status, 200);
    const okJson1 = await rOk1.json();
    assert.equal(okJson1.fulfillment_confirmed, true);
    assert.equal(execCalls, 1);
    assert.ok(okJson1.alipay);
    assert.equal(rail.listPendingSettlements().some(p => p.orderId === failJson1.orderId), true);

    // Part 2: synthetic instant-finalize order
    const base2 = `http://127.0.0.1:${srv2.address().port}`;
    const body2Req = { buyerAgentId: String(AGENT_IDS.buyer), input: { step: "synth-gate" }, nonce: "cg2" };
    const r402Synth = await fetch(`${base2}/invoke/wordlink-inference`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body2Req) });
    assert.equal(r402Synth.status, 402);
    issuedOutTradeNo = JSON.parse(base64UrlDecode(r402Synth.headers.get("payment-needed"))).protocol.out_trade_no;
    const proof2 = base64UrlEncode({ protocol: { trade_no: "TR_CONFIRM_GATE_2", payment_proof: "SIG_CG_2" } });

    const rFail2 = await fetch(`${base2}/invoke/wordlink-inference`, { method: "POST", headers: { "content-type": "application/json", "Payment-Proof": proof2 }, body: JSON.stringify(body2Req) });
    assert.equal(rFail2.status, 502);
    const failJson2 = await rFail2.json();
    assert.equal(failJson2.retryable, true);
    assert.equal(rail.getSellerBalance(providerAcct.accountId), 0);

    const rOk2 = await fetch(`${base2}/invoke/wordlink-inference`, { method: "POST", headers: { "content-type": "application/json", "Payment-Proof": proof2 }, body: JSON.stringify(body2Req) });
    assert.equal(rOk2.status, 200);
    const okJson2 = await rOk2.json();
    assert.equal(okJson2.fulfillment_confirmed, true);
    assert.equal(execCalls, 2);
    assert.equal(rail.getSellerBalance(providerAcct.accountId), 90); // 90/5/5 split on ¥1.00 (100 fen)
  } finally {
    srv1.close();
    srv2.close();
    await localStack.stop();
  }
});

test("startup recoverPendingSettlements finalizes a persisted Settled order after gateway restart", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "agentland-gw-recover-"));
  const ledgerFile = path.join(tmpDir, "ledger.json");
  const alipayFile = path.join(tmpDir, "alipay.json");
  const localCatalog = [
    { id: "wordlink-inference", name: "WordLink", assetType: "Model", pricingModel: "PerCall", provider: "echo", alipay: { priceFen: 100, stakeFen: 1000 }, local: { priceUnits: 1_000_000, stakeUnits: 10_000_000 } },
  ];
  try {
    // Run 1: create order, deliver, confirmDelivery (-> Settled on ledger), persist pendingSettlement WITHOUT finalizing Alipay seller balance
    const stack1 = createLocalLedger({ listings: localCatalog, stateFile: ledgerFile });
    const rail1 = createAlipayRail({ env: {}, stateFile: alipayFile });
    const providerAcct = stack1.accounts.provider;
    const reqHash = requestHashFor("wordlink-inference", String(AGENT_IDS.buyer), { prompt: "restart-settle" }, "rs1");
    const checkout = await rail1.createCheckout({ kind: "order", amountFen: 100, subject: "Restart Settle", meta: { listingId: "wordlink-inference", requestHash: reqHash, units: 1 } });
    await rail1.confirmMockTrade(checkout.outTradeNo);

    const { result: orderId } = await stack1.client.write(stack1.accounts.operator, "createOrder", [
      BigInt(stack1.listings[0].ledgerListingId), AGENT_IDS.buyer, 0n, 1, reqHash, 600n, 120n,
    ]);
    const srv1 = await startServer(createGateway({
      listings: stack1.listings,
      chain: createLedgerAdapter(stack1.client),
      ledgerEngine: stack1.engine,
      providers: { echo: async input => ({ result: { echo: input }, unitsUsed: 1 }) },
      signers: { [providerAcct.accountId]: providerAcct },
    }), 0, "127.0.0.1");
    try {
      const rDeliv = await fetch(`http://127.0.0.1:${srv1.address().port}/invoke/wordlink-inference`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-payment-order": orderId.toString() },
        body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input: { prompt: "restart-settle" }, nonce: "rs1" }),
      });
      assert.equal(rDeliv.status, 200);
    } finally {
      srv1.close();
    }
    await stack1.client.write(stack1.accounts.operator, "confirmDelivery", [orderId]);
    assert.equal(ORDER_STATUS[Number((await stack1.client.getOrder(orderId)).status)], "Settled");

    await rail1.bindOrder(checkout.outTradeNo, orderId.toString(), { listingId: "wordlink-inference", units: 1, amountFen: 100, sellerAddress: providerAcct.accountId });
    await rail1.confirmFulfillment({ outTradeNo: checkout.outTradeNo, cachedDelivery: { ok: true } });
    await rail1.savePendingSettlement(orderId.toString(), {
      units: 1,
      unitsUsed: 1,
      amountFen: 100,
      sellerAddress: providerAcct.accountId,
      soloSeller: false,
    });
    assert.equal(rail1.getSellerBalance(providerAcct.accountId), 0);
    assert.equal(rail1.listPendingSettlements().length, 1);

    // Run 2: restart both ledger and Alipay rail + boot a fresh gateway -> startup recovery finalizes Settled order & clears pendingSettlements
    const stack2 = createLocalLedger({ listings: localCatalog, stateFile: ledgerFile });
    const rail2 = createAlipayRail({ env: {}, stateFile: alipayFile });
    createGateway({
      listings: stack2.listings,
      chain: createLedgerAdapter(stack2.client),
      ledgerEngine: stack2.engine,
      providers: {},
      signers: { [providerAcct.accountId]: providerAcct },
      alipay: rail2,
    });

    const deadline = Date.now() + 2000;
    while (rail2.listPendingSettlements().length > 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.deepEqual(rail2.listPendingSettlements(), []);
    assert.equal(rail2.getSellerBalance(providerAcct.accountId), 90);
    assert.equal(rail2.getOrderPayment(orderId.toString()).finalized, true);
    assert.equal(rail2.getOrderPayment(orderId.toString()).sellerCredited, true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("POST /payments/alipay/budget-credit recovers a PENDING reservation when Transfer event with memo already exists", async () => {
  const localCatalog = [
    { id: "wordlink-inference", name: "WordLink", assetType: "Model", pricingModel: "PerCall", provider: "echo", alipay: { priceFen: 100, stakeFen: 1000 }, local: { priceUnits: 1_000_000, stakeUnits: 10_000_000 } },
  ];
  let clock = 1_765_000_000_000;
  const localStack = createLocalLedger({ listings: localCatalog });
  const rail = createAlipayRail({ env: {}, now: () => clock });
  const buyerOwner = localStack.accounts.buyerOwner;
  const operator = localStack.accounts.operator;

  const transferCalls = [];
  const srv = await startServer(createGateway({
    listings: localStack.listings,
    chain: createLedgerAdapter(localStack.client),
    ledgerEngine: localStack.engine,
    providers: {},
    signers: { [localStack.accounts.provider.accountId]: localStack.accounts.provider },
    alipay: rail,
    internalBuyer: {
      async transferFunds({ to, amount, memo }) {
        transferCalls.push({ to, amount, memo });
        const out = localStack.engine.transfer(buyerOwner.accountId, to, amount, memo);
        return { tx: out.txHash };
      },
    },
    connect: { settleAsset: CNY_ASSET },
    now: () => clock,
  }), 0, "127.0.0.1");

  try {
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    // Case 1: PENDING reservation with existing ledger Transfer(memo: "budget-credit:<outTradeNo>") recovers without double-transfer
    const bc = await rail.createCheckout({
      kind: "budget",
      amountFen: 200,
      subject: "Crash Recovery Topup",
      meta: { agentId: String(AGENT_IDS.buyer), operator: operator.accountId },
    });
    await rail.confirmMockTrade(bc.outTradeNo);
    await rail.reserveBudgetCredit(bc.outTradeNo, {
      agentId: String(AGENT_IDS.buyer),
      operator: operator.accountId,
      owner: buyerOwner.accountId,
      paidFen: 200,
    });
    const { txHash } = localStack.engine.transfer(buyerOwner.accountId, operator.accountId, 2_000_000n, `budget-credit:${bc.outTradeNo}`);
    const sig = await buyerOwner.signMessage({ message: budgetCreditAuthMessage(localStack.engine.ledgerId, bc.outTradeNo, operator.accountId) });

    const res = await fetch(`${baseUrl}/payments/alipay/budget-credit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outTradeNo: bc.outTradeNo, agentId: String(AGENT_IDS.buyer), operator: operator.accountId, signature: sig }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.idempotent, true);
    assert.equal(body.recovered, true);
    assert.equal(body.status, "COMPLETED");
    assert.equal(body.tx, txHash);
    assert.equal(transferCalls.length, 0);
    assert.equal(rail.getBudgetCredit(bc.outTradeNo).status, "COMPLETED");

    // Case 2: Stale PENDING (>15_000ms) with no matching Transfer retries in place with the same memo
    const bcStale = await rail.createCheckout({
      kind: "budget",
      amountFen: 150,
      subject: "Stale Pending Topup",
      meta: { agentId: String(AGENT_IDS.buyer), operator: operator.accountId },
    });
    await rail.confirmMockTrade(bcStale.outTradeNo);
    await rail.reserveBudgetCredit(bcStale.outTradeNo, {
      agentId: String(AGENT_IDS.buyer),
      operator: operator.accountId,
      owner: buyerOwner.accountId,
      paidFen: 150,
    });
    clock += 16_000;
    const staleSig = await buyerOwner.signMessage({ message: budgetCreditAuthMessage(localStack.engine.ledgerId, bcStale.outTradeNo, operator.accountId) });
    const staleRes = await fetch(`${baseUrl}/payments/alipay/budget-credit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outTradeNo: bcStale.outTradeNo, agentId: String(AGENT_IDS.buyer), operator: operator.accountId, signature: staleSig }),
    });
    assert.equal(staleRes.status, 200);
    const staleBody = await staleRes.json();
    assert.equal(staleBody.ok, true);
    assert.equal(staleBody.status, "COMPLETED");
    assert.equal(transferCalls.length, 1);
    assert.equal(transferCalls[0].memo, `budget-credit:${bcStale.outTradeNo}`);
  } finally {
    srv.close();
    await localStack.stop();
  }
});

async function gatewayUnderTest(t, options) {
  const server = await startServer(createGateway(options), 0, "127.0.0.1");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    get: route => fetch(`${base}${route}`),
    post: (route, body, headers = {}) => fetch(`${base}${route}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    }),
  };
}

async function waitForHostedTask(get, orderId) {
  const deadline = Date.now() + 2000;
  let task;
  do {
    task = await (await get(`/tasks/${orderId}`)).json();
    if (task.status === "running") await new Promise(resolve => setTimeout(resolve, 10));
  } while (task.status === "running" && Date.now() < deadline);
  return task;
}

test("repeat invoke of running and completed hosted tasks returns 202 and requires authorized collection", async t => {
  const listing = { ...stack.listings[0], custom: { kind: "agent", defaultUnits: 1, pack: { references: [], scripts: [] } } };
  const rail = createAlipayRail({ env: {} });
  let runs = 0;
  const finishRun = Promise.withResolvers();
  t.after(() => finishRun.resolve());
  const { get, post } = await gatewayUnderTest(t, {
    listings: [listing], chain: createLedgerAdapter(stack.client), providers: {},
    signers: { [stack.accounts.provider.accountId]: stack.accounts.provider },
    runner: { async run() { runs++; await finishRun.promise; return { result: { text: "private result" }, unitsUsed: 1 }; } },
    alipay: rail,
  });
  const route = `/invoke/${listing.id}`;
  const request = { buyerAgentId: String(AGENT_IDS.buyer), input: { task: "check" } };
  const quote = await post(route, request);
  assert.equal(quote.status, 402);
  const { outTradeNo } = (await quote.json()).quote.alipay;
  await rail.confirmMockTrade(outTradeNo);
  const headers = { "x-alipay-trade": outTradeNo };
  const started = await post(route, request, headers);
  assert.equal(started.status, 202);
  const { orderId, taskToken } = await started.json();
  const taskRoute = `/tasks/${orderId}`;
  const running = await post(route, request, headers);
  assert.equal(running.status, 202);
  const runningBody = await running.json();
  assert.equal(runningBody.orderId, orderId);
  assert.equal(runningBody.collectRequired, true);
  assert.equal(runningBody.task.status, "running");
  assert.equal(runningBody.taskToken, undefined);
  finishRun.resolve();
  const task = await waitForHostedTask(get, orderId);
  assert.equal(task.status, "completed");

  const resumed = await post(route, request, headers);
  assert.equal(resumed.status, 202);
  const body = await resumed.json();
  assert.equal(body.collectRequired, true);
  assert.equal(body.task.status, "completed");
  assert.equal(body.taskToken, undefined);
  assert.equal(body.result, undefined);
  assert.equal((await post(`${taskRoute}/result`, {})).status, 403);
  const collected = await post(`${taskRoute}/result`, {}, { "x-task-token": taskToken });
  assert.equal(collected.status, 200);
  assert.deepEqual((await collected.json()).result, { text: "private result" });
  assert.equal(runs, 1);
});

test("failed and refunded hosted orders replay through authorized collection and report the refund after restart", async t => {
  const listing = { ...stack.listings[0], custom: { kind: "agent", defaultUnits: 1, pack: { references: [], scripts: [] } } };
  const rail = createAlipayRail({ env: {} });
  const seller = stack.accounts.provider;
  let runs = 0;
  const options = {
    listings: [listing], chain: createLedgerAdapter(stack.client), providers: {},
    signers: { [seller.accountId]: seller }, alipay: rail,
    runner: { async run() { runs++; throw new Error("worker unavailable"); } },
  };
  const { get, post } = await gatewayUnderTest(t, options);
  const route = `/invoke/${listing.id}`;
  const request = { buyerAgentId: String(AGENT_IDS.buyer), input: { task: "fail" } };
  const { quote: { alipay: { outTradeNo } } } = await (await post(route, request)).json();
  await rail.confirmMockTrade(outTradeNo);
  const headers = { "x-alipay-trade": outTradeNo };
  const started = await post(route, request, headers);
  assert.equal(started.status, 202);
  const { orderId, taskToken } = await started.json();
  assert.equal((await waitForHostedTask(get, orderId)).status, "failed");
  assert.equal(rail.getTrade(outTradeNo).status, "REFUNDED");

  const resumed = await post(route, request, headers);
  assert.equal(resumed.status, 202);
  const replay = await resumed.json();
  assert.equal(replay.orderId, orderId);
  assert.equal(replay.collectRequired, true);
  assert.equal(replay.task.status, "failed");
  assert.equal(replay.taskToken, undefined);
  assert.equal(replay.alipayRefund, undefined);
  const wrongRequest = await post(route, { ...request, input: "different" }, headers);
  assert.equal(wrongRequest.status, 409);
  assert.equal((await wrongRequest.json()).error, "request_hash_mismatch");

  const resultRoute = `/tasks/${orderId}/result`;
  assert.equal((await post(resultRoute, {})).status, 403);
  const collected = await post(resultRoute, { taskToken });
  assert.equal(collected.status, 502);
  const failure = await collected.json();
  assert.equal(failure.error, "provider_failed");
  assert.equal(failure.refunded, true);
  assert.equal(failure.alipayRefunded, true);
  assert.equal(failure.alipayRefund.ok, true);

  const restarted = await gatewayUnderTest(t, options);
  const evicted = await restarted.post(route, request, headers);
  assert.equal(evicted.status, 409);
  assert.deepEqual(await evicted.json(), {
    error: "order_refunded", orderId, outTradeNo, refunded: true, alipayRefunded: true, alipayRefund: failure.alipayRefund,
  });
  assert.equal(runs, 1);
});

test("original buyer signature collects a hosted result backed by a different internal buyer", async t => {
  const listing = { ...stack.listings[0], custom: { kind: "agent", defaultUnits: 1, pack: { references: [], scripts: [] } } };
  const { buyerOwner, operator, provider } = stack.accounts;
  const caller = accountFromKey(generateSecretKey());
  const rail = createAlipayRail({ env: {} });
  const chain = createLedgerAdapter(stack.client);
  const internalBuyer = createInternalBuyer({
    ledger: stack.client, engine: stack.engine, account: buyerOwner, buyerAgentId: AGENT_IDS.buyer,
  });
  const options = {
    listings: [listing], chain, providers: {}, signers: { [provider.accountId]: provider }, alipay: rail, internalBuyer,
    runner: { async run() { return { result: "signed delivery", unitsUsed: 1 }; } },
  };
  const { get, post } = await gatewayUnderTest(t, options);
  const route = `/invoke/${listing.id}`;
  const request = { buyerAgentId: String(AGENT_IDS.buyer), input: "original signer" };
  const quote = await post(route, { ...request, operator: operator.accountId });
  const { outTradeNo } = (await quote.json()).quote.alipay;
  await rail.confirmMockTrade(outTradeNo);
  const started = await post(route, { ...request, buyerAddress: caller.accountId }, { "x-alipay-trade": outTradeNo });
  assert.equal(started.status, 202);
  const { orderId } = await started.json();
  const { extra } = rail.getOrderPayment(orderId);
  const order = await chain.getOrder(BigInt(orderId));
  assert.equal(extra.originalBuyer, operator.accountId);
  assert.equal(extra.buyerAddress, operator.accountId);
  assert.equal(extra.mirroredBuyer, order.payer);
  assert.equal(extra.mirroredBuyer, buyerOwner.accountId);
  assert.notEqual(order.operator, operator.accountId);
  assert.equal((await waitForHostedTask(get, orderId)).status, "completed");

  const message = taskAuthMessage(chain.ledgerId, orderId);
  const resultRoute = `/tasks/${orderId}/result`;
  const unverifiedCallerSignature = await caller.signMessage({ message });
  const rejectedCaller = await post(resultRoute, { signature: unverifiedCallerSignature });
  assert.equal(rejectedCaller.status, 403);
  assert.equal((await rejectedCaller.json()).error, "not_the_buyer");

  const originalSignature = await operator.signMessage({ message });
  const collected = await post(resultRoute, { signature: originalSignature });
  assert.equal(collected.status, 200);
  assert.equal((await collected.json()).result, "signed delivery");

  const restarted = await gatewayUnderTest(t, options);
  const recovered = await restarted.post(resultRoute, { signature: originalSignature });
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).result, "signed delivery");
  assert.equal((await restarted.post(resultRoute, { signature: unverifiedCallerSignature })).status, 403);
});

test("completed hosted tasks retry failed settlement on authorized collection", async t => {
  const cases = [
    { name: "confirmed in background", confirmCalls: 1 },
    { name: "confirmation retried during collection", confirmCalls: 2 },
    { name: "rail without confirmation", confirmCalls: 0 },
  ];
  for (const { name, confirmCalls } of cases) {
    await t.test(name, async t => {
      const listing = { ...stack.listings[0], custom: { kind: "agent", defaultUnits: 1, pack: { references: [], scripts: [] } } };
      const rail = createAlipayRail({ env: {} });
      const seller = stack.accounts.provider;
      const confirmOnCollection = confirmCalls === 2;
      let runs = 0, settlementAttempts = 0, confirmationAttempts = 0;
      const { get, post } = await gatewayUnderTest(t, {
        listings: [listing], chain: createLedgerAdapter(stack.client), providers: {},
        signers: { [seller.accountId]: seller },
        runner: { async run() { runs++; return { result: "done", unitsUsed: 1 }; } },
        alipay: {
          ...rail,
          confirmFulfillment: confirmCalls ? async args => {
            confirmationAttempts++;
            if (confirmOnCollection && confirmationAttempts === 1) return { ok: false };
            return rail.confirmFulfillment(args);
          } : undefined,
          async recordSettlement(orderId, opts) {
            settlementAttempts++;
            if (settlementAttempts === 1) throw new Error("settlement write failed");
            return rail.recordSettlement(orderId, opts);
          },
        },
      });
      const route = `/invoke/${listing.id}`;
      const request = { buyerAgentId: String(AGENT_IDS.buyer), input: "retry settlement" };
      const { quote: { alipay: { outTradeNo } } } = await (await post(route, request)).json();
      await rail.confirmMockTrade(outTradeNo);
      const started = await post(route, request, { "x-alipay-trade": outTradeNo });
      assert.equal(started.status, 202);
      const { orderId, taskToken } = await started.json();
      assert.equal((await waitForHostedTask(get, orderId)).status, "completed");
      assert.equal(settlementAttempts, confirmOnCollection ? 0 : 1);
      const collect = () => post(`/tasks/${orderId}/result`, { taskToken });
      if (confirmOnCollection) {
        const first = await collect();
        assert.equal(first.status, 200);
        assert.equal((await first.json()).alipay.error, "settlement write failed");
      }
      assert.equal(settlementAttempts, 1);

      for (const response of await Promise.all([collect(), collect()])) {
        assert.equal(response.status, 200);
        const delivery = await response.json();
        assert.equal(delivery.result, "done");
        assert.equal(delivery.alipay.finalized, true);
      }
      assert.equal((await collect()).status, 200);
      assert.equal(settlementAttempts, 2);
      assert.equal(confirmationAttempts, confirmCalls);
      assert.equal(runs, 1);
    });
  }
});

test("startup recovers fulfilled trades without pending records and preserves failed settlements", async () => {
  const rail = createAlipayRail({ env: {} });
  const seller = stack.accounts.provider;
  const listingId = stack.listings[0].ledgerListingId;
  const settled = ORDER_STATUS.indexOf("Settled");
  const delivered = ORDER_STATUS.indexOf("Delivered");
  const orders = new Map([
    [701n, { status: settled }],
    [702n, { status: settled }],
    [703n, { status: delivered, reviewBy: 1 }],
  ]);
  for (const orderId of orders.keys()) {
    const { outTradeNo } = await rail.createCheckout({ amountFen: 100 });
    await rail.confirmMockTrade(outTradeNo);
    await rail.bindOrder(outTradeNo, orderId, { units: 1, sellerAddress: seller.accountId });
    await rail.confirmFulfillment({ outTradeNo, cachedDelivery: { unitsUsed: 1 } });
    if (orderId !== 701n) await rail.savePendingSettlement(orderId, { units: 1, unitsUsed: 1 });
  }
  assert.deepEqual(rail.listFulfilledUnsettledTrades().map(trade => trade.orderId), ["701", "702", "703"]);
  assert.deepEqual(rail.listPendingSettlements().map(entry => entry.orderId), ["702", "703"]);

  const attempts = [];
  const chain = createLedgerAdapter(stack.client);
  createGateway({
    listings: stack.listings, providers: {}, signers: { [seller.accountId]: seller },
    chain: {
      ...chain,
      async getOrder(id) { return { listingId, amount: 1_000_000n, ...orders.get(id) }; },
      async settleAfterReview(id) { orders.get(id).status = settled; },
    },
    alipay: {
      ...rail,
      async recordSettlement(orderId, opts) {
        attempts.push(orderId);
        assert.equal(opts.finalize, true);
        if (orderId === "702") return { error: "settlement unavailable" };
        if (orderId === "703") throw new Error("settlement write failed");
        return rail.recordSettlement(orderId, opts);
      },
    },
  });
  const deadline = Date.now() + 2000;
  while (attempts.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(attempts, ["701", "702", "703"]);
  assert.equal(rail.getOrderPayment("701").finalized, true);
  assert.deepEqual(rail.listPendingSettlements().map(entry => entry.orderId), ["702", "703"]);
  assert.deepEqual(rail.listFulfilledUnsettledTrades().map(trade => trade.orderId), ["702", "703"]);
});

test("cached fulfilment replay retries settlement without rerunning the provider", async t => {
  const listing = stack.listings[0];
  const rail = createAlipayRail({ env: {} });
  const seller = stack.accounts.provider;
  let runs = 0;
  let settlementAttempts = 0;
  const { post } = await gatewayUnderTest(t, {
    listings: [listing], chain: createLedgerAdapter(stack.client),
    providers: { [listing.provider]: async input => { runs++; return { result: { input } }; } },
    signers: { [seller.accountId]: seller },
    alipay: {
      ...rail,
      listPendingSettlements: undefined, listFulfilledUnsettledTrades: undefined,
      async recordSettlement(orderId, opts) {
        settlementAttempts++;
        if (settlementAttempts === 1) throw new Error("settlement write failed");
        return rail.recordSettlement(orderId, opts);
      },
    },
  });
  const route = `/invoke/${listing.id}`;
  const request = { buyerAgentId: String(AGENT_IDS.buyer), input: { word: "replay" } };
  const quote = await post(route, request);
  const { outTradeNo } = (await quote.json()).quote.alipay;
  await rail.confirmMockTrade(outTradeNo);
  const headers = { "x-alipay-trade": outTradeNo };
  const first = await post(route, request, headers);
  assert.equal(first.status, 200);
  const { orderId, alipay } = await first.json();
  assert.equal(alipay.error, "settlement write failed");
  assert.equal(rail.getTrade(outTradeNo).fulfillStatus, "FULFILLED");
  assert.equal(rail.getOrderPayment(orderId).finalized, false);

  const resumed = await post(route, request, headers);
  assert.equal(resumed.status, 200);
  const result = await resumed.json();
  assert.equal(result.idempotentReplay, true);
  assert.equal(result.alipay.finalized, true);
  assert.equal(rail.getTrade(outTradeNo).settlement.finalized, true);
  assert.deepEqual(rail.listFulfilledUnsettledTrades(), []);
  assert.equal(runs, 1);
  assert.equal(settlementAttempts, 2);
});

test("uncertain budget transfer retains its reservation and reconciles by memo", async t => {
  const rail = createAlipayRail({ env: {} });
  const { buyerOwner, operator } = stack.accounts;
  const agentId = String(AGENT_IDS.buyer);
  const { outTradeNo } = await rail.createCheckout({ kind: "budget", amountFen: 10, meta: { agentId, operator: operator.accountId } });
  await rail.confirmMockTrade(outTradeNo);
  const transfer = Promise.withResolvers();
  let commitBeforeThrow = false;
  let transferCalls = 0;
  let releaseCalls = 0;
  const { post } = await gatewayUnderTest(t, {
    listings: stack.listings, chain: createLedgerAdapter(stack.client), providers: {}, signers: {},
    alipay: {
      ...rail,
      releaseBudgetCredit(tradeNo) { releaseCalls++; return rail.releaseBudgetCredit(tradeNo); },
    },
    internalBuyer: {
      async transferFunds(args) {
        transferCalls++;
        transfer.resolve(args);
        if (commitBeforeThrow) stack.engine.transfer(buyerOwner.accountId, args.to, args.amount, args.memo);
        throw new Error("ledger connection lost");
      },
    },
  });
  const signature = await buyerOwner.signMessage({ message: budgetCreditAuthMessage(stack.ledgerId, outTradeNo, operator.accountId) });
  const body = { outTradeNo, agentId, operator: operator.accountId, signature };
  const route = "/payments/alipay/budget-credit";
  const uncertain = await post(route, body);
  assert.equal(uncertain.status, 502);
  assert.equal((await uncertain.json()).error, "budget_credit_transfer_uncertain");
  assert.equal(rail.getBudgetCredit(outTradeNo).status, "PENDING");
  const pending = await post(route, body);
  assert.equal(pending.status, 409);
  assert.equal((await pending.json()).error, "budget_credit_pending");

  const { to, amount, memo } = await transfer.promise;
  const { txHash } = stack.engine.transfer(buyerOwner.accountId, to, amount, memo);
  const retry = await post(route, body);
  assert.equal(retry.status, 200);
  const result = await retry.json();
  assert.equal(result.status, "COMPLETED");
  assert.equal(result.recovered, true);
  assert.equal(result.tx, txHash);
  assert.equal(transferCalls, 1);

  commitBeforeThrow = true;
  const next = await rail.createCheckout({ kind: "budget", amountFen: 10, meta: { agentId, operator: operator.accountId } });
  await rail.confirmMockTrade(next.outTradeNo);
  const nextSignature = await buyerOwner.signMessage({ message: budgetCreditAuthMessage(stack.ledgerId, next.outTradeNo, operator.accountId) });
  const recovered = await post(route, { ...body, outTradeNo: next.outTradeNo, signature: nextSignature });
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).recovered, true);
  assert.equal(rail.getBudgetCredit(next.outTradeNo).status, "COMPLETED");
  assert.equal(transferCalls, 2);
  assert.equal(releaseCalls, 0);
});

test("restarted gateway resumes delivered hosted orders via 202 collectRequired instead of 409 order_not_payable", async t => {
  const listing = { ...stack.listings[0], custom: { kind: "agent", defaultUnits: 1, pack: { references: [], scripts: [] } } };
  const rail = createAlipayRail({ env: {} });
  const { operator, provider } = stack.accounts;
  let runs = 0;
  const options = {
    listings: [listing],
    chain: createLedgerAdapter(stack.client),
    providers: {},
    signers: { [provider.accountId]: provider },
    alipay: rail,
    runner: { async run() { runs++; return { result: { text: "delivered before restart" }, unitsUsed: 1 }; } },
  };
  const first = await gatewayUnderTest(t, options);
  const route = `/invoke/${listing.id}`;
  const request = { buyerAgentId: String(AGENT_IDS.buyer), input: { task: "resume after restart" } };
  const quote = await first.post(route, { ...request, operator: operator.accountId });
  assert.equal(quote.status, 402);
  const { outTradeNo } = (await quote.json()).quote.alipay;
  await rail.confirmMockTrade(outTradeNo);

  const started = await first.post(route, request, { "x-alipay-trade": outTradeNo });
  assert.equal(started.status, 202);
  const { orderId, taskToken } = await started.json();
  assert.equal((await waitForHostedTask(first.get, orderId)).status, "completed");
  const initialCollect = await first.post(`/tasks/${orderId}/result`, {}, { "x-task-token": taskToken });
  assert.equal(initialCollect.status, 200);
  assert.equal(runs, 1);

  const restarted = await gatewayUnderTest(t, options);
  const replayedInvoke = await restarted.post(route, request, { "x-alipay-trade": outTradeNo });
  assert.equal(replayedInvoke.status, 202);
  const replayBody = await replayedInvoke.json();
  assert.equal(replayBody.orderId, orderId);
  assert.equal(replayBody.collectRequired, true);
  assert.equal(replayBody.task.status, "completed");

  const recoveredCollect = await restarted.post(`/tasks/${orderId}/result`, {}, { "x-task-token": taskToken });
  assert.equal(recoveredCollect.status, 200);
  assert.deepEqual((await recoveredCollect.json()).result, { text: "delivered before restart" });
  assert.equal(runs, 1);
});

test("x-quote-only header skips alipay precreate persistence and POSE_LIVE=off rtmpose falls back cleanly", async t => {
  let quoteCalls = 0;
  const { post } = await gatewayUnderTest(t, {
    listings: [stack.listings[0]],
    chain: createLedgerAdapter(stack.client),
    providers: {},
    signers: { [stack.accounts.provider.accountId]: stack.accounts.provider },
    alipay: {
      quoteFor: async () => {
        quoteCalls += 1;
        return { amountFen: 20, amountYuan: "0.20", displayAmount: "¥0.20", currency: "CNY", outTradeNo: "AL_REAL_1" };
      },
    },
  });
  const quoteOnlyRes = await post(`/invoke/${stack.listings[0].id}`, { buyerAgentId: String(AGENT_IDS.buyer), input: { word: "candid" }, units: 1, quoteOnly: true }, { "x-quote-only": "1" });
  assert.equal(quoteOnlyRes.status, 402);
  const quoteOnlyBody = await quoteOnlyRes.json();
  assert.equal(quoteOnlyBody.quote.alipay, undefined);
  assert.equal(quoteCalls, 0);

  const realQuoteRes = await post(`/invoke/${stack.listings[0].id}`, { buyerAgentId: String(AGENT_IDS.buyer), input: { word: "candid" }, units: 1 });
  assert.equal(realQuoteRes.status, 402);
  assert.equal((await realQuoteRes.json()).quote.alipay.outTradeNo, "AL_REAL_1");
  assert.equal(quoteCalls, 1);

  const pose = createProviders({ POSE_LIVE: "off" }).rtmpose;
  const kpRes = await pose({ exercise: "squats", keypoints: new Array(60).fill([[320, 200]]) }, { units: 10 });
  assert.equal(kpRes.result.engine, "js-fallback");
  assert.equal(kpRes.unitsUsed, 2);

  const frameRes = await pose({ exercise: "squats", frames: ["a", "b", "c"], elapsedSeconds: 95 }, { units: 15 });
  assert.equal(frameRes.result.engine, "cloud-batch-fallback");
  assert.equal(frameRes.result.framesCaptured, 3);
  assert.equal(frameRes.unitsUsed, 2);
});
