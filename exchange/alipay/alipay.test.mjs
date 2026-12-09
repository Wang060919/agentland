import assert from "node:assert/strict";
import { createSign, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CNY_ASSET, LEDGER_ID, ZERO_ACCOUNT, accountFromKey, generateSecretKey, sha256Hex } from "../ledger/crypto.mjs";
import {
  FEN_SCALE,
  createAlipayRail,
  fenToUnits,
  formatCny,
  formatYuan,
  splitCny90_5_5,
  unitsToFen,
} from "./index.mjs";
import {
  amountsEqual,
  base64UrlDecode,
  base64UrlEncode,
  buildPaymentNeeded,
  buildPaymentValidation,
  createAiPayClient,
  generateSellerSignature,
  normalizeAmount,
  parsePaymentProof,
} from "./aipay.mjs";
import { detectKeyType, loadAlipayConfig, normalizePemKey } from "./config.mjs";
import { yuanToFen } from "./money.mjs";
import { createAlipayStore } from "./store.mjs";
import { createGateway, startServer } from "../gateway/gateway.mjs";
import { alipayAccountAuthMessage, budgetCreditAuthMessage, payoutAuthMessage, requestHashFor, taskAuthMessage } from "../trust/receipt.mjs";
import { diagnoseAlipayConfig, runLiveProbe, sanitizeUrlForDisplay } from "../../scripts/check-alipay.mjs";

function makeRsaPair(type = "pkcs8") {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: type, format: "pem" },
  });
  return { publicKey, privateKey };
}

function signNotifyPayload(params, privateKey) {
  const signContent = Object.keys(params)
    .sort()
    .filter(k => k !== "sign" && params[k] !== undefined && params[k] !== "")
    .map(k => `${k}=${params[k]}`)
    .join("&");
  const sign = createSign("RSA-SHA256").update(signContent, "utf8").sign(privateKey, "base64");
  return { ...params, sign };
}

test("fen math, unit scale, formatting, and 90/5/5 remainder split", () => {
  assert.equal(FEN_SCALE, 10_000n);
  assert.equal(unitsToFen(1_000_000n), 100);
  assert.equal(unitsToFen(150_000n), 15);
  assert.equal(unitsToFen(0n), 0);
  assert.equal(unitsToFen(100n), 1); // sub-fen positive rounds up to minimum 1 fen
  assert.equal(unitsToFen(2000n), 1);
  assert.equal(fenToUnits(150), 1_500_000n);
  assert.equal(fenToUnits(0), 0n);

  assert.equal(formatYuan(150), "1.50");
  assert.equal(formatYuan(5), "0.05");
  assert.equal(formatYuan(0), "0.00");
  assert.equal(formatCny(150), "¥1.50");
  assert.equal(formatCny(5), "¥0.05");
  assert.equal(formatCny(0), "¥0.00");
  assert.equal(yuanToFen("1.50"), 150);
  assert.equal(yuanToFen("¥0.05"), 5);

  assert.deepEqual(splitCny90_5_5(100), { providerFen: 90, collaboratorFen: 5, platformFen: 5 });
  assert.deepEqual(splitCny90_5_5(39), { providerFen: 37, collaboratorFen: 1, platformFen: 1 });
  assert.deepEqual(splitCny90_5_5(19), { providerFen: 19, collaboratorFen: 0, platformFen: 0 });
  assert.deepEqual(splitCny90_5_5(0), { providerFen: 0, collaboratorFen: 0, platformFen: 0 });

  for (let fen = 0; fen <= 250; fen++) {
    const s = splitCny90_5_5(fen);
    assert.equal(s.providerFen + s.collaboratorFen + s.platformFen, fen);
    assert.ok(s.providerFen >= s.collaboratorFen && s.collaboratorFen === s.platformFen);
  }

  assert.throws(() => unitsToFen(-1n), /negative/);
  assert.throws(() => fenToUnits(-5), /negative/);
  assert.throws(() => splitCny90_5_5(-1), /negative/);
});

test("config auto-detection, PKCS8/PKCS1 detection, and Sandbox endpoint pairing", () => {
  const pkcs8 = makeRsaPair("pkcs8");
  const pkcs1 = makeRsaPair("pkcs1");

  assert.equal(loadAlipayConfig({}).mode, "mock");
  assert.equal(loadAlipayConfig({ ALIPAY_MODE: "mock", ALIPAY_APP_ID: "x", ALIPAY_PRIVATE_KEY: pkcs8.privateKey, ALIPAY_PUBLIC_KEY: pkcs8.publicKey }).mode, "mock");

  const escapedKey = pkcs8.privateKey.replace(/\n/g, "\\n");
  assert.equal(detectKeyType(normalizePemKey(escapedKey)), "PKCS8");
  assert.equal(detectKeyType(pkcs1.privateKey), "PKCS1");

  const sb = loadAlipayConfig({
    ALIPAY_APP_ID: "2021000122000001",
    ALIPAY_PRIVATE_KEY: escapedKey,
    ALIPAY_PUBLIC_KEY: pkcs8.publicKey,
    ALIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
  });
  assert.equal(sb.mode, "sandbox");
  assert.equal(sb.sandboxConfigured, true);
  assert.equal(sb.aipayConfigured, false);
  assert.equal(sb.sandbox.gateway, "https://openapi-sandbox.dl.alipaydev.com/gateway.do");
  assert.equal(sb.sandbox.endpoint, "https://openapi-sandbox.dl.alipaydev.com");

  const ai = loadAlipayConfig({
    ALIPAY_AIPAY_APP_ID: "2021000199000002",
    ALIPAY_AIPAY_SERVICE_ID: "svc_agentland",
    ALIPAY_AIPAY_PRIVATE_KEY: pkcs8.privateKey,
    ALIPAY_AIPAY_PUBLIC_KEY: pkcs8.publicKey,
  });
  assert.equal(ai.mode, "aipay");
  assert.equal(ai.sandboxConfigured, false);
  assert.equal(ai.aipayConfigured, true);

  const dual = loadAlipayConfig({
    ALIPAY_APP_ID: "2021000122000001",
    ALIPAY_PRIVATE_KEY: pkcs8.privateKey,
    ALIPAY_PUBLIC_KEY: pkcs8.publicKey,
    ALIPAY_AIPAY_SERVICE_ID: "svc_agentland",
  });
  assert.equal(dual.mode, "dual");
  assert.equal(dual.sandboxConfigured, true);
  assert.equal(dual.aipayConfigured, true);
  assert.throws(() => loadAlipayConfig({ ALIPAY_MODE: "invalid_mode" }), /Invalid ALIPAY_MODE/);
});

test("mock checkout, confirmMockTrade, quoteFor, Payment-Proof, and mode guard", async () => {
  const rail = createAlipayRail({ env: {} });
  assert.equal(rail.mode, "mock");
  assert.equal(rail.currency, "CNY");
  assert.deepEqual(rail.status(), {
    rail: "alipay",
    mode: "mock",
    currency: "CNY",
    sandboxConfigured: false,
    aipayConfigured: false,
    enterpriseSplit: false,
    enterpriseTransfer: false,
    certConfigured: false,
  });

  // 402 quoteFor + dedup on identical requestHash
  const listing = { id: "wordlink-inference", name: "WordLink 1.5B", alipay: { priceFen: 10, stakeFen: 1000 } };
  const q1 = await rail.quoteFor({ listing, ledgerListing: { price: 100_000n }, buyerAgentId: "2", units: 2, requestHash: "0xabc1" });
  const q2 = await rail.quoteFor({ listing, ledgerListing: { price: 100_000n }, buyerAgentId: "2", units: 2, requestHash: "0xabc1" });
  assert.equal(q1.amountFen, 20);
  assert.equal(q1.amountYuan, "0.20");
  assert.equal(q1.displayAmount, "¥0.20");
  assert.equal(q1.currency, "CNY");
  assert.equal(q1.outTradeNo, q2.outTradeNo);
  assert.ok(q1.amtPaymentLink);
  assert.ok(q1.qrCode);

  // Unpaid Payment-Proof must fail closed
  const proofB64 = Buffer.from(JSON.stringify({ outTradeNo: q1.outTradeNo, prePayId: q1.prePayId })).toString("base64");
  const unpaidCheck = await rail.verifyPaymentProof({ proof: proofB64, listingId: "wordlink-inference", requestHash: "0xabc1", amountFen: 20 });
  assert.equal(unpaidCheck.ok, false);

  // Confirm mock trade -> idempotent
  const c1 = await rail.confirmMockTrade(q1.outTradeNo);
  assert.equal(c1.ok, true);
  assert.equal(c1.status, "PAID");
  assert.equal(c1.paidFen, 20);
  const c2 = await rail.confirmMockTrade(q1.outTradeNo);
  assert.equal(c2.ok, true);
  assert.equal(c2.idempotent, true);

  // Valid Payment-Proof succeeds; mismatched listingId / requestHash / amountFen fail closed
  const paidCheck = await rail.verifyPaymentProof({ proof: proofB64, listingId: "wordlink-inference", requestHash: "0xabc1", amountFen: 20 });
  assert.equal(paidCheck.ok, true);
  assert.equal(paidCheck.outTradeNo, q1.outTradeNo);
  assert.ok(paidCheck.tradeNo);

  const wrongListing = await rail.verifyPaymentProof({ proof: proofB64, listingId: "other-skill", requestHash: "0xabc1", amountFen: 20 });
  assert.equal(wrongListing.ok, false);
  const wrongHash = await rail.verifyPaymentProof({ proof: proofB64, listingId: "wordlink-inference", requestHash: "0xother", amountFen: 20 });
  assert.equal(wrongHash.ok, false);
  const shortAmount = await rail.verifyPaymentProof({ proof: proofB64, listingId: "wordlink-inference", requestHash: "0xabc1", amountFen: 25 });
  assert.equal(shortAmount.ok, false);

  // Live mode rejects confirmMockTrade
  const liveRail = createAlipayRail({ env: { ALIPAY_MODE: "sandbox" } });
  const denied = await liveRail.confirmMockTrade("AL_999");
  assert.equal(denied.ok, false);
});

test("real RSA2 webhook verification with AlipaySdk.checkNotifySignV2 and idempotency", async () => {
  const appKeys = makeRsaPair("pkcs8");
  const alipayKeys = makeRsaPair("pkcs8");

  const rail = createAlipayRail({
    env: {
      ALIPAY_MODE: "sandbox",
      ALIPAY_APP_ID: "2021000122000001",
      ALIPAY_PRIVATE_KEY: appKeys.privateKey,
      ALIPAY_PUBLIC_KEY: alipayKeys.publicKey,
      ALIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
      ALIPAY_RETURN_URL: "http://127.0.0.1:8787/payments/alipay/return",
      ALIPAY_NOTIFY_URL: "http://127.0.0.1:8787/payments/alipay/notify",
    },
  });

  // page channel generates real signed sandbox URL offline via AlipaySdk.pageExecute
  const checkout = await rail.createCheckout({
    kind: "budget",
    amountFen: 500,
    subject: "AgentLand Budget 100% Topup",
    channel: "page",
    meta: { buyerAgentId: "2" },
  });
  assert.ok(checkout.checkoutUrl.startsWith("https://openapi-sandbox.dl.alipaydev.com/gateway.do"));
  assert.match(checkout.checkoutUrl, /sign=/);

  // Valid signed notify (includes '%' to exercise checkNotifySignV2 raw handling)
  const rawNotify = signNotifyPayload({
    app_id: "2021000122000001",
    out_trade_no: checkout.outTradeNo,
    trade_no: "2026120822001400000001",
    trade_status: "TRADE_SUCCESS",
    total_amount: "5.00",
    subject: "AgentLand Budget 100% Topup",
    buyer_id: "2088102199990001",
    sign_type: "RSA2",
  }, alipayKeys.privateKey);
  const body = new URLSearchParams(rawNotify).toString();

  // Invalid signature rejected
  const badRes = await rail.handleNotify({ ...rawNotify, total_amount: "5.01" });
  assert.equal(badRes.ok, false);

  // Wrong app_id rejected
  const wrongApp = await rail.handleNotify(signNotifyPayload({ ...rawNotify, app_id: "999999" }, alipayKeys.privateKey));
  assert.equal(wrongApp.ok, false);

  // Valid notify marks PAID
  const ok1 = await rail.handleNotify(body);
  assert.equal(ok1.ok, true);
  assert.equal(ok1.status, "PAID");
  assert.equal(ok1.paidFen, 500);
  assert.equal(ok1.kind, "budget");
  assert.equal(ok1.tradeNo, "2026120822001400000001");

  // Duplicate notify is idempotent and does not append a second ledger transition
  const lenBefore = rail.verifyLedgerChain().length;
  const ok2 = await rail.handleNotify(body);
  assert.equal(ok2.ok, true);
  assert.equal(ok2.idempotent, true);
  assert.equal(rail.verifyLedgerChain().length, lenBefore);
});

test("serialized atomic store persistence, hash-chain verification, and tamper detection", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "alipay-store-"));
  const stateFile = path.join(tmpDir, "alipay-payments.json");
  try {
    let t = 1_765_000_000_000;
    const rail = createAlipayRail({ env: {}, stateFile, now: () => (t += 100) });

    // Concurrent checkouts should serialize cleanly without losing writes or corrupting JSON
    const checkouts = await Promise.all(
      Array.from({ length: 6 }, (_, i) => rail.createCheckout({ kind: "order", amountFen: 40 + i, subject: `Job ${i}` })),
    );
    await Promise.all(checkouts.map(c => rail.confirmMockTrade(c.outTradeNo)));
    await rail.bindOrder(checkouts[0].outTradeNo, "101", { listingId: "resume-checkup", units: 8 });
    const settlement = await rail.recordSettlement("101", { units: 8, unitsUsed: 3, amountFen: 40 });
    assert.equal(settlement.chargedFen, 15);
    assert.equal(settlement.unusedFen, 25);
    assert.deepEqual(settlement.split, { providerFen: 15, collaboratorFen: 0, platformFen: 0 });
    assert.equal(settlement.refund.outRequestNo, "RF_101_unused");

    const chainCheck = rail.verifyLedgerChain();
    assert.equal(chainCheck.ok, true);
    assert.ok(chainCheck.length >= 14);

    // Reload from disk in a fresh instance
    const reloaded = createAlipayRail({ env: {}, stateFile });
    assert.equal(reloaded.verifyLedgerChain().ok, true);
    const payment = reloaded.getOrderPayment("101");
    assert.equal(payment.chargedFen, 15);
    assert.equal(payment.unusedFen, 25);
    assert.equal(payment.refunds.length, 1);
    assert.equal(payment.refunds[0].outRequestNo, "RF_101_unused");

    // Tamper detection
    const raw = JSON.parse(readFileSync(stateFile, "utf8"));
    raw.ledger[0].payload.amountFen = 99999;
    writeFileSync(stateFile, JSON.stringify(raw));
    const tampered = createAlipayRail({ env: {}, stateFile });
    const verified = tampered.verifyLedgerChain();
    assert.equal(verified.ok, false);
    assert.equal(verified.brokenAt, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sandbox syncTrade, partial-refund fallback credit sub-ledger, and idempotent refunds", async () => {
  const appKeys = makeRsaPair("pkcs8");
  const alipayKeys = makeRsaPair("pkcs8");
  let refundCalls = 0;

  const stubSandboxSdk = {
    async exec(method, params) {
      if (method === "alipay.trade.precreate") {
        return { code: "10000", msg: "Success", outTradeNo: params.bizContent.outTradeNo, qrCode: `https://qr.alipay.com/${params.bizContent.outTradeNo}` };
      }
      if (method === "alipay.trade.query") {
        return {
          code: "10000",
          msg: "Success",
          outTradeNo: params.bizContent.outTradeNo,
          tradeNo: "202612082200149999",
          tradeStatus: "TRADE_SUCCESS",
          totalAmount: "0.40",
          buyerUserId: "2088102188887777",
        };
      }
      if (method === "alipay.trade.refund") {
        refundCalls++;
        // Simulate Sandbox rejecting partial refund
        return {
          code: "40004",
          msg: "Business Failed",
          subCode: "ACQ.REFUND_AMT_NOT_EQUAL_TOTAL",
          subMsg: "沙箱不支持部分退款",
        };
      }
      throw new Error(`unexpected method: ${method}`);
    },
    pageExecute(_method, _httpMethod, params) {
      return `https://openapi-sandbox.dl.alipaydev.com/gateway.do?out_trade_no=${params.bizContent.outTradeNo}`;
    },
    checkNotifySignV2() {
      return true;
    },
  };

  const warnings = [];
  const rail = createAlipayRail({
    env: {
      ALIPAY_APP_ID: "2021000122000001",
      ALIPAY_PRIVATE_KEY: appKeys.privateKey,
      ALIPAY_PUBLIC_KEY: alipayKeys.publicKey,
    },
    sandboxSdk: stubSandboxSdk,
    log: msg => warnings.push(msg),
  });
  assert.equal(rail.mode, "sandbox");

  const co = await rail.createCheckout({ kind: "order", amountFen: 40, subject: "Resume Checkup x8", channel: "qr", meta: { units: 8 } });
  assert.match(co.qrCode, /qr\.alipay\.com/);

  const synced = await rail.syncTrade(co.outTradeNo);
  assert.equal(synced.status, "PAID");
  assert.equal(synced.paidFen, 40);
  assert.equal(synced.tradeNo, "202612082200149999");

  await rail.bindOrder(co.outTradeNo, "order-77", { listingId: "resume-checkup", units: 8 });
  const settled = await rail.recordSettlement("order-77", { units: 8, unitsUsed: 3, amountFen: 40 });
  assert.equal(settled.chargedFen, 15);
  assert.equal(settled.unusedFen, 25);
  assert.equal(settled.refund.ok, true);
  assert.equal(settled.refund.fallbackCredit, true);
  assert.equal(settled.refund.outRequestNo, "RF_order-77_unused");
  assert.equal(settled.refund.creditBalanceFen, 25);
  assert.equal(rail.getCreditBalance("2088102188887777"), 25);
  assert.ok(warnings.some(w => /fallbackCredit/.test(w)));

  // Repeat refundOrder must be idempotent without calling SDK again or double-crediting
  const repeat = await rail.refundOrder("order-77", { refundFen: 25, reason: "unused" });
  assert.equal(repeat.idempotent, true);
  assert.equal(refundCalls, 1);
  assert.equal(rail.getCreditBalance("2088102188887777"), 25);

  const payment = rail.getOrderPayment("order-77");
  assert.equal(payment.fallbackCredit, true);
  assert.equal(payment.creditBalanceFen, 25);
});

test("AI Pay live precreate & Payment-Proof verify, plus OAuth2 mock and live flows", async () => {
  const keys = makeRsaPair("pkcs8");
  const stubAipaySdk = {
    async exec(method, params) {
      if (method === "alipay.aipay.agent.payment.precreate") {
        return {
          code: "10000",
          outTradeNo: params.bizContent.outTradeNo,
          amtPrePayId: "PREPAY_LIVE_001",
          amtPaymentLink: "https://aipay.alipay.com/pay/PREPAY_LIVE_001",
        };
      }
      if (method === "alipay.aipay.agent.payment.verify") {
        return {
          code: "10000",
          active: true,
          outTradeNo: params.bizContent.outTradeNo,
          tradeNo: "202612082200148888",
          totalAmount: "0.10",
          buyerId: "2088102100008888",
        };
      }
      throw new Error(`unexpected aipay method ${method}`);
    },
  };

  const aipayRail = createAlipayRail({
    env: {
      ALIPAY_AIPAY_APP_ID: "2021000199000002",
      ALIPAY_AIPAY_SERVICE_ID: "svc_agentland",
      ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_AIPAY_PUBLIC_KEY: keys.publicKey,
    },
    aipaySdk: stubAipaySdk,
  });
  assert.equal(aipayRail.mode, "aipay");

  const quote = await aipayRail.quoteFor({
    listing: { id: "wordlink-inference", name: "WordLink", alipay: { priceFen: 10, stakeFen: 1000 } },
    buyerAgentId: "2",
    units: 1,
    requestHash: "0xreq_aipay",
  });
  assert.equal(quote.prePayId, "PREPAY_LIVE_001");
  assert.equal(quote.amtPaymentLink, "https://aipay.alipay.com/pay/PREPAY_LIVE_001");

  const proof = Buffer.from(JSON.stringify({ outTradeNo: quote.outTradeNo, prePayId: quote.prePayId })).toString("base64");
  const verified = await aipayRail.verifyPaymentProof({
    proof,
    listingId: "wordlink-inference",
    requestHash: "0xreq_aipay",
    amountFen: 10,
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.tradeNo, "202612082200148888");
  assert.equal(verified.buyerId, "2088102100008888");
  assert.equal(aipayRail.getTrade(quote.outTradeNo).status, "PAID");

  // Mock OAuth personas
  const mockRail = createAlipayRail({ env: {} });
  const start = await mockRail.oauthStart("st_123");
  assert.equal(start.mode, "mock");
  assert.equal(start.personas.length, 3);
  const buyer = await mockRail.oauthCallback("mock_buyer");
  assert.equal(buyer.ok, true);
  assert.equal(buyer.accountId, "alipay:2088102100000001");
  const creator = await mockRail.oauthCallback("mock_creator");
  assert.equal(creator.role, "creator");
  assert.equal((await mockRail.oauthCallback("")).ok, false);

  // Live Sandbox OAuth exchange (including fallback when user.info.share is restricted)
  const stubOAuthSdk = {
    async exec(method) {
      if (method === "alipay.system.oauth.token") {
        return { accessToken: "tok_123", userId: "2088102155556666", openId: "open_555" };
      }
      if (method === "alipay.user.info.share") {
        throw new Error("isv.insufficient-isv-permissions");
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const sbRail = createAlipayRail({
    env: {
      ALIPAY_APP_ID: "2021000122000001",
      ALIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_PUBLIC_KEY: keys.publicKey,
    },
    sandboxSdk: stubOAuthSdk,
  });
  const sbStart = await sbRail.oauthStart("st_sb");
  assert.match(sbStart.url, /^https:\/\/openauth-sandbox\.dl\.alipaydev\.com\/oauth2\/publicAppAuthorize\.htm/);
  const sbUser = await sbRail.oauthCallback("auth_code_xyz", "st_sb");
  assert.equal(sbUser.ok, true);
  assert.equal(sbUser.accountId, "alipay:2088102155556666");
  assert.equal(sbUser.openId, "open_555");
});

test("listings.seed.json defines Alipay CNY pricing for all active native items and excludes removed items", () => {
  const seed = JSON.parse(readFileSync(new URL("../listings.seed.json", import.meta.url), "utf8"));
  const byId = new Map(seed.listings.map(l => [l.id, l]));

  for (const removedId of ["fitness-supervision-v1", "english-learning-v1", "us-stock-token", "digital-asset", "skill-forge", "heytea-poster", "mood-poem"]) {
    assert.equal(byId.has(removedId), false, `${removedId} should be removed from seed listings`);
  }

  const activeIds = [
    "inkwork-drawing",
    "resume-checkup",
    "wordlink-inference",
    "wordlink-weights-license",
    "pose-session",
    "gpu-minute",
    "chronicle-data",
    "fake-wordlink",
  ];
  for (const id of activeIds) {
    const entry = byId.get(id);
    assert.ok(entry, `${id} missing`);
    assert.equal(entry.settleAsset, "CNY", `${id} should settle in CNY`);
    assert.ok(Number.isInteger(entry.alipay?.priceFen) && entry.alipay.priceFen >= 5 && entry.alipay.priceFen <= 50, `${id} priceFen out of range`);
    assert.ok(Number.isInteger(entry.alipay?.stakeFen) && entry.alipay.stakeFen >= 100, `${id} stakeFen invalid`);
  }
});

test("serviceId is required for aipayConfigured even with dedicated AI Pay keys", () => {
  const keys = makeRsaPair("pkcs8");
  const missingService = loadAlipayConfig({
    ALIPAY_AIPAY_APP_ID: "2021000199000002",
    ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
    ALIPAY_AIPAY_PUBLIC_KEY: keys.publicKey,
  });
  assert.equal(missingService.aipayConfigured, false);
  assert.equal(missingService.mode, "mock");
});

test("amt_pre_pay_id maps to amtPaymentLink, official nested Payment-Proof + active:true verify, and AI Pay rejects manual refund", async () => {
  const keys = makeRsaPair("pkcs8");
  let verifyBizContent = null;
  let precreateCalls = 0;

  const stubSdk = {
    async exec(method, params) {
      if (method === "alipay.aipay.agent.payment.precreate") {
        precreateCalls++;
        return {
          code: "10000",
          outTradeNo: params.bizContent.outTradeNo,
          amt_pre_pay_id: "AMT_PREPAY_NESTED_001",
        };
      }
      if (method === "alipay.aipay.agent.payment.verify") {
        verifyBizContent = params.bizContent;
        return {
          code: "10000",
          active: true,
          outTradeNo: params.bizContent.outTradeNo,
          totalAmount: "0.20",
          buyerId: "2088102100009999",
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  };

  const rail = createAlipayRail({
    env: {
      ALIPAY_AIPAY_APP_ID: "2021000199000002",
      ALIPAY_AIPAY_SERVICE_ID: "svc_official",
      ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_AIPAY_PUBLIC_KEY: keys.publicKey,
    },
    aipaySdk: stubSdk,
  });

  // Concurrent identical quoteFor calls must coalesce to one trade and one precreate call
  const listing = { id: "wordlink-inference", name: "WordLink", alipay: { priceFen: 10 } };
  const [q1, q2] = await Promise.all([
    rail.quoteFor({ listing, buyerAgentId: "2", units: 2, requestHash: "0xconcurrent" }),
    rail.quoteFor({ listing, buyerAgentId: "2", units: 2, requestHash: "0xconcurrent" }),
  ]);
  assert.equal(precreateCalls, 1);
  assert.equal(q1.outTradeNo, q2.outTradeNo);
  assert.equal(q1.prePayId, "AMT_PREPAY_NESTED_001");
  assert.equal(q1.amtPaymentLink, "AMT_PREPAY_NESTED_001");

  // Official Base64 nested Payment-Proof format with active: true
  const nestedProofObj = {
    protocol: {
      trade_no: "202612082200147777",
      payment_proof: "OFFICIAL_PROOF_SIG_XYZ",
      client_session: "CS_SESSION_01",
    },
    outTradeNo: q1.outTradeNo,
  };
  const parsed = parsePaymentProof(Buffer.from(JSON.stringify(nestedProofObj)).toString("base64url"));
  assert.equal(parsed.tradeNo, "202612082200147777");
  assert.equal(parsed.paymentProof, "OFFICIAL_PROOF_SIG_XYZ");
  assert.equal(parsed.clientSession, "CS_SESSION_01");

  // Wrong buyerAgentId or wrong units must fail closed
  const badBuyer = await rail.verifyPaymentProof({
    proof: Buffer.from(JSON.stringify(nestedProofObj)).toString("base64"),
    listingId: "wordlink-inference",
    requestHash: "0xconcurrent",
    amountFen: 20,
    units: 2,
    buyerAgentId: "99",
  });
  assert.equal(badBuyer.ok, false);

  const badUnits = await rail.verifyPaymentProof({
    proof: Buffer.from(JSON.stringify(nestedProofObj)).toString("base64"),
    listingId: "wordlink-inference",
    requestHash: "0xconcurrent",
    amountFen: 20,
    units: 1,
    buyerAgentId: "2",
  });
  assert.equal(badUnits.ok, false);

  const ok = await rail.verifyPaymentProof({
    proof: Buffer.from(JSON.stringify(nestedProofObj)).toString("base64"),
    listingId: "wordlink-inference",
    requestHash: "0xconcurrent",
    amountFen: 20,
    units: 2,
    buyerAgentId: "2",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.tradeNo, "202612082200147777");
  assert.equal(verifyBizContent.tradeNo, "202612082200147777");
  assert.equal(verifyBizContent.paymentProof, "OFFICIAL_PROOF_SIG_XYZ");
  assert.equal(verifyBizContent.clientSession, "CS_SESSION_01");
  assert.equal(verifyBizContent.serviceId, "svc_official");
  assert.equal(verifyBizContent.outTradeNo, q1.outTradeNo);
  assert.equal(verifyBizContent.amtPrePayId, "AMT_PREPAY_NESTED_001");

  // Budget/stake/credits trades must NEVER verify as Payment-Proof for an order
  const budgetCheckout = await rail.createCheckout({
    kind: "budget",
    amountFen: 500,
    subject: "Budget Topup",
    channel: "aipay",
    meta: { listingId: "wordlink-inference", requestHash: "0xbudget" },
  });
  const budgetProof = Buffer.from(JSON.stringify({ outTradeNo: budgetCheckout.outTradeNo, prePayId: budgetCheckout.prePayId })).toString("base64");
  const rejectedBudget = await rail.verifyPaymentProof({
    proof: budgetProof,
    listingId: "wordlink-inference",
    requestHash: "0xbudget",
    amountFen: 20,
  });
  assert.equal(rejectedBudget.ok, false);

  // Live AI Pay orders must require manual merchant-portal refund (never route to sandbox)
  await rail.bindOrder(q1.outTradeNo, "order-aipay-1", { listingId: "wordlink-inference", units: 2 });
  const manualRefund = await rail.refundOrder("order-aipay-1", { refundFen: 20, reason: "buyer_request" });
  assert.equal(manualRefund.ok, false);
  assert.equal(manualRefund.pendingManual, true);
  assert.equal(manualRefund.error, "aipay_refund_manual_required");
});

test("refund caps, missing-trade error, sandbox timeout ambiguity, and sub-fen settlement floor", async t => {
  const mockRail = createAlipayRail({ env: {} });

  // Missing Alipay trade must return explicit error (never fabricated ok: true)
  const missingRefund = await mockRail.refundOrder("unbacked-chain-order", { refundFen: 10, reason: "buyer_request" });
  assert.equal(missingRefund.ok, false);
  assert.equal(missingRefund.error, "no_alipay_trade");

  // Sub-fen non-zero usage must charge at least 1 fen and label platform_escrow_ledger
  const smallCo = await mockRail.createCheckout({ kind: "order", amountFen: 5, subject: "Micro job", meta: { units: 10 } });
  await mockRail.confirmMockTrade(smallCo.outTradeNo);
  await mockRail.bindOrder(smallCo.outTradeNo, "order-micro", { listingId: "wordlink-inference", units: 10 });
  const settled = await mockRail.recordSettlement("order-micro", { units: 10, unitsUsed: 1, amountFen: 5 });
  assert.equal(settled.chargedFen, 1);
  assert.equal(settled.unusedFen, 4);
  assert.equal(settled.settlementModel, "platform_escrow_ledger");
  assert.equal(settled.refund.refundFen, 4);

  const payment = mockRail.getOrderPayment("order-micro");
  assert.equal(payment.refundedFen, 4);
  assert.equal(payment.refundableFen, 1);
  assert.equal(payment.settlementModel, "platform_escrow_ledger");

  // Cumulative refund cap must reject exceeding remaining refundable balance
  const overRefund = await mockRail.refundOrder("order-micro", { refundFen: 2, reason: "buyer_request" });
  assert.equal(overRefund.ok, false);
  assert.equal(overRefund.error, "refund_exceeds_paid");
  assert.equal(overRefund.remainingFen, 1);
  assert.equal(overRefund.paidFen, 5);

  const exactRemaining = await mockRail.refundOrder("order-micro", { refundFen: 1, reason: "buyer_request" });
  assert.equal(exactRemaining.ok, true);
  assert.equal(mockRail.getOrderPayment("order-micro").refundedFen, 5);
  assert.equal(mockRail.getOrderPayment("order-micro").refundableFen, 0);

  // Sandbox network/timeout errors must return ok: false, pending: true without fallbackCredit mutation
  const appKeys = makeRsaPair("pkcs8");
  const alipayKeys = makeRsaPair("pkcs8");
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "alipay-refund-pending-"));
  const stateFile = path.join(stateDir, "alipay.json");
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  let queryCount = 0;
  let refundSucceeds = false;
  const timeoutSdk = {
    async exec(method, params) {
      if (method === "alipay.trade.precreate") {
        return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: `https://qr.alipay.com/${params.bizContent.outTradeNo}` };
      }
      if (method === "alipay.trade.query") {
        return { code: "10000", outTradeNo: params.bizContent.outTradeNo, tradeNo: `20261208220014111${++queryCount}`, tradeStatus: "TRADE_SUCCESS", totalAmount: "0.30", buyerUserId: "2088102100007777" };
      }
      if (method === "alipay.trade.refund") {
        if (refundSucceeds) return { code: "10000", outTradeNo: params.bizContent.outTradeNo, tradeNo: params.bizContent.tradeNo };
        throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
      }
      throw new Error(`unexpected ${method}`);
    },
    pageExecute(_m, _hm, params) {
      return `https://openapi-sandbox.dl.alipaydev.com/gateway.do?out_trade_no=${params.bizContent.outTradeNo}`;
    },
  };
  const sandboxOptions = {
    env: { ALIPAY_APP_ID: "2021000122000001", ALIPAY_PRIVATE_KEY: appKeys.privateKey, ALIPAY_PUBLIC_KEY: alipayKeys.publicKey },
    sandboxSdk: timeoutSdk,
    stateFile,
  };
  const sbRail = createAlipayRail(sandboxOptions);
  const sbCo = await sbRail.createCheckout({ kind: "order", amountFen: 30, subject: "Timeout test", channel: "qr" });
  await sbRail.syncTrade(sbCo.outTradeNo);
  await sbRail.bindOrder(sbCo.outTradeNo, "order-timeout", { listingId: "wordlink-inference", units: 1 });
  const ambiguous = await sbRail.refundOrder("order-timeout", { refundFen: 30, reason: "buyer_request" });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.pending, true);
  assert.equal(ambiguous.error, "refund_ambiguous_retry");
  assert.equal(sbRail.getCreditBalance("2088102100007777"), 0);
  assert.equal(sbRail.getOrderPayment("order-timeout").refundedFen, 0);

  const buyer = accountFromKey(generateSecretKey());
  const listingId = "unbound-refund-pending";
  const request = { buyerAgentId: "42", operator: buyer.accountId, input: "run" };
  const { outTradeNo } = await sbRail.createCheckout({
    kind: "order", amountFen: 30, subject: "Unbound timeout", channel: "qr",
    meta: { listingId, buyerAgentId: request.buyerAgentId, operator: request.operator, units: 1, requestHash: requestHashFor(listingId, request.buyerAgentId, request.input) },
  });
  await sbRail.syncTrade(outTradeNo);
  const pending = await sbRail.refundTrade(outTradeNo, { reason: "buyer_request" });
  assert.equal(pending.error, "refund_ambiguous_retry");
  assert.equal(pending.pending, true);

  const reloaded = createAlipayRail(sandboxOptions);
  const synced = await reloaded.syncTrade(outTradeNo);
  assert.equal(synced.status, "PAID");
  assert.equal(synced.refundPending.pending, true);
  assert.equal(synced.refundPending.outRequestNo, pending.outRequestNo);
  assert.equal(synced.refundPending.refundFen, 30);
  assert.equal(JSON.parse(readFileSync(stateFile, "utf8")).ledger.at(-1).type, "REFUND_PENDING");
  assert.equal(reloaded.verifyLedgerChain().ok, true);
  assert.equal((await reloaded.bindOrder(outTradeNo, "must-not-bind")).error, "refund_pending");

  let creates = 0;
  const server = await startServer(createGateway({
    listings: [{ id: listingId, ledgerListingId: "1", alipay: { priceFen: 30 } }],
    chain: {
      ledgerId: LEDGER_ID,
      async getListing() { return { active: true, price: 300_000n, stake: 0n, provider: buyer.accountId, providerAgentId: 5n, settleAsset: CNY_ASSET }; },
    },
    providers: {}, signers: {}, alipay: reloaded,
    internalBuyer: { async createOrder() { creates++; throw new Error("must not create an order"); } },
  }), 0, "127.0.0.1");
  t.after(() => server.close());
  const invoke = () => fetch(`http://127.0.0.1:${server.address().port}/invoke/${listingId}`, {
    method: "POST", headers: { "content-type": "application/json", "x-alipay-trade": outTradeNo }, body: JSON.stringify(request),
  });
  const blocked = await invoke();
  assert.equal(blocked.status, 409);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.error, "refund_pending");
  assert.equal(blockedBody.pending, true);
  assert.deepEqual(blockedBody.refundPending, synced.refundPending);
  assert.equal(reloaded.getTrade(outTradeNo).orderId, null);

  refundSucceeds = true;
  const refund = await reloaded.refundTrade(outTradeNo, { reason: "buyer_request" });
  assert.equal(refund.ok, true);
  assert.equal(refund.outRequestNo, pending.outRequestNo);
  const reconciled = createAlipayRail(sandboxOptions).getTrade(outTradeNo);
  assert.equal(reconciled.status, "REFUNDED");
  assert.equal(reconciled.refundPending, undefined);
  assert.equal((await invoke()).status, 402);
  assert.equal(creates, 0);
});

test("store reloads latest state when stateFile is modified externally under lock", async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "alipay-ext-"));
  const stateFile = path.join(tmpDir, "alipay-payments.json");
  try {
    let t = 1_765_000_000_000;
    const rail1 = createAlipayRail({ env: {}, stateFile, now: () => (t += 100) });
    const rail2 = createAlipayRail({ env: {}, stateFile, now: () => (t += 100) });

    const c1 = await rail1.createCheckout({ kind: "order", amountFen: 20, subject: "External 1" });
    // Ensure mtime shifts discernibly and rail2 writes externally to disk
    const future = new Date(Date.now() + 2000);
    utimesSync(stateFile, future, future);
    const c2 = await rail2.createCheckout({ kind: "order", amountFen: 30, subject: "External 2" });
    const future2 = new Date(Date.now() + 4000);
    utimesSync(stateFile, future2, future2);

    // Next mutation in rail1 reloads disk state first so c2 is NOT clobbered
    await rail1.confirmMockTrade(c1.outTradeNo);
    const reloaded = createAlipayRail({ env: {}, stateFile });
    assert.equal(reloaded.getTrade(c1.outTradeNo)?.status, "PAID");
    assert.equal(reloaded.getTrade(c2.outTradeNo)?.amountFen, 30);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("gateway enforces taskToken auth, refund auth, amtPaymentLink header, OAuth 302, and alipayAccount registration", async () => {
  const keys = makeRsaPair("pkcs8");
  const providerAcct = accountFromKey("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  const buyerAcct = accountFromKey("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
  const strangerAcct = accountFromKey("0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6b6b8d88b2b4ec1564e");

  const rail = createAlipayRail({
    env: {},
  });

  const fp = sha256Hex("wordlink-v1");
  const customFp = sha256Hex("custom text data");
  const listings = [
    { id: "wordlink-inference", name: "WordLink", unit: "call", provider: "wordlink", ledgerListingId: "1", alipay: { priceFen: 10 } },
    { id: "resume-agent", name: "Resume Agent", unit: "step", provider: "custom", custom: { kind: "agent", pack: { instructions: "do", references: [], scripts: [] }, defaultUnits: 2 }, ledgerListingId: "2", alipay: { priceFen: 10 } },
  ];
  const ledgerOrders = new Map([
    ["500", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: ZERO_ACCOUNT, settleAsset: CNY_ASSET, amount: 100_000n, units: 1, unitsUsed: 0, status: 2, requestHash: "0x00" }],
  ]);
  const chain = {
    ledgerId: LEDGER_ID,
    async getListing(id) {
      if (id === 1n) return { provider: providerAcct.address, providerAgentId: 60n, assetType: 1, pricingModel: 0, price: 100_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: fp, active: true, callbackURI: "local://wordlink-inference" };
      if (id === 2n) return { provider: providerAcct.address, providerAgentId: 60n, assetType: 0, pricingModel: 0, price: 100_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: fp, active: true, callbackURI: "local://resume-agent" };
      if (id === 3n) return { provider: providerAcct.address, providerAgentId: 60n, assetType: 3, pricingModel: 1, price: 100_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: customFp, active: true, callbackURI: "custom://data-alipay-1" };
      throw new Error("InvalidListing");
    },
    async getOrder(id) {
      return ledgerOrders.get(String(id));
    },
    async getAgentOwner(id) {
      return BigInt(id) === 61n ? buyerAcct.address : strangerAcct.address;
    },
  };

  let runnerWait;
  const runner = {
    available: true,
    async run() {
      await new Promise(resolve => { runnerWait = resolve; });
      return { result: { report: "ok" }, unitsUsed: 1 };
    },
  };

  const gateway = createGateway({
    listings,
    chain,
    providers: { wordlink: async input => ({ result: { answer: input.prompt }, unitsUsed: 1 }) },
    signers: { [providerAcct.address.toLowerCase()]: providerAcct },
    runner,
    alipay: rail,
    connect: { siteUrl: "http://localhost:5180" },
  });
  const server = await startServer(gateway, 0, "127.0.0.1");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. 402 header amtPaymentLink
    const quoteRes = await fetch(`${base}/invoke/wordlink-inference`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ buyerAgentId: "61", input: { prompt: "hi" }, nonce: "n1" }),
    });
    assert.equal(quoteRes.status, 402);
    const quoteBody = await quoteRes.json();
    assert.ok(quoteRes.headers.get("amtpaymentlink"));
    assert.equal(quoteRes.headers.get("amtpaymentlink"), quoteBody.quote.alipay.amtPaymentLink);

    // Pay and invoke instant call -> returns taskToken once; replay omits taskToken; reusing trade for another request -> 409
    await rail.confirmMockTrade(quoteBody.quote.alipay.outTradeNo);
    const callRes = await fetch(`${base}/invoke/wordlink-inference`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-alipay-trade": quoteBody.quote.alipay.outTradeNo },
      body: JSON.stringify({ buyerAgentId: "61", input: { prompt: "hi" }, nonce: "n1" }),
    });
    assert.equal(callRes.status, 200);
    const callBody = await callRes.json();
    assert.match(callBody.taskToken, /^[0-9a-f]{48}$/);

    const replayRes = await fetch(`${base}/invoke/wordlink-inference`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-alipay-trade": quoteBody.quote.alipay.outTradeNo },
      body: JSON.stringify({ buyerAgentId: "61", input: { prompt: "hi" }, nonce: "n1" }),
    });
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json();
    assert.equal(replayBody.idempotentReplay, true);
    assert.equal(replayBody.taskToken, undefined);

    const boundReuse = await fetch(`${base}/invoke/wordlink-inference`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-alipay-trade": quoteBody.quote.alipay.outTradeNo },
      body: JSON.stringify({ buyerAgentId: "61", input: { prompt: "different" }, nonce: "n1" }),
    });
    assert.equal(boundReuse.status, 409);

    // GET /payments/alipay/orders/:orderId must never leak taskToken and exposes buyerAgentId
    const orderView = await (await fetch(`${base}/payments/alipay/orders/${callBody.orderId}`)).json();
    assert.equal(orderView.taskToken, undefined);
    assert.equal(orderView.buyerAgentId, "61");
    assert.equal(orderView.hasAlipayTrade, true);

    // Mandate fallback returns refundFen (never undefined) and hasAlipayTrade: false
    const mandateView = await (await fetch(`${base}/payments/alipay/orders/500`)).json();
    assert.equal(mandateView.hasAlipayTrade, false);
    assert.equal(mandateView.buyerAgentId, "61");
    assert.equal(mandateView.refunds[0].refundFen, 10);

    // 2. Hosted task 202 issues taskToken; outTradeNo no longer authorizes /tasks/:id/result; taskToken authorizes it
    const taskQuote = await (await fetch(`${base}/invoke/resume-agent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ buyerAgentId: "61", input: { prompt: "check" }, units: 2, nonce: "t1" }),
    })).json();
    await rail.confirmMockTrade(taskQuote.quote.alipay.outTradeNo);
    const taskRes = await fetch(`${base}/invoke/resume-agent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-alipay-trade": taskQuote.quote.alipay.outTradeNo },
      body: JSON.stringify({ buyerAgentId: "61", input: { prompt: "check" }, units: 2, nonce: "t1" }),
    });
    assert.equal(taskRes.status, 202);
    const taskStarted = await taskRes.json();
    assert.match(taskStarted.taskToken, /^[0-9a-f]{48}$/);
    const pubTask = await (await fetch(`${base}/tasks/${taskStarted.orderId}`)).json();
    assert.equal(pubTask.taskToken, undefined);
    runnerWait?.();

    // Old outTradeNo auth must fail 403
    const oldAuth = await fetch(`${base}/tasks/${taskStarted.orderId}/result`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-alipay-trade": taskQuote.quote.alipay.outTradeNo },
      body: JSON.stringify({ outTradeNo: taskQuote.quote.alipay.outTradeNo }),
    });
    assert.equal(oldAuth.status, 403);

    // Valid taskToken collects result
    const tokAuth = await fetch(`${base}/tasks/${taskStarted.orderId}/result`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-task-token": taskStarted.taskToken },
      body: JSON.stringify({}),
    });
    assert.equal(tokAuth.status, 200);
    const tokBody = await tokAuth.json();
    assert.equal(tokBody.result.report, "ok");

    // 3. Refund endpoint requires authorization, validates reason, and returns 409 on failure
    const unauthRefund = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: callBody.orderId, reason: "buyer_request" }),
    });
    assert.equal(unauthRefund.status, 403);
    assert.equal((await unauthRefund.json()).error, "refund_unauthorized");

    const badReasonRefund = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-task-token": callBody.taskToken },
      body: JSON.stringify({ orderId: callBody.orderId, reason: "arbitrary_evil_string" }),
    });
    assert.equal(badReasonRefund.status, 400);
    assert.equal((await badReasonRefund.json()).error, "invalid_reason");

    const strangerSig = await strangerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, callBody.orderId) });
    const badSigRefund = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: callBody.orderId, reason: "buyer_request", signature: strangerSig }),
    });
    assert.equal(badSigRefund.status, 403);

    // Buyer agent owner EIP-191 signature authorizes refund, and second excess refund returns 409
    const buyerSig = await buyerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, callBody.orderId) });
    const okRefund = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: callBody.orderId, reason: "buyer_request", signature: buyerSig }),
    });
    assert.equal(okRefund.status, 200);
    assert.equal((await okRefund.json()).ok, true);

    const excessRefund = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-task-token": callBody.taskToken },
      body: JSON.stringify({ orderId: callBody.orderId, refundFen: 5, reason: "manual" }),
    });
    assert.equal(excessRefund.status, 409);
    assert.equal((await excessRefund.json()).error, "refund_exceeds_paid");

    // 4. OAuth callback defaults to 302 redirect when siteUrl is configured, JSON when format=json
    const cbRedirect = await fetch(`${base}/payments/alipay/oauth/callback?auth_code=mock_buyer&state=st_web`, { redirect: "manual" });
    assert.equal(cbRedirect.status, 302);
    const loc = cbRedirect.headers.get("location");
    assert.match(loc, /^http:\/\/localhost:5180\/world\/#\/\?alipay_oauth=1&ok=1/);
    assert.match(loc, /state=st_web/);
    assert.match(loc, /accountId=alipay%3A2088102100000001/);

    const cbJson = await fetch(`${base}/payments/alipay/oauth/callback?auth_code=mock_buyer&state=st_web&format=json`);
    assert.equal(cbJson.status, 200);
    assert.equal((await cbJson.json()).accountId, "alipay:2088102100000001");

    // 5. Register persists optional alipayAccount
    const regRes = await fetch(`${base}/listings/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "data-alipay-1",
        name: "Alipay Data",
        nameEn: "Alipay Data",
        ledgerListingId: "3",
        alipayAccount: "seller@alipay.sandbox",
        custom: { kind: "text", content: "custom text data" },
      }),
    });
    assert.equal(regRes.status, 201);
    const regBody = await regRes.json();
    assert.equal(regBody.alipayAccount, "seller@alipay.sandbox");
  } finally {
    server.close();
  }
  void keys;
});

test("official A2M Payment-Needed RSA2 signing (PEM + bare PKCS1 DER), sandbox serviceId rules, and Payment-Validation", () => {
  const pkcs8 = makeRsaPair("pkcs8");
  const pkcs1 = makeRsaPair("pkcs1");
  const barePkcs1DerBase64 = pkcs1.privateKey
    .replace(/-----BEGIN RSA PRIVATE KEY-----/g, "")
    .replace(/-----END RSA PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");

  // Config defaults & safeguards: sandbox defaults api_mock_service_id; prod rejects it
  const sbAipay = loadAlipayConfig({
    ALIPAY_APP_ID: "2021000122000001",
    ALIPAY_PRIVATE_KEY: pkcs8.privateKey,
    ALIPAY_PUBLIC_KEY: pkcs8.publicKey,
    ALIPAY_AIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
    ALIPAY_SELLER_ID: "2088102100007777",
    ALIPAY_SELLER_NAME: "AgentLand Official Merchant",
  });
  assert.equal(sbAipay.mode, "dual");
  assert.equal(sbAipay.aipayConfigured, true);
  assert.equal(sbAipay.aipay.serviceId, "api_mock_service_id");
  assert.equal(sbAipay.aipay.sellerId, "2088102100007777");
  assert.equal(sbAipay.aipay.sellerName, "AgentLand Official Merchant");
  assert.equal(sbAipay.aipay.isExactSandboxMode, true);

  const prodRejectedMock = loadAlipayConfig({
    ALIPAY_AIPAY_APP_ID: "2021000199000002",
    ALIPAY_AIPAY_SERVICE_ID: "api_mock_service_id",
    ALIPAY_AIPAY_PRIVATE_KEY: pkcs8.privateKey,
    ALIPAY_AIPAY_PUBLIC_KEY: pkcs8.publicKey,
    ALIPAY_AIPAY_GATEWAY: "https://openapi.alipay.com/gateway.do",
  });
  assert.equal(prodRejectedMock.aipayConfigured, false);
  assert.equal(prodRejectedMock.aipay.isExactSandboxMode, false);

  // Payment-Needed with PEM key
  const builtPem = buildPaymentNeeded({
    outTradeNo: "AL_SIGN_1",
    amountYuan: "1.5",
    resourceId: "wordlink-inference:AL_SIGN_1",
    payBefore: "2026-12-09T23:59:59+08:00",
    goodsName: "AgentLand WordLink x1",
    sellerId: "2088102100007777",
    sellerName: "AgentLand Exchange",
    sellerAppId: "2021000122000001",
    serviceId: "api_mock_service_id",
    privateKey: pkcs8.privateKey,
  });
  assert.equal(builtPem.headerValue.includes("="), false);
  const decoded = JSON.parse(base64UrlDecode(builtPem.headerValue));
  assert.equal(decoded.protocol.out_trade_no, "AL_SIGN_1");
  assert.equal(decoded.protocol.amount, "1.50");
  assert.equal(decoded.protocol.currency, "CNY");
  assert.equal(decoded.protocol.resource_id, "wordlink-inference:AL_SIGN_1");
  assert.equal(decoded.protocol.pay_before, "2026-12-09T23:59:59+08:00");
  assert.equal(decoded.protocol.seller_sign_type, "RSA2");
  assert.equal(decoded.protocol.seller_unique_id, "2088102100007777");
  assert.equal(decoded.method.seller_id, "2088102100007777");
  assert.equal(decoded.method.seller_app_id, "2021000122000001");
  assert.equal(decoded.method.seller_unique_id_key, "seller_id");
  assert.equal(decoded.method.service_id, "api_mock_service_id");

  const expectedContent =
    "amount=1.50&currency=CNY&goods_name=AgentLand WordLink x1&out_trade_no=AL_SIGN_1&pay_before=2026-12-09T23:59:59+08:00&resource_id=wordlink-inference:AL_SIGN_1&seller_id=2088102100007777&service_id=api_mock_service_id";
  assert.equal(
    createVerify("RSA-SHA256").update(expectedContent, "utf8").verify(pkcs8.publicKey, decoded.protocol.seller_signature, "base64"),
    true,
  );

  // Bare Base64 DER PKCS#1 private key support matches PEM verification rules
  const sigDer = generateSellerSignature(
    {
      amount: "1.50",
      currency: "CNY",
      goods_name: "AgentLand WordLink x1",
      out_trade_no: "AL_SIGN_1",
      pay_before: "2026-12-09T23:59:59+08:00",
      resource_id: "wordlink-inference:AL_SIGN_1",
      seller_id: "2088102100007777",
      service_id: "api_mock_service_id",
    },
    barePkcs1DerBase64,
  );
  assert.equal(createVerify("RSA-SHA256").update(expectedContent, "utf8").verify(pkcs1.publicKey, sigDer, "base64"), true);

  // Payment-Validation header encode/decode
  const val = buildPaymentValidation({
    tradeNo: "202612082200140099",
    outTradeNo: "AL_SIGN_1",
    resourceId: "wordlink-inference:AL_SIGN_1",
  });
  assert.equal(val.headerValue.includes("="), false);
  assert.deepEqual(JSON.parse(base64UrlDecode(val.headerValue)), {
    trade_no: "202612082200140099",
    out_trade_no: "AL_SIGN_1",
    validated: true,
    resource_id: "wordlink-inference:AL_SIGN_1",
  });
});

test("official verify rules: active===true, sandbox-only missing amount fallback, resource_id/TTL/trade_no replay guards", async () => {
  const keys = makeRsaPair("pkcs8");
  let clock = 1_765_000_000_000;

  let verifyResponseMode = "inactive_only_verifyResult";
  const makeSdk = () => ({
    async exec(method, params) {
      if (method === "alipay.aipay.agent.payment.precreate") {
        throw new Error("isv.invalid-method"); // verify quoteFor succeeds via local RSA2 Payment-Needed without server precreate
      }
      if (method === "alipay.aipay.agent.payment.verify") {
        if (verifyResponseMode === "inactive_only_verifyResult") {
          return {
            alipay_aipay_agent_payment_verify_response: {
              code: "10000",
              verify_result: true,
              out_trade_no: params.bizContent.outTradeNo,
              trade_no: params.bizContent.tradeNo,
              amount: "0.20",
            },
          };
        }
        if (verifyResponseMode === "missing_amount") {
          return {
            alipay_aipay_agent_payment_verify_response: {
              code: "10000",
              active: true,
              out_trade_no: params.bizContent.outTradeNo,
              trade_no: params.bizContent.tradeNo,
            },
          };
        }
        return {
          alipay_aipay_agent_payment_verify_response: {
            code: "10000",
            active: true,
            out_trade_no: params.bizContent.outTradeNo,
            trade_no: params.bizContent.tradeNo,
            resource_id: params.bizContent.outTradeNo ? `wordlink-inference:${params.bizContent.outTradeNo}` : undefined,
            amount: "0.20",
          },
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  const sbRail = createAlipayRail({
    env: {
      ALIPAY_MODE: "aipay",
      ALIPAY_AIPAY_APP_ID: "2021000122000001",
      ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_AIPAY_PUBLIC_KEY: keys.publicKey,
      ALIPAY_AIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
    },
    aipaySdk: makeSdk(),
    now: () => clock,
  });

  const prodRail = createAlipayRail({
    env: {
      ALIPAY_MODE: "aipay",
      ALIPAY_AIPAY_APP_ID: "2021000199000002",
      ALIPAY_AIPAY_SERVICE_ID: "svc_prod",
      ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_AIPAY_PUBLIC_KEY: keys.publicKey,
      ALIPAY_AIPAY_GATEWAY: "https://openapi.alipay.com/gateway.do",
    },
    aipaySdk: makeSdk(),
    now: () => clock,
  });

  const qSb = await sbRail.quoteFor({
    listing: { id: "wordlink-inference", name: "WordLink", alipay: { priceFen: 10 } },
    buyerAgentId: "2",
    units: 2,
    requestHash: "0xsb_strict",
    payBeforeSeconds: 120,
  });
  assert.ok(qSb.paymentNeeded);
  assert.ok(qSb.resourceId);

  const proofSb = base64UrlEncode({
    protocol: { trade_no: "TR_SB_001", payment_proof: "SIG_SB_001", resource_id: qSb.resourceId },
    out_trade_no: qSb.outTradeNo,
  });

  // 1. active !== true (only verify_result: true) MUST fail
  verifyResponseMode = "inactive_only_verifyResult";
  const noActive = await sbRail.verifyPaymentProof({ proof: proofSb, listingId: "wordlink-inference", requestHash: "0xsb_strict", amountFen: 20, units: 2 });
  assert.equal(noActive.ok, false);

  // 2. Mismatched resource_id fails closed
  const badResProof = base64UrlEncode({ protocol: { trade_no: "TR_SB_001", payment_proof: "SIG_SB_001", resource_id: "wrong:res" }, out_trade_no: qSb.outTradeNo });
  verifyResponseMode = "missing_amount";
  const badRes = await sbRail.verifyPaymentProof({ proof: badResProof, listingId: "wordlink-inference", requestHash: "0xsb_strict", amountFen: 20, units: 2 });
  assert.equal(badRes.ok, false);

  // 3. Missing amount allowed ONLY in exact Sandbox + api_mock_service_id mode, rejected in Prod
  const sbMissingOk = await sbRail.verifyPaymentProof({ proof: proofSb, listingId: "wordlink-inference", requestHash: "0xsb_strict", amountFen: 20, units: 2 });
  assert.equal(sbMissingOk.ok, true);

  const qProd = await prodRail.quoteFor({
    listing: { id: "wordlink-inference", name: "WordLink", alipay: { priceFen: 10 } },
    buyerAgentId: "2",
    units: 2,
    requestHash: "0xprod_strict",
    payBeforeSeconds: 120,
  });
  const proofProd = base64UrlEncode({ protocol: { trade_no: "TR_PROD_001", payment_proof: "SIG_PROD_001" }, out_trade_no: qProd.outTradeNo });
  const prodMissingFail = await prodRail.verifyPaymentProof({ proof: proofProd, listingId: "wordlink-inference", requestHash: "0xprod_strict", amountFen: 20, units: 2 });
  assert.equal(prodMissingFail.ok, false);

  // 4. Cross-order trade_no reuse rejected
  const qSb2 = await sbRail.quoteFor({
    listing: { id: "wordlink-inference", name: "WordLink", alipay: { priceFen: 10 } },
    buyerAgentId: "2",
    units: 2,
    requestHash: "0xsb_strict_second",
    payBeforeSeconds: 120,
  });
  verifyResponseMode = "full";
  const replayTrade = base64UrlEncode({ protocol: { trade_no: "TR_SB_001", payment_proof: "SIG_SB_002" }, out_trade_no: qSb2.outTradeNo });
  const replayBlocked = await sbRail.verifyPaymentProof({ proof: replayTrade, listingId: "wordlink-inference", requestHash: "0xsb_strict_second", amountFen: 20, units: 2 });
  assert.equal(replayBlocked.ok, false);
  assert.match(replayBlocked.reason, /trade_no/);

  // 5. Expired pay_before rejected on UNFULFILLED trade
  clock += 300_000; // +300s > 120s pay_before
  const expiredProof = base64UrlEncode({ protocol: { trade_no: "TR_SB_EXP", payment_proof: "SIG_SB_EXP" }, out_trade_no: qSb2.outTradeNo });
  const expiredFail = await sbRail.verifyPaymentProof({ proof: expiredProof, listingId: "wordlink-inference", requestHash: "0xsb_strict_second", amountFen: 20, units: 2 });
  assert.equal(expiredFail.ok, false);
  assert.match(expiredFail.reason, /pay_before/);
});

test("gateway full Agent Pay A2M 402 flow, 502 fulfillment.confirm retry idempotency, Payment-Validation, and cashier_url checkout", async () => {
  const keys = makeRsaPair("pkcs8");
  const providerAcct = accountFromKey("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  let issuedOutTradeNo = null;
  let confirmCalls = 0;
  let execCount = 0;

  const stubSdk = {
    async exec(method, params) {
      if (method === "alipay.aipay.agent.payment.precreate") {
        return { code: "10000", outTradeNo: params.bizContent.outTradeNo, amtPrePayId: "PREPAY_A2M_1", amtPaymentLink: "https://aipay.alipay.com/PREPAY_A2M_1" };
      }
      if (method === "alipay.aipay.agent.payment.verify") {
        return {
          alipay_aipay_agent_payment_verify_response: {
            code: "10000",
            active: true,
            trade_no: "202612092200149999",
            out_trade_no: issuedOutTradeNo,
            amount: "0.10",
            buyer_id: "2088102100004444",
          },
        };
      }
      if (method === "alipay.aipay.agent.fulfillment.confirm") {
        confirmCalls++;
        if (confirmCalls === 1) {
          return {
            alipay_aipay_agent_fulfillment_confirm_response: {
              code: "40004",
              sub_code: "ACQ.SYSTEM_ERROR",
              sub_msg: "transient upstream error",
            },
          };
        }
        return {
          alipay_aipay_agent_fulfillment_confirm_response: {
            code: "10000",
            trade_no: params.bizContent.trade_no,
          },
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  };

  const rail = createAlipayRail({
    env: {
      ALIPAY_MODE: "dual",
      ALIPAY_APP_ID: "2021000122000001",
      ALIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_PUBLIC_KEY: keys.publicKey,
      ALIPAY_AIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
      ALIPAY_SELLER_ID: "2088102100004321",
    },
    sandboxSdk: {
      pageExecute() { return "https://openapi-sandbox.dl.alipaydev.com/gateway.do?mock=1"; },
      async exec(method, params) {
        if (method === "alipay.trade.precreate") {
          return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: `https://qr.alipay.com/${params.bizContent.outTradeNo}` };
        }
        throw new Error(`unexpected sb ${method}`);
      },
      pageExecute(_m, _h, params) {
        return `https://openapi-sandbox.dl.alipaydev.com/gateway.do?out_trade_no=${params.bizContent.outTradeNo}&sign=mock`;
      },
      checkNotifySignV2() {
        return true;
      },
    },
    aipaySdk: stubSdk,
  });

  const fp = sha256Hex("wordlink-v1");
  const listings = [{ id: "wordlink-inference", name: "WordLink", unit: "call", provider: "wordlink", ledgerListingId: "1", alipay: { priceFen: 10 } }];
  const chain = {
    ledgerId: LEDGER_ID,
    async getListing() {
      return { provider: providerAcct.address, providerAgentId: 60n, assetType: 1, pricingModel: 0, price: 100_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: fp, active: true, callbackURI: "local://wordlink-inference" };
    },
  };

  const gateway = createGateway({
    listings,
    chain,
    providers: {
      wordlink: async input => {
        execCount++;
        return { result: { answer: `echo:${input.prompt}` }, unitsUsed: 1 };
      },
    },
    signers: { [providerAcct.address.toLowerCase()]: providerAcct },
    alipay: rail,
    connect: { siteUrl: "http://localhost:5180", publicUrl: "http://127.0.0.1:8787" },
  });
  const server = await startServer(gateway, 0, "127.0.0.1");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // 1. 402 exposes Payment-Needed + Payment-Validation in CORS and decodes RSA2 Payment-Needed
    const reqBody = { buyerAgentId: "2", input: { prompt: "agent-pay" }, nonce: "a2m_n1" };
    const r402 = await fetch(`${base}/invoke/wordlink-inference`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reqBody),
    });
    assert.equal(r402.status, 402);
    const expose = r402.headers.get("access-control-expose-headers") || "";
    assert.match(expose, /Payment-Needed/);
    assert.match(expose, /Payment-Validation/);
    const pnHeader = r402.headers.get("payment-needed");
    assert.ok(pnHeader);
    const pn = JSON.parse(base64UrlDecode(pnHeader));
    issuedOutTradeNo = pn.protocol.out_trade_no;
    assert.equal(pn.protocol.amount, "0.10");
    assert.equal(pn.protocol.seller_unique_id, "2088102100004321");
    assert.equal(pn.method.service_id, "api_mock_service_id");

    // Verify seller_signature against merchant public key
    const signStr = Object.entries({
      amount: pn.protocol.amount,
      currency: pn.protocol.currency,
      goods_name: pn.method.goods_name,
      out_trade_no: pn.protocol.out_trade_no,
      pay_before: pn.protocol.pay_before,
      resource_id: pn.protocol.resource_id,
      seller_id: pn.method.seller_id,
      service_id: pn.method.service_id,
    }).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join("&");
    assert.equal(createVerify("RSA-SHA256").update(signStr, "utf8").verify(keys.publicKey, pn.protocol.seller_signature, "base64"), true);

    // 2. Submit official Payment-Proof WITHOUT out_trade_no -> 1st confirm fails (502), retry skips provider -> 200 + Payment-Validation, 3rd repeat is idempotent
    const officialProof = base64UrlEncode({
      protocol: { trade_no: "202612092200149999", payment_proof: "OFFICIAL_SIG_PROOF" },
      method: { client_session: "CS_OFFICIAL_01" },
    });

    const rFailConfirm = await fetch(`${base}/invoke/wordlink-inference`, {
      method: "POST",
      headers: { "content-type": "application/json", "Payment-Proof": officialProof },
      body: JSON.stringify(reqBody),
    });
    assert.equal(rFailConfirm.status, 502);
    const failBody = await rFailConfirm.json();
    assert.equal(failBody.error, "fulfillment_confirm_failed");
    assert.equal(failBody.retryable, true);
    assert.match(failBody.taskToken, /^[0-9a-f]{48}$/); // one-time taskToken issued on 502 so buyer can authorize refund/retry
    assert.equal(execCount, 1);
    assert.equal(confirmCalls, 1);

    const rRetryOk = await fetch(`${base}/invoke/wordlink-inference`, {
      method: "POST",
      headers: { "content-type": "application/json", "Payment-Proof": officialProof },
      body: JSON.stringify(reqBody),
    });
    assert.equal(rRetryOk.status, 200);
    assert.equal(execCount, 1); // provider MUST NOT run again
    assert.equal(confirmCalls, 2);
    const okBody = await rRetryOk.json();
    assert.equal(okBody.fulfillment_confirmed, true);
    assert.equal(okBody.already_fulfilled, false);
    assert.equal(okBody.result.answer, "echo:agent-pay");
    assert.equal(okBody.taskToken, undefined); // already issued once on the 502 response
    const pvHeader = rRetryOk.headers.get("payment-validation");
    assert.ok(pvHeader);
    assert.deepEqual(JSON.parse(base64UrlDecode(pvHeader)), {
      trade_no: "202612092200149999",
      out_trade_no: issuedOutTradeNo,
      validated: true,
      resource_id: pn.protocol.resource_id,
    });

    const rRepeat = await fetch(`${base}/invoke/wordlink-inference`, {
      method: "POST",
      headers: { "content-type": "application/json", "Payment-Proof": officialProof },
      body: JSON.stringify(reqBody),
    });
    assert.equal(rRepeat.status, 200);
    assert.equal(execCount, 1);
    assert.equal(confirmCalls, 2); // Alipay confirm MUST NOT be called again
    const repBody = await rRepeat.json();
    assert.equal(repBody.fulfillment_confirmed, true);
    assert.equal(repBody.already_fulfilled, true);
    assert.equal(repBody.taskToken, undefined); // subsequent replay must omit taskToken
    assert.ok(rRepeat.headers.get("payment-validation"));

    // 3. Cashier Takeover endpoint returns cashier_url & result_endpoint
    const coRes = await fetch(`${base}/payments/alipay/checkout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "order", amountFen: 10, subject: "AgentLand Cashier", channel: "page" }),
    });
    assert.equal(coRes.status, 200);
    const coBody = await coRes.json();
    assert.ok(coBody.cashier_url?.includes("openapi-sandbox.dl.alipaydev.com"));
    assert.equal(coBody.cashier_url, coBody.checkoutUrl);
    assert.equal(coBody.result_endpoint, `http://127.0.0.1:8787/payments/alipay/status/${encodeURIComponent(coBody.outTradeNo)}`);
  } finally {
    server.close();
  }
});

test("dual channel isolation, forged Payment-Proof rejection, explicit prod guard, unified TTL, confirm coalescing, and restart recovery", async () => {
  const keys = makeRsaPair("pkcs8");
  const providerAcct = accountFromKey("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  const buyerAcct = accountFromKey("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");

  // 1. Explicit ALIPAY_MODE=aipay/dual with api_mock_service_id on prod gateway throws immediately
  assert.throws(
    () =>
      loadAlipayConfig({
        ALIPAY_MODE: "aipay",
        ALIPAY_AIPAY_APP_ID: "2021000199000002",
        ALIPAY_AIPAY_SERVICE_ID: "api_mock_service_id",
        ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_AIPAY_PUBLIC_KEY: keys.publicKey,
        ALIPAY_AIPAY_GATEWAY: "https://openapi.alipay.com/gateway.do",
      }),
    /api_mock_service_id/,
  );

  // 2. Sandbox-only mode omits Payment-Needed header (does not advertise unusable A2M bill)
  const sbOnlyRail = createAlipayRail({
    env: { ALIPAY_MODE: "sandbox", ALIPAY_APP_ID: "2021000122000001", ALIPAY_PRIVATE_KEY: keys.privateKey, ALIPAY_PUBLIC_KEY: keys.publicKey },
    sandboxSdk: {
      pageExecute() { return "https://openapi-sandbox.dl.alipaydev.com/gateway.do?mock=1"; },
      async exec(method, params) {
        if (method === "alipay.trade.precreate") return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: "https://qr.alipay.com/sb" };
        return { code: "10000" };
      },
      pageExecute(_m, _h, params) {
        return `https://openapi-sandbox.dl.alipaydev.com/gateway.do?out_trade_no=${params.bizContent.outTradeNo}`;
      },
      checkNotifySignV2() { return true; },
    },
  });
  const sbOnlyQuote = await sbOnlyRail.quoteFor({ listing: { id: "wordlink-inference", name: "WordLink", alipay: { priceFen: 10 } }, buyerAgentId: "2", units: 1, requestHash: "0xsbonly" });
  assert.equal(sbOnlyQuote.paymentNeeded, undefined);

  // 3. Dual mode: Sandbox QR/Page payment sets channel='sandbox', NEVER calls A2M fulfillment.confirm, and forged Payment-Proof fails;
  //    unified TTL matches precreate, missing out_trade_no from Alipay fails, PENDING_CONFIRM survives active:false + timeout + concurrent confirm coalescing!
  let clock = 1_765_000_000_000;
  let precreatePayBefore = null;
  let confirmCalls = 0;
  let verifyMode = "ok";
  let confirmShouldHangThenFail = false;

  const dualSdk = {
    async exec(method, params) {
      if (method === "alipay.aipay.agent.payment.precreate") {
        precreatePayBefore = params.bizContent.payBefore;
        return { code: "10000", outTradeNo: params.bizContent.outTradeNo, amtPrePayId: "PREPAY_DUAL", amtPaymentLink: "https://aipay.alipay.com/PREPAY_DUAL" };
      }
      if (method === "alipay.aipay.agent.payment.verify") {
        if (verifyMode === "missing_out_trade_no") {
          return { alipay_aipay_agent_payment_verify_response: { code: "10000", active: true, trade_no: "TR_NO_OTN", amount: "0.10" } };
        }
        if (verifyMode === "inactive_after_confirm") {
          return { alipay_aipay_agent_payment_verify_response: { code: "10000", active: false, out_trade_no: params.bizContent.outTradeNo, trade_no: "TR_A2M_RECOVER", amount: "0.10" } };
        }
        return {
          alipay_aipay_agent_payment_verify_response: {
            code: "10000",
            active: true,
            trade_no: params.bizContent.tradeNo || "TR_A2M_RECOVER",
            out_trade_no: params.bizContent.outTradeNo,
            amount: "0.10",
          },
        };
      }
      if (method === "alipay.aipay.agent.fulfillment.confirm") {
        confirmCalls++;
        if (confirmShouldHangThenFail) {
          await new Promise(r => setTimeout(r, 25));
          return { alipay_aipay_agent_fulfillment_confirm_response: { code: "40004", sub_code: "ACQ.TIMEOUT" } };
        }
        await new Promise(r => setTimeout(r, 25));
        return { alipay_aipay_agent_fulfillment_confirm_response: { code: "10000", trade_no: params.bizContent.trade_no } };
      }
      throw new Error(`unexpected aipay ${method}`);
    },
  };

  const dualSbSdk = {
    async exec(method, params) {
      if (method === "alipay.trade.precreate") return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: `https://qr.alipay.com/${params.bizContent.outTradeNo}` };
      if (method === "alipay.trade.query") {
        return { code: "10000", outTradeNo: params.bizContent.outTradeNo, tradeNo: "SB_TRADE_9001", tradeStatus: "TRADE_SUCCESS", totalAmount: "0.10", buyerUserId: "2088102100001111" };
      }
      if (method === "alipay.trade.refund") return { code: "10000", fundChange: "Y" };
      throw new Error(`unexpected sb ${method}`);
    },
    pageExecute(_m, _h, params) {
      return `https://openapi-sandbox.dl.alipaydev.com/gateway.do?out_trade_no=${params.bizContent.outTradeNo}`;
    },
    checkNotifySignV2() { return true; },
  };

  const dualRail = createAlipayRail({
    env: {
      ALIPAY_MODE: "dual",
      ALIPAY_APP_ID: "2021000122000001",
      ALIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_PUBLIC_KEY: keys.publicKey,
      ALIPAY_AIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
    },
    sandboxSdk: dualSbSdk,
    aipaySdk: dualSdk,
    now: () => clock,
  });

  // Sandbox quote -> check unified TTL -> pay via syncTrade -> channel='sandbox' -> confirmFulfillment skips A2M confirm -> Payment-Proof bypassed attempt rejected
  const qDualSb = await dualRail.quoteFor({ listing: { id: "wordlink-inference", name: "WordLink", alipay: { priceFen: 10 } }, buyerAgentId: "2", units: 1, requestHash: "0xdualsb", payBeforeSeconds: 1800 });
  const pnSb = JSON.parse(base64UrlDecode(qDualSb.paymentNeeded));
  assert.equal(pnSb.protocol.pay_before.slice(0, 19).replace("T", " "), precreatePayBefore);

  const syncedSb = await dualRail.syncTrade(qDualSb.outTradeNo);
  assert.equal(syncedSb.status, "PAID");
  assert.equal(dualRail.getTrade(qDualSb.outTradeNo).channel, "sandbox");

  // Confirm fulfillment for Sandbox trade MUST NOT call A2M confirm
  const sbConfirm = await dualRail.confirmFulfillment({ outTradeNo: qDualSb.outTradeNo, tradeNo: "SB_TRADE_9001", cachedDelivery: { ok: true } });
  assert.equal(sbConfirm.ok, true);
  assert.equal(confirmCalls, 0);

  // Forged Payment-Proof against Sandbox-paid trade MUST FAIL (no dual bypass!)
  const forgedProof = base64UrlEncode({ protocol: { trade_no: "FAKE_TRADE_001", payment_proof: "FORGED" }, out_trade_no: qDualSb.outTradeNo });
  verifyMode = "missing_out_trade_no"; // even if SDK tries, response missing out_trade_no also fails
  const bypassAttempt = await dualRail.verifyPaymentProof({ proof: forgedProof, listingId: "wordlink-inference", requestHash: "0xdualsb", amountFen: 10, units: 1, buyerAgentId: "2" });
  assert.equal(bypassAttempt.ok, false);

  // Missing out_trade_no in verify response fails closed even when proof omits/includes outTradeNo
  const qA2mMissingOtn = await dualRail.quoteFor({ listing: { id: "wordlink-inference", name: "WordLink", alipay: { priceFen: 10 } }, buyerAgentId: "2", units: 1, requestHash: "0xmiss_otn" });
  const missingOtnRes = await dualRail.verifyPaymentProof({
    proof: base64UrlEncode({ protocol: { trade_no: "TR_NO_OTN", payment_proof: "SIG_NO_OTN" }, out_trade_no: qA2mMissingOtn.outTradeNo }),
    listingId: "wordlink-inference",
    requestHash: "0xmiss_otn",
    amountFen: 10,
    units: 1,
  });
  assert.equal(missingOtnRes.ok, false);
  assert.match(missingOtnRes.reason, /out_trade_no/);

  // PENDING_CONFIRM recovery with expired pay_before + Alipay active:false after ambiguous confirm timeout + concurrent confirmFulfillment coalescing
  verifyMode = "ok";
  const qRec = await dualRail.quoteFor({ listing: { id: "wordlink-inference", name: "WordLink", alipay: { priceFen: 10 } }, buyerAgentId: "2", units: 1, requestHash: "0xrec_pending", payBeforeSeconds: 120 });
  const recProof = base64UrlEncode({ protocol: { trade_no: "TR_A2M_RECOVER", payment_proof: "REAL_SIG_REC" }, out_trade_no: qRec.outTradeNo });
  const vRec1 = await dualRail.verifyPaymentProof({ proof: recProof, listingId: "wordlink-inference", requestHash: "0xrec_pending", amountFen: 10, units: 1 });
  assert.equal(vRec1.ok, true);

  confirmShouldHangThenFail = true;
  const f1 = await dualRail.confirmFulfillment({ outTradeNo: qRec.outTradeNo, tradeNo: "TR_A2M_RECOVER", cachedDelivery: { answer: "cached" } });
  assert.equal(f1.ok, false);
  assert.equal(confirmCalls, 1);

  // Advance clock past pay_before AND simulate Alipay returning active:false because confirm landed upstream while response timed out
  clock += 300_000;
  verifyMode = "inactive_after_confirm";
  const wrongProofAfterConfirm = base64UrlEncode({ protocol: { trade_no: "TR_A2M_RECOVER", payment_proof: "DIFFERENT_PROOF" }, out_trade_no: qRec.outTradeNo });
  assert.equal((await dualRail.verifyPaymentProof({ proof: wrongProofAfterConfirm, listingId: "wordlink-inference", requestHash: "0xrec_pending", amountFen: 10, units: 1 })).ok, false);
  const vRecRetry = await dualRail.verifyPaymentProof({ proof: recProof, listingId: "wordlink-inference", requestHash: "0xrec_pending", amountFen: 10, units: 1 });
  assert.equal(vRecRetry.ok, true);
  assert.equal(vRecRetry.idempotent, true);

  // Two concurrent confirmFulfillment calls coalesce into ONE Alipay SDK call
  confirmShouldHangThenFail = false;
  const [cA, cB] = await Promise.all([
    dualRail.confirmFulfillment({ outTradeNo: qRec.outTradeNo, tradeNo: "TR_A2M_RECOVER", cachedDelivery: { answer: "cached" } }),
    dualRail.confirmFulfillment({ outTradeNo: qRec.outTradeNo, tradeNo: "TR_A2M_RECOVER", cachedDelivery: { answer: "cached" } }),
  ]);
  assert.equal(cA.ok, true);
  assert.equal(cB.ok, true);
  assert.equal(confirmCalls, 2); // incremented only once for both concurrent calls!

  // 4. Hosted task concurrency lock + restart recovery (taskTokenHash) + x-forwarded-proto https
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "agentland-restart-"));
  const stateFile = path.join(tmpDir, "alipay.json");
  try {
    let workerRuns = 0;
    const fp = sha256Hex("wordlink-v1");
    const listings = [{ id: "resume-agent", name: "Resume Agent", unit: "step", provider: "custom", custom: { kind: "agent", pack: { instructions: "do", references: [], scripts: [] }, defaultUnits: 2 }, ledgerListingId: "2", alipay: { priceFen: 10 } }];
    const chain = {
      ledgerId: LEDGER_ID,
      async getListing() {
        return { provider: providerAcct.address, providerAgentId: 60n, assetType: 0, pricingModel: 0, price: 100_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: fp, active: true, callbackURI: "local://resume-agent" };
      },
      async getAgentOwner() { return buyerAcct.address; },
    };
    let releaseWorker;
    const runner = {
      available: true,
      async run() {
        workerRuns++;
        await new Promise(r => { releaseWorker = r; });
        return { result: { report: "persisted-report" }, unitsUsed: 1 };
      },
    };
    const rail1 = createAlipayRail({ env: {}, stateFile });
    const gw1 = createGateway({ listings, chain, providers: {}, signers: { [providerAcct.address.toLowerCase()]: providerAcct }, runner, alipay: rail1, connect: { siteUrl: "http://localhost:5180" } });
    const srv1 = await startServer(gw1, 0, "127.0.0.1");
    const base1 = `http://127.0.0.1:${srv1.address().port}`;
    let savedOrderId, savedTaskToken;
    try {
      // Proxy headers Host + X-Forwarded-Proto=https reflected in result_endpoint when publicUrl is unset (use node:http because Fetch forbids setting Host header)
      const httpsCo = await new Promise((resolve, reject) => {
        const u = new URL(`${base1}/payments/alipay/checkout`);
        const req = http.request(
          u,
          {
            method: "POST",
            headers: { "content-type": "application/json", host: "pay.example.com", "x-forwarded-proto": "https" },
          },
          res => {
            let buf = "";
            res.on("data", c => { buf += c; });
            res.on("end", () => resolve(JSON.parse(buf)));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ kind: "order", amountFen: 20, subject: "HTTPS Proxy Check", channel: "page" }));
      });
      assert.ok(httpsCo.result_endpoint.startsWith("https://pay.example.com/payments/alipay/status/"));

      const taskReq = { buyerAgentId: "2", input: { prompt: "restart check" }, units: 2, nonce: "rst_1" };
      const qTask = await (await fetch(`${base1}/invoke/resume-agent`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(taskReq) })).json();
      await rail1.confirmMockTrade(qTask.quote.alipay.outTradeNo);

      // Fire two concurrent startTask invocations -> worker runs ONLY ONCE; taskToken issued ONLY ONCE
      const [sA, sB] = await Promise.all([
        fetch(`${base1}/invoke/resume-agent`, { method: "POST", headers: { "content-type": "application/json", "x-alipay-trade": qTask.quote.alipay.outTradeNo }, body: JSON.stringify(taskReq) }),
        fetch(`${base1}/invoke/resume-agent`, { method: "POST", headers: { "content-type": "application/json", "x-alipay-trade": qTask.quote.alipay.outTradeNo }, body: JSON.stringify(taskReq) }),
      ]);
      const [bA, bB] = await Promise.all([sA.json(), sB.json()]);
      assert.equal(sA.status, 202);
      assert.equal(sB.status, 202);
      assert.equal(bA.orderId, bB.orderId);
      savedOrderId = bA.orderId;
      const tokensIssued = [bA.taskToken, bB.taskToken].filter(Boolean);
      assert.equal(tokensIssued.length, 1);
      savedTaskToken = tokensIssued[0];

      // Finish worker and verify order view never leaks taskTokenHash
      await new Promise(r => setTimeout(r, 20));
      releaseWorker?.();
      await new Promise(r => setTimeout(r, 40));
      assert.equal(workerRuns, 1);

      const orderView = await (await fetch(`${base1}/payments/alipay/orders/${savedOrderId}`)).json();
      assert.equal(orderView.taskToken, undefined);
      assert.equal(orderView.taskTokenHash, undefined);
      assert.equal(orderView.extra?.taskTokenHash, undefined);
    } finally {
      srv1.close();
    }

    // Restart fresh gateway against same stateFile -> /tasks/:id/result & /payments/alipay/refund still work with savedTaskToken!
    const rail2 = createAlipayRail({ env: {}, stateFile });
    const gw2 = createGateway({ listings, chain, providers: {}, signers: { [providerAcct.address.toLowerCase()]: providerAcct }, runner, alipay: rail2 });
    const srv2 = await startServer(gw2, 0, "127.0.0.1");
    const base2 = `http://127.0.0.1:${srv2.address().port}`;
    try {
      const pubAfterRestart = await (await fetch(`${base2}/tasks/${savedOrderId}`)).json();
      assert.equal(pubAfterRestart.status, "completed");
      assert.equal(pubAfterRestart.result, undefined);

      const unauthCollect = await fetch(`${base2}/tasks/${savedOrderId}/result`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) });
      assert.equal(unauthCollect.status, 403);

      const okCollect = await fetch(`${base2}/tasks/${savedOrderId}/result`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-task-token": savedTaskToken },
        body: JSON.stringify({}),
      });
      assert.equal(okCollect.status, 200);
      assert.ok(okCollect.headers.get("payment-validation"));
      const collected = await okCollect.json();
      assert.equal(collected.result.report, "persisted-report");
      assert.equal(collected.fulfillment_confirmed, true);

      const okRefundAfterRestart = await fetch(`${base2}/payments/alipay/refund`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-task-token": savedTaskToken },
        body: JSON.stringify({ orderId: savedOrderId, refundFen: 5, reason: "buyer_request" }),
      });
      assert.equal(okRefundAfterRestart.status, 200);
      assert.equal((await okRefundAfterRestart.json()).ok, true);
    } finally {
      srv2.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("OAuth redirect_uri isolation, server-side OAuth state CSRF protection, and AI Pay cert inheritance", async () => {
  const keys = makeRsaPair("pkcs8");
  let nowMs = 1_700_000_000_000;
  let exchanges = 0;
  const stubOAuthSdk = {
    async exec(method) {
      if (method === "alipay.system.oauth.token") {
        exchanges++;
        return { accessToken: "tok_abc", userId: "2088102177778888", openId: "open_777" };
      }
      if (method === "alipay.user.info.share") {
        return { code: "10000", userId: "2088102177778888", nickName: "Real User" };
      }
      throw new Error(`unexpected ${method}`);
    },
  };

  // 1. ALIPAY_RETURN_URL must never leak into oauthAuthorizeUrl; ALIPAY_OAUTH_REDIRECT_URI overrides gateway host
  const railExplicit = createAlipayRail({
    env: {
      ALIPAY_APP_ID: "2021000122000001",
      ALIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_PUBLIC_KEY: keys.publicKey,
      ALIPAY_RETURN_URL: "https://gw.example.com/payments/alipay/return",
      ALIPAY_OAUTH_REDIRECT_URI: "https://gw.example.com/payments/alipay/oauth/callback",
    },
    now: () => nowMs,
    sandboxSdk: stubOAuthSdk,
  });
  const s1 = await railExplicit.oauthStart("st_explicit", { redirectUri: "http://ignored.local/payments/alipay/oauth/callback" });
  const u1 = new URL(s1.url);
  assert.equal(u1.searchParams.get("redirect_uri"), "https://gw.example.com/payments/alipay/oauth/callback");
  assert.equal(u1.searchParams.get("state"), "st_explicit");

  // Missing, unknown, or expired state must fail closed before calling alipay.system.oauth.token
  const missingState = await railExplicit.oauthCallback("code_1");
  assert.equal(missingState.ok, false);
  assert.equal(missingState.error, "invalid_oauth_state");
  assert.equal(exchanges, 0);

  const unknownState = await railExplicit.oauthCallback("code_1", "unknown_st");
  assert.equal(unknownState.ok, false);
  assert.equal(unknownState.error, "invalid_oauth_state");
  assert.equal(exchanges, 0);

  // Valid one-time state passes, then replay of the same state fails
  const okRes = await railExplicit.oauthCallback("code_1", "st_explicit");
  assert.equal(okRes.ok, true);
  assert.equal(okRes.nickName, "Real User");
  assert.equal(exchanges, 1);

  const replayRes = await railExplicit.oauthCallback("code_1", "st_explicit");
  assert.equal(replayRes.ok, false);
  assert.equal(replayRes.error, "invalid_oauth_state");
  assert.equal(exchanges, 1);

  // Expired state fails closed
  await railExplicit.oauthStart("st_exp");
  nowMs += 11 * 60_000;
  const expiredRes = await railExplicit.oauthCallback("code_2", "st_exp");
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.error, "invalid_oauth_state");
  assert.equal(exchanges, 1);

  // When ALIPAY_OAUTH_REDIRECT_URI is omitted, fallback default uses /payments/alipay/oauth/callback (never RETURN_URL)
  const railDefault = createAlipayRail({
    env: {
      ALIPAY_APP_ID: "2021000122000001",
      ALIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_PUBLIC_KEY: keys.publicKey,
      ALIPAY_RETURN_URL: "https://gw.example.com/payments/alipay/return",
    },
    sandboxSdk: stubOAuthSdk,
  });
  const sDefault = await railDefault.oauthStart("st_def");
  assert.equal(new URL(sDefault.url).searchParams.get("redirect_uri"), "http://127.0.0.1:8787/payments/alipay/oauth/callback");

  // Gateway OAuth routes: /oauth/start infers host callback when env var unset; /oauth/callback JSON returns 400 on bad state
  const chain = { ledgerId: LEDGER_ID, async getListing() { return null; } };
  const gw = createGateway({ listings: [], chain, providers: {}, signers: {}, alipay: railDefault, connect: { publicUrl: "https://api.agentland.test" } });
  const srv = await startServer(gw, 0, "127.0.0.1");
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const startResp = await (await fetch(`${base}/payments/alipay/oauth/start?state=st_gw`)).json();
    assert.equal(new URL(startResp.url).searchParams.get("redirect_uri"), "https://api.agentland.test/payments/alipay/oauth/callback");

    const badCb = await fetch(`${base}/payments/alipay/oauth/callback?auth_code=abc&state=wrong_state&format=json`);
    assert.equal(badCb.status, 400);
    assert.equal((await badCb.json()).error, "invalid_oauth_state");

    const goodCb = await fetch(`${base}/payments/alipay/oauth/callback?auth_code=abc&state=st_gw&format=json`);
    assert.equal(goodCb.status, 200);
    assert.equal((await goodCb.json()).ok, true);
  } finally {
    srv.close();
  }

  // AI Pay cert-mode inheritance: inherits shared certs when ALIPAY_AIPAY_APP_ID omitted, does not when different appId set
  const sharedCertCfg = loadAlipayConfig({
    ALIPAY_APP_ID: "2021000122000001",
    ALIPAY_PRIVATE_KEY: keys.privateKey,
    ALIPAY_APP_CERT_PATH: "/certs/app.crt",
    ALIPAY_PUBLIC_CERT_PATH: "/certs/alipay.crt",
    ALIPAY_ROOT_CERT_PATH: "/certs/root.crt",
    ALIPAY_AIPAY_SERVICE_ID: "svc_cert",
  });
  assert.equal(sharedCertCfg.sandboxConfigured, true);
  assert.equal(sharedCertCfg.aipayConfigured, true);
  assert.equal(sharedCertCfg.aipay.certConfigured, true);
  assert.equal(sharedCertCfg.aipay.appCertPath, "/certs/app.crt");

  const splitAppNoCertCfg = loadAlipayConfig({
    ALIPAY_APP_ID: "2021000122000001",
    ALIPAY_PRIVATE_KEY: keys.privateKey,
    ALIPAY_APP_CERT_PATH: "/certs/app.crt",
    ALIPAY_PUBLIC_CERT_PATH: "/certs/alipay.crt",
    ALIPAY_ROOT_CERT_PATH: "/certs/root.crt",
    ALIPAY_AIPAY_APP_ID: "2021000999000002",
    ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
    ALIPAY_AIPAY_SERVICE_ID: "svc_other",
  });
  assert.equal(splitAppNoCertCfg.aipay.certConfigured, false);
  assert.equal(splitAppNoCertCfg.aipayConfigured, false);

  const splitAppOwnCertCfg = loadAlipayConfig({
    ALIPAY_APP_ID: "2021000122000001",
    ALIPAY_PRIVATE_KEY: keys.privateKey,
    ALIPAY_AIPAY_APP_ID: "2021000999000002",
    ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
    ALIPAY_AIPAY_SERVICE_ID: "svc_other",
    ALIPAY_AIPAY_APP_CERT_PATH: "/certs2/app.crt",
    ALIPAY_AIPAY_PUBLIC_CERT_PATH: "/certs2/alipay.crt",
    ALIPAY_AIPAY_ROOT_CERT_PATH: "/certs2/root.crt",
  });
  assert.equal(splitAppOwnCertCfg.aipay.certConfigured, true);
  assert.equal(splitAppOwnCertCfg.aipayConfigured, true);
});

test("enterprise split (alipay.trade.order.settle), uni.transfer payout, and POST /payments/alipay/payout auth", async () => {
  const keys = makeRsaPair("pkcs8");
  const sellerAcct = accountFromKey("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
  const otherAcct = accountFromKey("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "alipay-enterprise-"));
  const appCert = path.join(tmpDir, "appCert.crt");
  const pubCert = path.join(tmpDir, "alipayCert.crt");
  const rootCert = path.join(tmpDir, "alipayRootCert.crt");
  writeFileSync(appCert, "app-cert");
  writeFileSync(pubCert, "pub-cert");
  writeFileSync(rootCert, "root-cert");

  let nextSettleResponse = null;
  let nextTransferResponse = null;
  const execCalls = [];
  const stubEnterpriseSdk = {
    async exec(method, params) {
      execCalls.push({ method, params });
      if (method === "alipay.trade.order.settle") {
        if (nextSettleResponse) {
          const res = nextSettleResponse;
          nextSettleResponse = null;
          return res;
        }
        return { code: "10000", tradeNo: params.bizContent.tradeNo, settleNo: "STL_20261209_001" };
      }
      if (method === "alipay.fund.trans.uni.transfer") {
        if (nextTransferResponse) {
          const res = nextTransferResponse;
          nextTransferResponse = null;
          return res;
        }
        return {
          code: "10000",
          outBizNo: params.bizContent.outBizNo,
          orderId: "20261209110070001",
          payFundOrderId: "20261209000080001",
          status: "SUCCESS",
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  };

  try {
    // 1. Default without ALIPAY_ENTERPRISE_SPLIT uses platform_escrow_ledger
    const defaultRail = createAlipayRail({
      env: {
        ALIPAY_APP_ID: "2021000122000001",
        ALIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_PUBLIC_KEY: keys.publicKey,
      },
      sandboxSdk: stubEnterpriseSdk,
    });
    await defaultRail.bindOrder("AL_DEFAULT_1", "101", { status: "PAID", paidFen: 100, tradeNo: "TR_DEFAULT_1", sellerAlipayAccount: "seller@example.com" });
    const settledDefault = await defaultRail.recordSettlement("101", { units: 1, unitsUsed: 1, amountFen: 100 });
    assert.equal(settledDefault.settlementModel, "platform_escrow_ledger");
    assert.equal(execCalls.length, 0);

    // 2. Enabling BOTH ALIPAY_ENTERPRISE_SPLIT and ALIPAY_ENTERPRISE_TRANSFER fails closed in non-mock modes
    assert.throws(
      () => createAlipayRail({
        env: {
          ALIPAY_APP_ID: "2021000122000001",
          ALIPAY_PRIVATE_KEY: keys.privateKey,
          ALIPAY_PUBLIC_KEY: keys.publicKey,
          ALIPAY_ENTERPRISE_SPLIT: "on",
          ALIPAY_ENTERPRISE_TRANSFER: "on",
        },
        sandboxSdk: stubEnterpriseSdk,
      }),
      /不可同时开启|Cannot enable both/,
    );

    // 3. Enterprise split ON defers live split until finalize:true, retries SETTLE_PENDING safely, and does not double-credit sellerBalance
    const splitRail = createAlipayRail({
      env: {
        ALIPAY_APP_ID: "2021000122000001",
        ALIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_PUBLIC_KEY: keys.publicKey,
        ALIPAY_APP_CERT_PATH: appCert,
        ALIPAY_PUBLIC_CERT_PATH: pubCert,
        ALIPAY_ROOT_CERT_PATH: rootCert,
        ALIPAY_ENTERPRISE_SPLIT: "on",
        ALIPAY_COLLABORATOR_ACCOUNT: "collab@example.com",
        ALIPAY_COLLABORATOR_NAME: "CoCreator",
      },
      sandboxSdk: stubEnterpriseSdk,
    });
    assert.equal(splitRail.status().enterpriseSplit, true);
    assert.equal(splitRail.status().enterpriseTransfer, false);
    assert.equal(splitRail.status().certConfigured, true);

    await splitRail.bindOrder("AL_SPLIT_1", "202", { status: "PAID", paidFen: 100, tradeNo: "TR_ENT_202", sellerAlipayAccount: "2088102199990001" });
    const provisional = await splitRail.recordSettlement("202", {
      units: 1,
      unitsUsed: 1,
      amountFen: 100,
      sellerAddress: sellerAcct.address,
      finalize: false,
    });
    assert.equal(provisional.settleStatus, "LEDGER");
    assert.equal(provisional.finalized, false);
    assert.equal(execCalls.filter(c => c.method === "alipay.trade.order.settle").length, 0);
    assert.equal(splitRail.getSellerBalance(sellerAcct.address), 0);

    // Failed live settle records SETTLE_PENDING so retrying finalized settlement re-invokes same outRequestNo
    nextSettleResponse = { code: "40004", subCode: "ACQ.SYSTEM_ERROR", subMsg: "temporary timeout" };
    const pendingSettle = await splitRail.recordSettlement("202", {
      units: 1,
      unitsUsed: 1,
      amountFen: 100,
      sellerAddress: sellerAcct.address,
      finalize: true,
    });
    assert.equal(pendingSettle.settleStatus, "SETTLE_PENDING");
    assert.equal(splitRail.getSellerBalance(sellerAcct.address), 0);
    assert.equal(execCalls.filter(c => c.method === "alipay.trade.order.settle").length, 1);

    const settledEnt = await splitRail.recordSettlement("202", {
      units: 1,
      unitsUsed: 1,
      amountFen: 100,
      sellerAddress: sellerAcct.address,
      finalize: true,
    });
    assert.equal(settledEnt.settlementModel, "alipay_trade_order_settle");
    assert.equal(settledEnt.settleStatus, "SETTLED");
    assert.equal(settledEnt.settleResult.outRequestNo, "ST_202");
    assert.equal(settledEnt.settleResult.settleNo, "STL_20261209_001");
    assert.equal(splitRail.getSellerBalance(sellerAcct.address), 0);
    const settleCalls = execCalls.filter(c => c.method === "alipay.trade.order.settle");
    assert.equal(settleCalls.length, 2);
    assert.equal(settleCalls[0].params.bizContent.outRequestNo, "ST_202");
    assert.equal(settleCalls[1].params.bizContent.outRequestNo, "ST_202");
    assert.equal(settleCalls[1].params.bizContent.royaltyParameters[0].transInType, "userId");
    assert.equal(settleCalls[1].params.bizContent.royaltyParameters[0].transIn, "2088102199990001");
    assert.equal(settleCalls[1].params.bizContent.royaltyParameters[0].amount, "0.90");
    assert.equal(settleCalls[1].params.bizContent.royaltyParameters[1].transInType, "loginName");
    assert.equal(settleCalls[1].params.bizContent.royaltyParameters[1].amount, "0.05");

    // Repeating finalized settlement does not re-trigger live API
    await splitRail.recordSettlement("202", { units: 1, unitsUsed: 1, amountFen: 100, sellerAddress: sellerAcct.address, finalize: true });
    assert.equal(execCalls.filter(c => c.method === "alipay.trade.order.settle").length, 2);
    assert.equal(splitRail.verifyLedgerChain().ok, true);

    // 4. Enterprise payout fails closed without certs when ALIPAY_ENTERPRISE_TRANSFER=on
    const noCertEntRail = createAlipayRail({
      env: {
        ALIPAY_APP_ID: "2021000122000001",
        ALIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_PUBLIC_KEY: keys.publicKey,
        ALIPAY_ENTERPRISE_TRANSFER: "on",
      },
      sandboxSdk: stubEnterpriseSdk,
    });
    const noCertOut = await noCertEntRail.payoutSeller({ outBizNo: "PO_nocert", amountFen: 150, payeeAccount: "seller@example.com" });
    assert.equal(noCertOut.ok, false);
    assert.equal(noCertOut.error, "cert_required");
    assert.equal(noCertEntRail.getPayout("PO_nocert"), null);

    // 5. Gateway POST /payments/alipay/payout enforces Withdrawal asset, seller balance, floor(amount/10_000), DEALING pending state & release on failure
    const transferRail = createAlipayRail({
      env: {
        ALIPAY_APP_ID: "2021000122000001",
        ALIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_PUBLIC_KEY: keys.publicKey,
        ALIPAY_APP_CERT_PATH: appCert,
        ALIPAY_PUBLIC_CERT_PATH: pubCert,
        ALIPAY_ROOT_CERT_PATH: rootCert,
        ALIPAY_ENTERPRISE_TRANSFER: "on",
      },
      sandboxSdk: stubEnterpriseSdk,
    });
    const settleAssetAddr = CNY_ASSET;
    const wrongAssetAddr = "USD";
    const txHash = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const wrongAssetTxHash = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const chain = {
      ledgerId: LEDGER_ID,
      async getListing() { return null; },
      async getWithdrawal(h) {
        const lower = h.toLowerCase();
        if (lower === txHash) return { txHash: h, account: sellerAcct.address, settleAsset: settleAssetAddr, amount: 2_505_000n };
        if (lower === wrongAssetTxHash) return { txHash: h, account: sellerAcct.address, settleAsset: wrongAssetAddr, amount: 1_000_000n };
        return null;
      },
    };
    const gw = createGateway({ listings: [], chain, providers: {}, signers: {}, alipay: transferRail, connect: { settleAsset: settleAssetAddr } });
    const srv = await startServer(gw, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const msg = payoutAuthMessage(chain.ledgerId, txHash, "seller@example.com");
      const badSig = await otherAcct.signMessage({ message: msg });
      const rForbidden = await fetch(`${base}/payments/alipay/payout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txHash, payeeAccount: "seller@example.com", signature: badSig }),
      });
      assert.equal(rForbidden.status, 403);

      const missingTxRes = await fetch(`${base}/payments/alipay/payout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txHash: "0x" + "22".repeat(32), payeeAccount: "seller@example.com", signature: badSig }),
      });
      assert.equal(missingTxRes.status, 404);

      const wrongAssetSig = await sellerAcct.signMessage({ message: payoutAuthMessage(chain.ledgerId, wrongAssetTxHash, "seller@example.com") });
      const wrongAssetRes = await fetch(`${base}/payments/alipay/payout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txHash: wrongAssetTxHash, payeeAccount: "seller@example.com", signature: wrongAssetSig }),
      });
      assert.equal(wrongAssetRes.status, 400);
      assert.equal((await wrongAssetRes.json()).error, "unsupported_settle_asset");

      // Zero Alipay seller balance rejects payout (blocks withdrawing buyer refund or non-Alipay credits)
      const goodSig = await sellerAcct.signMessage({ message: msg });
      const noBalRes = await fetch(`${base}/payments/alipay/payout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txHash, payeeAccount: "seller@example.com", signature: goodSig }),
      });
      assert.equal(noBalRes.status, 409);
      assert.equal((await noBalRes.json()).error, "no_alipay_seller_balance");

      // Bind & finalize Alipay order -> credits 90% of 300 = 270 fen to sellerAcct
      await transferRail.bindOrder("AL_TR_300", "303", { status: "PAID", paidFen: 300, tradeNo: "TR_303", sellerAddress: sellerAcct.address });
      await transferRail.recordSettlement("303", { units: 1, unitsUsed: 1, amountFen: 300, sellerAddress: sellerAcct.address, finalize: true });
      assert.equal(transferRail.getSellerBalance(sellerAcct.address), 270);

      // Floor(2_505_000 / 10_000) = 250 fen (not rounded up to 251)
      const rOk = await fetch(`${base}/payments/alipay/payout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txHash, payeeAccount: "seller@example.com", payeeName: "Alice", signature: goodSig }),
      });
      assert.equal(rOk.status, 200);
      const pBody = await rOk.json();
      assert.equal(pBody.ok, true);
      assert.equal(pBody.pending, false);
      assert.equal(pBody.amountFen, 250);
      assert.equal(pBody.amountYuan, "2.50");
      assert.equal(pBody.orderId, "20261209110070001");
      assert.equal(transferRail.getSellerBalance(sellerAcct.address), 20);

      // Idempotent retry by same txHash does not trigger a second transfer
      const rReplay = await fetch(`${base}/payments/alipay/payout`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ txHash, payeeAccount: "seller@example.com", signature: goodSig }),
      });
      assert.equal(rReplay.status, 200);
      assert.equal((await rReplay.json()).idempotent, true);
      assert.equal(execCalls.filter(c => c.method === "alipay.fund.trans.uni.transfer").length, 1);

      // Failed uni.transfer releases reserved sellerBalance back to 20
      nextTransferResponse = { code: "40004", subCode: "PAYEE_NOT_EXIST", subMsg: "no user", status: "FAIL" };
      const failOut = await transferRail.payoutSeller({ outBizNo: "PO_fail_release", amountFen: 15, payeeAccount: "seller@example.com", sellerAddress: sellerAcct.address });
      assert.equal(failOut.ok, false);
      assert.equal(transferRail.getSellerBalance(sellerAcct.address), 20);

      // Non-SUCCESS (DEALING) keeps pending: true & balance deducted, and replay stays idempotent
      nextTransferResponse = { code: "10000", outBizNo: "PO_dealing", orderId: "ORD_DEAL", status: "DEALING" };
      const dealOut = await transferRail.payoutSeller({ outBizNo: "PO_dealing", amountFen: 15, payeeAccount: "seller@example.com", sellerAddress: sellerAcct.address });
      assert.equal(dealOut.ok, true);
      assert.equal(dealOut.pending, true);
      assert.equal(dealOut.status, "DEALING");
      assert.equal(transferRail.getSellerBalance(sellerAcct.address), 5);
      const dealReplay = await transferRail.payoutSeller({ outBizNo: "PO_dealing", amountFen: 15, payeeAccount: "seller@example.com", sellerAddress: sellerAcct.address });
      assert.equal(dealReplay.idempotent, true);
      assert.equal(dealReplay.pending, true);
      assert.equal(transferRail.verifyLedgerChain().ok, true);
    } finally {
      srv.close();
    }

    // Legacy store compatibility: loading a ledger without payouts key still allows new payouts
    const legacyFile = path.join(tmpDir, "legacy.json");
    writeFileSync(legacyFile, JSON.stringify({ schema: "agentland-alipay-ledger/v1", trades: {}, orders: {}, refunds: {}, credits: {}, oauthStates: {}, ledger: [] }));
    const legacyStore = createAlipayStore({ stateFile: legacyFile });
    assert.equal(legacyStore.getPayout("any"), null);
    await legacyStore.recordPayout({ ok: true, outBizNo: "PO_legacy", amountFen: 100, payeeAccount: "a@b.com", mode: "mock" });
    assert.equal(legacyStore.verifyChain().ok, true);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("check-alipay diagnoseAlipayConfig and runLiveProbe diagnostics", async () => {
  const keys = makeRsaPair("pkcs8");

  // 1. Default mock env fails live probe explicitly
  const dMock = diagnoseAlipayConfig({});
  assert.equal(dMock.ok, true);
  assert.equal(dMock.mode, "mock");
  assert.ok(dMock.missingForSandbox.includes("ALIPAY_APP_ID"));
  const pMock = await runLiveProbe({});
  assert.equal(pMock.ok, false);
  assert.equal(pMock.skipped, true);

  // 1b. Explicit non-mock mode with missing probes (0 executed probes) fails closed
  const pEmptySandbox = await runLiveProbe({ ALIPAY_MODE: "sandbox" });
  assert.equal(pEmptySandbox.ok, false);

  // 1c. URL display sanitization strips userinfo and query secrets
  assert.equal(sanitizeUrlForDisplay("https://u:p@example.com/notify?secret=1#h"), "https://example.com/notify");
  const dSan = diagnoseAlipayConfig({
    ALIPAY_NOTIFY_URL: "https://user:passSecret@example.com/notify?token=querySecret",
  });
  assert.ok(!JSON.stringify(dSan).includes("passSecret"));
  assert.ok(!JSON.stringify(dSan).includes("querySecret"));

  // 2. Malformed PEM reports error without leaking raw input
  const dBad = diagnoseAlipayConfig({
    ALIPAY_APP_ID: "2021000122000001",
    ALIPAY_PRIVATE_KEY: "super-secret-broken-key",
    ALIPAY_PUBLIC_KEY: "not-a-public-key",
  });
  assert.equal(dBad.ok, false);
  assert.ok(dBad.errors.some(e => /ALIPAY_PRIVATE_KEY/.test(e)));
  assert.ok(dBad.errors.some(e => /ALIPAY_PUBLIC_KEY/.test(e)));
  assert.ok(!JSON.stringify(dBad).includes("super-secret-broken-key"));

  // 3. Valid sandbox + AI Pay dual config warns on localhost callbacks & missing enterprise certs when transfer on
  const dWarn = diagnoseAlipayConfig({
    ALIPAY_APP_ID: "2021000122000001",
    ALIPAY_PRIVATE_KEY: keys.privateKey,
    ALIPAY_PUBLIC_KEY: keys.publicKey,
    ALIPAY_AIPAY_SERVICE_ID: "api_mock_service_id",
    ALIPAY_AIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
    ALIPAY_RETURN_URL: "http://127.0.0.1:8787/payments/alipay/oauth/callback",
    ALIPAY_OAUTH_REDIRECT_URI: "http://127.0.0.1:8787/payments/alipay/oauth/callback",
    ALIPAY_ENTERPRISE_TRANSFER: "on",
  });
  assert.equal(dWarn.ok, true);
  assert.equal(dWarn.mode, "dual");
  assert.ok(dWarn.warnings.some(w => w.includes("ALIPAY_RETURN_URL 与 ALIPAY_OAUTH_REDIRECT_URI 相同")));
  assert.ok(dWarn.warnings.some(w => w.includes("ALIPAY_ENTERPRISE_TRANSFER")));

  // 4. Live probe succeeds against stubbed sandbox client + verifies AI Pay RSA2 seller_signature locally
  const liveRes = await runLiveProbe(
    {
      ALIPAY_APP_ID: "2021000122000001",
      ALIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_PUBLIC_KEY: keys.publicKey,
      ALIPAY_AIPAY_SERVICE_ID: "api_mock_service_id",
      ALIPAY_AIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
    },
    {
      sandboxClientFactory: () => ({
        async queryTrade() {
          return { exists: false, tradeStatus: "WAIT_BUYER_PAY" };
        },
      }),
    },
  );
  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.sandboxProbe.ok, true);
  assert.equal(liveRes.aipayProbe.ok, true);
  assert.equal(liveRes.aipayProbe.localSignatureVerified, true);
});

test("strict amount validation, cert-mode aipay.configured, resource_id non-echo, notify & syncTrade amount fail-closed", async () => {
  const keys = makeRsaPair("pkcs8");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "alipay-strict-"));
  const appCert = path.join(tmpDir, "app.crt");
  const pubCert = path.join(tmpDir, "pub.crt");
  const rootCert = path.join(tmpDir, "root.crt");
  writeFileSync(appCert, "app");
  writeFileSync(pubCert, "pub");
  writeFileSync(rootCert, "root");

  try {
    // 1. normalizeAmount & amountsEqual reject >2 non-zero decimals instead of rounding
    assert.equal(normalizeAmount("0.015"), null);
    assert.equal(normalizeAmount("0.100"), "0.10");
    assert.equal(amountsEqual("0.02", "0.015"), false);

    // 2. Cert-mode createAiPayClient sets configured:true even when alipayPublicKey is empty
    const certAiPay = createAiPayClient({
      appId: "2021000199000001",
      serviceId: "svc_cert",
      privateKey: keys.privateKey,
      alipayPublicKey: "",
      certConfigured: true,
      appCertPath: appCert,
      alipayCertPath: pubCert,
      rootCertPath: rootCert,
      gateway: "https://openapi.alipay.com/gateway.do",
    });
    assert.equal(certAiPay.configured, true);

    // 3. verifyProof returns null totalAmount for 3-decimal amount & never echoes untrusted parsed.resourceId when upstream omits resource_id
    let upstreamAmount = "0.015";
    const resCheckClient = createAiPayClient(
      {
        appId: "2021000199000002",
        serviceId: "svc_prod",
        privateKey: keys.privateKey,
        alipayPublicKey: keys.publicKey,
        gateway: "https://openapi.alipay.com/gateway.do",
      },
      {
        sdk: {
          async exec() {
            return {
              alipay_aipay_agent_payment_verify_response: {
                code: "10000",
                active: true,
                out_trade_no: "AL_STRICT_1",
                trade_no: "TR_STRICT_1",
                amount: upstreamAmount,
                // resource_id intentionally omitted by upstream
              },
            };
          },
        },
      },
    );
    const badDecimal = await resCheckClient.verifyProof({
      proof: base64UrlEncode({ protocol: { trade_no: "TR_STRICT_1", payment_proof: "SIG", resource_id: "forged:res" }, out_trade_no: "AL_STRICT_1" }),
      expectedOutTradeNo: "AL_STRICT_1",
    });
    assert.equal(badDecimal.totalAmount, null);

    upstreamAmount = "0.02";
    const noEcho = await resCheckClient.verifyProof({
      proof: base64UrlEncode({ protocol: { trade_no: "TR_STRICT_1", payment_proof: "SIG", resource_id: "untrusted:client_value" }, out_trade_no: "AL_STRICT_1" }),
      expectedOutTradeNo: "AL_STRICT_1",
    });
    assert.equal(noEcho.ok, true);
    assert.equal(noEcho.totalAmount, "0.02");
    assert.equal(noEcho.resourceId, null);

    // 4. Non-mock handleNotify fails closed when total_amount is missing; syncTrade fails closed on missing amount
    const prodRail = createAlipayRail({
      env: {
        ALIPAY_MODE: "dual",
        ALIPAY_APP_ID: "2021000199000002",
        ALIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_PUBLIC_KEY: keys.publicKey,
        ALIPAY_AIPAY_SERVICE_ID: "svc_prod",
        ALIPAY_AIPAY_GATEWAY: "https://openapi.alipay.com/gateway.do",
      },
      sandboxSdk: {
        checkNotifySignV2() { return true; },
        pageExecute() { return "https://openapi.alipay.com/gateway.do?mock=1"; },
        async exec(method, params) {
          if (method === "alipay.trade.precreate") {
            return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: "https://qr.alipay.com/test" };
          }
          if (method === "alipay.trade.query") {
            return { code: "10000", outTradeNo: params.bizContent.outTradeNo, tradeNo: "TR_NO_AMT", tradeStatus: "TRADE_SUCCESS" };
          }
          throw new Error(`unexpected ${method}`);
        },
      },
    });
    const ch = await prodRail.createCheckout({ amountFen: 20, subject: "Strict Test" });
    const notifyNoAmt = await prodRail.handleNotify({
      app_id: "2021000199000002",
      out_trade_no: ch.outTradeNo,
      trade_no: "TR_NO_AMT",
      trade_status: "TRADE_SUCCESS",
      sign: "stub",
    });
    assert.equal(notifyNoAmt.ok, false);
    assert.match(notifyNoAmt.reason, /Missing total_amount/);

    const syncedNoAmt = await prodRail.syncTrade(ch.outTradeNo);
    assert.equal(syncedNoAmt.error, "missing_amount");
    assert.equal(syncedNoAmt.paidFen, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("gateway non-mock refund state gate, signed alipayAccount registration, budget-credit concurrency/idempotency, and pre-quote 503", async () => {
  const keys = makeRsaPair("pkcs8");
  const providerAcct = accountFromKey("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  const buyerAcct = accountFromKey("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
  const strangerAcct = accountFromKey("0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6b6b8d88b2b4ec1564e");

  let failNextRefund = false;
  const paidAmounts = new Map();
  const nonMockRail = createAlipayRail({
    env: {
      ALIPAY_MODE: "sandbox",
      ALIPAY_APP_ID: "2021000122000001",
      ALIPAY_PRIVATE_KEY: keys.privateKey,
      ALIPAY_PUBLIC_KEY: keys.publicKey,
    },
    sandboxSdk: {
      pageExecute() { return "https://openapi-sandbox.dl.alipaydev.com/gateway.do?mock=1"; },
      async exec(method, params) {
        if (method === "alipay.trade.precreate") {
          return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: "https://qr.alipay.com/s1" };
        }
        if (method === "alipay.trade.query") {
          const outTradeNo = params.bizContent.outTradeNo;
          if (paidAmounts.has(outTradeNo)) {
            return { code: "10000", outTradeNo, tradeNo: `TR_${outTradeNo}`, tradeStatus: "TRADE_SUCCESS", totalAmount: paidAmounts.get(outTradeNo) };
          }
          return { code: "10000", outTradeNo, tradeStatus: "WAIT_BUYER_PAY" };
        }
        if (method === "alipay.trade.refund") {
          if (failNextRefund) {
            failNextRefund = false;
            return { code: "40004", subCode: "ACQ.SYSTEM_ERROR", subMsg: "temporary timeout" };
          }
          return { code: "10000", outTradeNo: params.bizContent.outTradeNo, fundChange: "Y", refundFee: params.bizContent.refundAmount };
        }
        throw new Error(`unexpected ${method}`);
      },
    },
  });

  const fp = sha256Hex("wordlink-v1");
  const textFp = sha256Hex("signed text listing");
  const listings = [
    { id: "resume-agent", name: "Resume Agent", unit: "step", provider: "custom", custom: { kind: "agent", pack: { instructions: "go", references: [], scripts: [] }, defaultUnits: 2 }, ledgerListingId: "2", alipay: { priceFen: 10 } },
  ];
  const ledgerOrders = new Map([
    ["701", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 200_000n, units: 2, unitsUsed: 2, status: 4, requestHash: "0x01" }], // Settled
    ["702", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 200_000n, units: 2, unitsUsed: 1, status: 3, requestHash: "0x02" }], // Delivered (unused 10 fen)
    ["703", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 200_000n, units: 2, unitsUsed: 0, status: 5, requestHash: "0x03" }], // Rejected
  ]);
  const chain = {
    ledgerId: LEDGER_ID,
    async getListing(id) {
      if (id === 2n) return { provider: providerAcct.address, providerAgentId: 60n, assetType: 0, pricingModel: 0, price: 100_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: fp, active: true, callbackURI: "local://resume-agent" };
      if (id === 9n) return { provider: providerAcct.address, providerAgentId: 60n, assetType: 3, pricingModel: 1, price: 100_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: textFp, active: true, callbackURI: "custom://signed-text" };
      throw new Error("InvalidListing");
    },
    async getOrder(id) { return ledgerOrders.get(String(id)) ?? null; },
    async getAgentOwner(id) { return BigInt(id) === 61n ? buyerAcct.address : strangerAcct.address; },
  };
  let transferCalls = 0;
  const internalBuyer = {
    async transferFunds({ to, amount }) {
      transferCalls += 1;
      await new Promise(r => setTimeout(r, 15));
      return { tx: `0x${"aa".repeat(32)}`, to, amount };
    },
  };

  // Pre-quote hosted runner unavailable returns 503 before 402
  const gwNoRunner = createGateway({
    listings,
    chain,
    providers: {},
    signers: { [providerAcct.address.toLowerCase()]: providerAcct },
    runner: { available: false, async run() { return {}; } },
    alipay: nonMockRail,
    internalBuyer,
    connect: { settleAsset: CNY_ASSET },
  });
  const srv = await startServer(gwNoRunner, 0, "127.0.0.1");
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const r503 = await fetch(`${base}/invoke/resume-agent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ buyerAgentId: "61", input: { name: "Alice" } }),
    });
    assert.equal(r503.status, 503);
    assert.equal((await r503.json()).error, "hosted_runner_unavailable");

    // 1. Non-mock POST /listings/register requires signed alipayAccountAuthMessage
    const noSigReg = await fetch(`${base}/listings/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "signed-text",
        name: "Signed Text",
        nameEn: "Signed Text",
        ledgerListingId: "9",
        alipayAccount: "seller@alipay.com",
        custom: { kind: "text", content: "signed text listing" },
      }),
    });
    assert.equal(noSigReg.status, 403);
    assert.equal((await noSigReg.json()).error, "alipay_account_not_signed");

    const acctSig = await providerAcct.signMessage({ message: alipayAccountAuthMessage(chain.ledgerId, "signed-text", "seller@alipay.com") });
    const okReg = await fetch(`${base}/listings/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "signed-text",
        name: "Signed Text",
        nameEn: "Signed Text",
        ledgerListingId: "9",
        alipayAccount: "seller@alipay.com",
        alipayAccountSignature: acctSig,
        custom: { kind: "text", content: "signed text listing" },
      }),
    });
    assert.equal(okReg.status, 201);

    // 2. Non-mock refund state gate
    const ch711 = await nonMockRail.createCheckout({ amountFen: 20, subject: "S711" });
    const ch712 = await nonMockRail.createCheckout({ amountFen: 20, subject: "S712" });
    const ch713 = await nonMockRail.createCheckout({ amountFen: 20, subject: "S713" });
    paidAmounts.set(ch711.outTradeNo, "0.20");
    paidAmounts.set(ch712.outTradeNo, "0.20");
    paidAmounts.set(ch713.outTradeNo, "0.20");
    ledgerOrders.set("711", { ...ledgerOrders.get("701"), status: 4 }); // Settled
    ledgerOrders.set("712", { ...ledgerOrders.get("702"), status: 3 }); // Delivered (unused 10 fen)
    ledgerOrders.set("713", { ...ledgerOrders.get("703"), status: 5 }); // Rejected
    await nonMockRail.bindOrder(ch711.outTradeNo, "711", { status: "PAID", paidFen: 20, buyerAddress: buyerAcct.address });
    await nonMockRail.bindOrder(ch712.outTradeNo, "712", { status: "PAID", paidFen: 20, buyerAddress: buyerAcct.address });
    await nonMockRail.bindOrder(ch713.outTradeNo, "713", { status: "PAID", paidFen: 20, buyerAddress: buyerAcct.address });
    for (const ch of [ch711, ch712, ch713]) {
      const s = await nonMockRail.syncTrade(ch.outTradeNo);
      assert.equal(s.paidFen, 20);
    }
    failNextRefund = true;
    await nonMockRail.recordSettlement("712", { units: 2, unitsUsed: 1, amountFen: 20, finalize: false });

    const sig711 = await buyerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "711") });
    const refSettled = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "711", reason: "buyer_request", signature: sig711 }),
    });
    assert.equal(refSettled.status, 409);
    assert.equal((await refSettled.json()).error, "refund_requires_dispute");

    const sig712 = await buyerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "712") });
    const refOverUnused = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "712", refundFen: 20, reason: "buyer_request", signature: sig712 }),
    });
    assert.equal(refOverUnused.status, 409);
    assert.equal((await refOverUnused.json()).error, "refund_requires_dispute");

    const refCappedUnused = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "712", reason: "buyer_request", signature: sig712 }),
    });
    assert.equal(refCappedUnused.status, 200);
    assert.equal((await refCappedUnused.json()).refundFen, 10);

    // After recovering the unused 10 fen, further refund on Delivered order requires dispute
    const refExhausted = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "712", reason: "buyer_request", signature: sig712 }),
    });
    assert.equal(refExhausted.status, 409);
    assert.equal((await refExhausted.json()).error, "refund_requires_dispute");

    const sig713 = await buyerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "713") });
    const refRejected = await fetch(`${base}/payments/alipay/refund`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ orderId: "713", refundFen: 20, reason: "buyer_request", signature: sig713 }),
    });
    assert.equal(refRejected.status, 200);
    assert.equal((await refRejected.json()).ok, true);

    // 3. Budget credit rejects bad signature & serializes concurrent claims to execute transferFunds once
    const budgetCh = await nonMockRail.createCheckout({
      amountFen: 150,
      subject: "Agent Budget Top-Up",
      kind: "budget",
      meta: { agentId: "61", operator: buyerAcct.address.toLowerCase() },
    });
    paidAmounts.set(budgetCh.outTradeNo, "1.50");
    const badBudgetSig = await strangerAcct.signMessage({ message: budgetCreditAuthMessage(chain.ledgerId, budgetCh.outTradeNo, buyerAcct.address) });
    const rBadBudget = await fetch(`${base}/payments/alipay/budget-credit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outTradeNo: budgetCh.outTradeNo, agentId: "61", operator: buyerAcct.address, signature: badBudgetSig }),
    });
    assert.equal(rBadBudget.status, 403);
    assert.equal((await rBadBudget.json()).error, "budget_credit_unauthorized");

    const goodBudgetSig = await buyerAcct.signMessage({ message: budgetCreditAuthMessage(chain.ledgerId, budgetCh.outTradeNo, buyerAcct.address) });
    const [b1, b2] = await Promise.all([
      fetch(`${base}/payments/alipay/budget-credit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outTradeNo: budgetCh.outTradeNo, agentId: "61", operator: buyerAcct.address, signature: goodBudgetSig }),
      }),
      fetch(`${base}/payments/alipay/budget-credit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outTradeNo: budgetCh.outTradeNo, agentId: "61", operator: buyerAcct.address, signature: goodBudgetSig }),
      }),
    ]);
    assert.equal(b1.status, 200);
    assert.equal(b2.status, 200);
    const [j1, j2] = await Promise.all([b1.json(), b2.json()]);
    assert.equal(transferCalls, 1);
    assert.equal(j1.paidFen, 150);
    assert.equal(Boolean(j1.idempotent) !== Boolean(j2.idempotent), true);
  } finally {
    srv.close();
  }
});

test("security regressions: cross-mode isolation, inFlight hash/taskToken isolation, refund-vs-delivery race, budget-credit reservation, 402 re-quote, and alipayAccount masking", async () => {
  const keys = makeRsaPair("pkcs8");
  const providerAcct = accountFromKey("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  const buyerAcct = accountFromKey("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
  const platformAcct = accountFromKey("0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "alipay-reg-"));

  try {
    // 1. Cross-mode ledger isolation: non-mock rejects mock trades on shared stateFile and does not reuse mock quotes
    const sharedState = path.join(tmpDir, "shared-alipay.json");
    const mockRail = createAlipayRail({ env: { ALIPAY_MODE: "mock" }, stateFile: sharedState });
    const sampleListing = { id: "svc-1", name: "Service 1", alipay: { priceFen: 100 } };
    const mockPaidQuote = await mockRail.quoteFor({ listing: sampleListing, buyerAgentId: "61", units: 1, requestHash: "0xmockpaid" });
    await mockRail.confirmMockTrade(mockPaidQuote.outTradeNo);
    const mockPendingQuote = await mockRail.quoteFor({ listing: sampleListing, buyerAgentId: "61", units: 1, requestHash: "0xmockpending" });

    const dualRail = createAlipayRail({
      env: {
        ALIPAY_MODE: "dual",
        ALIPAY_APP_ID: "2021000122000001",
        ALIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_PUBLIC_KEY: keys.publicKey,
        ALIPAY_AIPAY_APP_ID: "2021000122000002",
        ALIPAY_AIPAY_SERVICE_ID: "svc_reg",
        ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_AIPAY_PUBLIC_KEY: keys.publicKey,
      },
      stateFile: sharedState,
      sandboxSdk: {
        pageExecute() { return "https://openapi-sandbox.dl.alipaydev.com/gateway.do?mock=1"; },
        async exec(method, params) {
          if (method === "alipay.trade.precreate") return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: "https://qr.alipay.com/dual" };
          if (method === "alipay.trade.query") return { code: "10000", outTradeNo: params.bizContent.outTradeNo, tradeStatus: "WAIT_BUYER_PAY" };
          if (method === "alipay.trade.refund") return { code: "10000", outTradeNo: params.bizContent.outTradeNo, fundChange: "Y", refundFee: params.bizContent.refundAmount };
          throw new Error(`unexpected ${method}`);
        },
      },
      aipaySdk: {
        async exec(method, params) {
          if (method === "alipay.aipay.agent.payment.verify") return { code: "10000", active: true, totalAmount: "1.00", tradeNo: "AIPAY_MOCK_ATTEMPT" };
          if (method === "alipay.aipay.agent.fulfillment.confirm") return { code: "10000", paymentValidation: "PV_OK" };
          throw new Error(`unexpected ${method}`);
        },
      },
    });

    const syncedMock = await dualRail.syncTrade(mockPaidQuote.outTradeNo);
    assert.equal(syncedMock.status, "ERROR");
    assert.equal(syncedMock.error, "mock_trade_rejected");
    assert.equal(syncedMock.paidFen, 0);

    const notifyMock = await dualRail.handleNotify({ out_trade_no: mockPendingQuote.outTradeNo, trade_status: "TRADE_SUCCESS", total_amount: "1.00" });
    assert.equal(notifyMock.ok, false);

    const proofMock = await dualRail.verifyPaymentProof({
      proof: Buffer.from(JSON.stringify({ outTradeNo: mockPaidQuote.outTradeNo, listingId: "svc-1", requestHash: "0xmockpaid", units: 1, buyerAgentId: "61" })).toString("base64"),
      listingId: "svc-1",
      requestHash: "0xmockpaid",
      amountFen: 100,
      units: 1,
      buyerAgentId: "61",
    });
    assert.equal(proofMock.ok, false);
    assert.match(proofMock.reason, /Mock-mode/);

    const freshDualQuote = await dualRail.quoteFor({ listing: sampleListing, buyerAgentId: "61", units: 1, requestHash: "0xmockpending" });
    assert.notEqual(freshDualQuote.outTradeNo, mockPendingQuote.outTradeNo);

    // 2. Gateway tests: budget-credit meta/PENDING guard, concurrent inFlight, refund-vs-delivery race, 402 re-quote, alipayAccount masking
    const railStateFile = path.join(tmpDir, "gw-dual.json");
    const paidAmounts = new Map();
    const gwRail = createAlipayRail({
      env: {
        ALIPAY_MODE: "dual",
        ALIPAY_APP_ID: "2021000122000001",
        ALIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_PUBLIC_KEY: keys.publicKey,
        ALIPAY_AIPAY_APP_ID: "2021000122000002",
        ALIPAY_AIPAY_SERVICE_ID: "svc_gw",
        ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_AIPAY_PUBLIC_KEY: keys.publicKey,
      },
      stateFile: railStateFile,
      sandboxSdk: {
        pageExecute() { return "https://openapi-sandbox.dl.alipaydev.com/gateway.do?mock=1"; },
        async exec(method, params) {
          if (method === "alipay.trade.precreate") return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: "https://qr.alipay.com/gw" };
          if (method === "alipay.trade.query") {
            const outTradeNo = params.bizContent.outTradeNo;
            if (paidAmounts.has(outTradeNo)) {
              return { code: "10000", outTradeNo, tradeNo: `TR_${outTradeNo}`, tradeStatus: "TRADE_SUCCESS", totalAmount: paidAmounts.get(outTradeNo) };
            }
            return { code: "10000", outTradeNo, tradeStatus: "WAIT_BUYER_PAY" };
          }
          if (method === "alipay.trade.refund") return { code: "10000", outTradeNo: params.bizContent.outTradeNo, fundChange: "Y", refundFee: params.bizContent.refundAmount };
          throw new Error(`unexpected ${method}`);
        },
      },
      aipaySdk: {
        async exec(method) {
          if (method === "alipay.aipay.agent.payment.verify") return { code: "10000", active: false };
          if (method === "alipay.aipay.agent.fulfillment.confirm") return { code: "10000", paymentValidation: "PV_OK" };
          throw new Error(`unexpected ${method}`);
        },
      },
    });

    const slowFp = sha256Hex("slow-svc");
    const signedTextFp = sha256Hex("signed text public mask");
    const listings = [
      { id: "slow-svc", name: "Slow Service", unit: "call", provider: "slow", ledgerListingId: "1", alipay: { priceFen: 100 } },
    ];
    let releaseProvider = null;
    let enterProvider = null;
    let providerCalls = 0;
    let delayGetOrder = null;
    let enteredGetOrder = null;
    const ledgerOrders = new Map([
      ["801", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 1_000_000n, units: 1, unitsUsed: 0, status: 0, requestHash: "0x00" }], // Funded
      ["802", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 1_000_000n, units: 1, unitsUsed: 0, status: 1, requestHash: "0x00" }], // Accepted
      ["803", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 1_000_000n, units: 1, unitsUsed: 0, status: 7, requestHash: "0x00" }], // Slashed
    ]);
    let nextOrder = 810n;
    const chain = {
      ledgerId: LEDGER_ID,
      async getListing(id) {
        if (id === 1n) return { provider: providerAcct.address, providerAgentId: 60n, assetType: 1, pricingModel: 1, price: 1_000_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: slowFp, active: true, callbackURI: "local://slow-svc" };
        if (id === 9n) return { provider: providerAcct.address, providerAgentId: 60n, assetType: 3, pricingModel: 1, price: 1_000_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: signedTextFp, active: true, callbackURI: "custom://masked-listing" };
        throw new Error("InvalidListing");
      },
      async getOrder(id) {
        if (delayGetOrder && String(id) === delayGetOrder.id) {
          enteredGetOrder?.();
          await delayGetOrder.promise;
        }
        return ledgerOrders.get(String(id)) ?? null;
      },
      async getAgentOwner(id) { return BigInt(id) === 61n ? buyerAcct.address : providerAcct.address; },
      async deliver() { return { hash: `0x${"11".repeat(32)}` }; },
      async settle() { return { hash: `0x${"22".repeat(32)}` }; },
    };

    let creditTransfers = 0;
    const gw = createGateway({
      listings,
      chain,
      providers: {
        async slow(input) {
          providerCalls += 1;
          enterProvider?.();
          if (releaseProvider) await releaseProvider.promise;
          return { result: { echo: input }, unitsUsed: 1 };
        },
      },
      signers: { [providerAcct.address.toLowerCase()]: providerAcct },
      alipay: gwRail,
      internalBuyer: {
        async createOrder({ listing, ledgerListing, buyerAgentId, units, requestHash }) {
          const id = String(nextOrder++);
          ledgerOrders.set(id, { listingId: BigInt(listing.ledgerListingId), buyerAgentId: BigInt(buyerAgentId), providerAgentId: ledgerListing.providerAgentId, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: ledgerListing.settleAsset, amount: ledgerListing.price * BigInt(units), units: Number(units), unitsUsed: 0, status: 0, requestHash });
          return { orderId: id, buyerAgentId: String(buyerAgentId), buyerAddress: buyerAcct.address };
        },
        async transferFunds({ to, amount }) {
          creditTransfers += 1;
          return { tx: `0x${"bb".repeat(32)}`, to, amount };
        },
      },
      connect: { settleAsset: CNY_ASSET, platformAddress: platformAcct.address },
    });

    const srv = await startServer(gw, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      // 2a. Invalid Payment-Proof returns 402 WITH fresh Payment-Needed header and quote
      const badProofRes = await fetch(`${base}/invoke/slow-svc`, {
        method: "POST",
        headers: { "content-type": "application/json", "payment-proof": "invalid_base64_proof" },
        body: JSON.stringify({ buyerAgentId: "61", input: { msg: "hi" }, nonce: "p402" }),
      });
      assert.equal(badProofRes.status, 402);
      assert.ok(badProofRes.headers.get("payment-needed"), "invalid Payment-Proof 402 must carry fresh Payment-Needed header");
      const badProofBody = await badProofRes.json();
      assert.equal(badProofBody.error, "invalid_payment_proof");
      assert.ok(badProofBody.quote?.alipay?.paymentNeeded);

      // 2b. POST /listings/register returns alipayAccount while public GET /listings masks it and exposes alipayBound
      const signedTextContent = "signed text public mask";
      const regAcctSig = await providerAcct.signMessage({ message: alipayAccountAuthMessage(chain.ledgerId, "masked-listing", "private-seller@alipay.com") });
      const regRes = await fetch(`${base}/listings/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "masked-listing",
          name: "Masked Listing",
          nameEn: "Masked Listing",
          ledgerListingId: "9",
          alipayAccount: "private-seller@alipay.com",
          alipayAccountSignature: regAcctSig,
          custom: { kind: "text", content: signedTextContent },
        }),
      });
      assert.equal(regRes.status, 201);
      const regJson = await regRes.json();
      assert.equal(regJson.alipayAccount, "private-seller@alipay.com");
      assert.equal(regJson.alipayBound, true);

      const catRes = await fetch(`${base}/listings`);
      assert.equal(catRes.status, 200);
      const catJson = await catRes.json();
      const pubMasked = catJson.listings.find(l => l.id === "masked-listing");
      assert.ok(pubMasked);
      assert.equal(pubMasked.alipayBound, true);
      assert.equal(pubMasked.alipayAccount, undefined);

      // 2c. Concurrent inFlight: hash mismatch -> 409, valid waiter omits taskToken + idempotentReplay: true, refund during inFlight -> 409 order_in_progress
      const qRes = await fetch(`${base}/invoke/slow-svc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ buyerAgentId: "61", input: { step: 1 }, nonce: "conc" }),
      });
      assert.equal(qRes.status, 402);
      const qJson = await qRes.json();
      const tradeConcurrent = qJson.quote.alipay.outTradeNo;
      paidAmounts.set(tradeConcurrent, "1.00");

      let resolveRel, resolveEnter;
      releaseProvider = { promise: new Promise(r => { resolveRel = r; }) };
      const enteredPromise = new Promise(r => { resolveEnter = r; });
      enterProvider = resolveEnter;

      const req1Promise = fetch(`${base}/invoke/slow-svc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alipay-trade": tradeConcurrent },
        body: JSON.stringify({ buyerAgentId: "61", input: { step: 1 }, nonce: "conc" }),
      });
      await enteredPromise;

      const boundOrderId = (await gwRail.syncTrade(tradeConcurrent)).orderId;
      assert.ok(boundOrderId);

      // Different requestHash against same inFlight order -> 409
      const mismatchRes = await fetch(`${base}/invoke/slow-svc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-payment-order": String(boundOrderId) },
        body: JSON.stringify({ buyerAgentId: "61", input: { step: 999 }, nonce: "conc" }),
      });
      assert.equal(mismatchRes.status, 409);
      assert.equal((await mismatchRes.json()).error, "request_hash_mismatch");

      // Refund attempted while delivery is inFlight -> 409 order_in_progress
      const sigConc = await buyerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, boundOrderId) });
      const inFlightRefund = await fetch(`${base}/payments/alipay/refund`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: String(boundOrderId), reason: "buyer_request", signature: sigConc }),
      });
      assert.equal(inFlightRefund.status, 409);
      assert.equal((await inFlightRefund.json()).error, "order_in_progress");

      // Concurrent same-requestHash waiter shares execution but omits taskToken
      const req2Promise = fetch(`${base}/invoke/slow-svc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alipay-trade": tradeConcurrent },
        body: JSON.stringify({ buyerAgentId: "61", input: { step: 1 }, nonce: "conc" }),
      });

      resolveRel();
      const [res1, res2] = await Promise.all([req1Promise, req2Promise]);
      assert.equal(res1.status, 200);
      assert.equal(res2.status, 200);
      const [b1, b2] = await Promise.all([res1.json(), res2.json()]);
      assert.equal(providerCalls, 1);
      assert.match(b1.taskToken, /^[0-9a-f]{48}$/);
      assert.equal(b2.taskToken, undefined);
      assert.equal(b2.idempotentReplay, true);

      // Accepted status (802) also returns 409 order_in_progress
      const q802 = await gwRail.createCheckout({ kind: "order", amountFen: 100, subject: "Accepted Lock", channel: "qr" });
      await gwRail.bindOrder(q802.outTradeNo, "802", { amountFen: 100, buyerAgentId: "61", listingId: "slow-svc" });
      paidAmounts.set(q802.outTradeNo, "1.00");
      await gwRail.syncTrade(q802.outTradeNo);
      const sig802 = await buyerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "802") });
      const acceptedRef = await fetch(`${base}/payments/alipay/refund`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "802", reason: "buyer_request", signature: sig802 }),
      });
      assert.equal(acceptedRef.status, 409);
      assert.equal((await acceptedRef.json()).error, "order_in_progress");

      // 2d. Refund-during-checkOrder race prevents provider execution with 409 order_refunded
      releaseProvider = null;
      enterProvider = null;
      const callsBeforeRace = providerCalls;
      const qRace = await fetch(`${base}/invoke/slow-svc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ buyerAgentId: "61", input: { step: "race" }, nonce: "race1" }),
      });
      const raceTrade = (await qRace.json()).quote.alipay.outTradeNo;
      paidAmounts.set(raceTrade, "1.00");
      const predictedOrderId = String(nextOrder);
      let releaseOrderRead, enteredOrderRead;
      delayGetOrder = { id: predictedOrderId, promise: new Promise(r => { releaseOrderRead = r; }) };
      const orderReadStarted = new Promise(r => { enteredOrderRead = r; });
      enteredGetOrder = enteredOrderRead;

      const raceInvokePromise = fetch(`${base}/invoke/slow-svc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-alipay-trade": raceTrade },
        body: JSON.stringify({ buyerAgentId: "61", input: { step: "race" }, nonce: "race1" }),
      });
      await orderReadStarted;
      delayGetOrder = null;
      await gwRail.refundOrder(predictedOrderId, { refundFen: 100, reason: "buyer_request" });
      releaseOrderRead();
      const raceInvokeRes = await raceInvokePromise;
      assert.equal(raceInvokeRes.status, 409);
      assert.equal((await raceInvokeRes.json()).error, "order_refunded");
      assert.equal(providerCalls, callsBeforeRace);

      // 2e. budget-credit rejects missing meta & PENDING pre-commit reservation blocks duplicate transferFunds
      const noMetaBudget = await gwRail.createCheckout({ amountFen: 200, subject: "No Meta Topup", kind: "budget", meta: {} });
      paidAmounts.set(noMetaBudget.outTradeNo, "2.00");
      const noMetaSig = await buyerAcct.signMessage({ message: budgetCreditAuthMessage(chain.ledgerId, noMetaBudget.outTradeNo, buyerAcct.address) });
      const noMetaRes = await fetch(`${base}/payments/alipay/budget-credit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outTradeNo: noMetaBudget.outTradeNo, agentId: "61", operator: buyerAcct.address, signature: noMetaSig }),
      });
      assert.equal(noMetaRes.status, 400);
      assert.equal((await noMetaRes.json()).error, "trade_meta_missing");
      assert.equal(creditTransfers, 0);

      const pendingMetaBudget = await gwRail.createCheckout({
        amountFen: 200,
        subject: "Pending Lock Topup",
        kind: "budget",
        meta: { agentId: "61", operator: buyerAcct.address.toLowerCase() },
      });
      paidAmounts.set(pendingMetaBudget.outTradeNo, "2.00");
      const resv = await gwRail.reserveBudgetCredit(pendingMetaBudget.outTradeNo, {
        agentId: "61",
        operator: buyerAcct.address.toLowerCase(),
        owner: buyerAcct.address.toLowerCase(),
        paidFen: 200,
      });
      assert.equal(resv.reserved, true);
      assert.equal(resv.status, "PENDING");
      const pendingSig = await buyerAcct.signMessage({ message: budgetCreditAuthMessage(chain.ledgerId, pendingMetaBudget.outTradeNo, buyerAcct.address) });
      const pendingCreditRes = await fetch(`${base}/payments/alipay/budget-credit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outTradeNo: pendingMetaBudget.outTradeNo, agentId: "61", operator: buyerAcct.address, signature: pendingSig }),
      });
      assert.equal(pendingCreditRes.status, 409);
      assert.equal((await pendingCreditRes.json()).error, "budget_credit_pending");
      assert.equal(creditTransfers, 0);

      // 2f. Slash refund requires Slashed ledger status (409 otherwise) and allows platformAddress signature once Slashed
      const q803 = await gwRail.createCheckout({ kind: "order", amountFen: 100, subject: "Slashed Refund", channel: "qr" });
      await gwRail.bindOrder(q803.outTradeNo, "803", { amountFen: 100, buyerAgentId: "61", listingId: "slow-svc" });
      paidAmounts.set(q803.outTradeNo, "1.00");
      await gwRail.syncTrade(q803.outTradeNo);
      const q801 = await gwRail.createCheckout({ kind: "order", amountFen: 100, subject: "Unverified Slash", channel: "qr" });
      await gwRail.bindOrder(q801.outTradeNo, "801", { amountFen: 100, buyerAgentId: "61", listingId: "slow-svc" });
      paidAmounts.set(q801.outTradeNo, "1.00");
      await gwRail.syncTrade(q801.outTradeNo);

      const sig801 = await platformAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "801") });
      const badSlash = await fetch(`${base}/payments/alipay/refund`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "801", reason: "slash", signature: sig801 }),
      });
      assert.equal(badSlash.status, 409);
      assert.equal((await badSlash.json()).error, "slash_not_verified");

      const sig803 = await platformAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "803") });
      const okSlash = await fetch(`${base}/payments/alipay/refund`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "803", reason: "slash", signature: sig803 }),
      });
      assert.equal(okSlash.status, 200);
      assert.equal((await okSlash.json()).ok, true);
    } finally {
      srv.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("dual mode AI Pay handleNotify & syncTrade, refundInFlight mutex, challenge endpoint, soloSeller 95/0/5 split, and releaseBudgetCredit rollback", async () => {
  const sbKeys = makeRsaPair("pkcs8");
  const aiKeys = makeRsaPair("pkcs8");
  const providerAcct = accountFromKey("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
  const buyerAcct = accountFromKey("0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6");
  const collabAcct = accountFromKey("0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc000000000000000000000001");
  const platformAcct = accountFromKey("0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a");
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "alipay-p1-reg-"));

  try {
    // 1. Dual-App ALIPAY_MODE=dual: AI Pay notify routes to AI Pay verifier (no app_id mismatch) & syncTrade prioritizes channel="aipay"
    let sbQueryCalls = 0;
    let aiVerifyCalls = 0;
    let aiConfirmCalls = 0;
    let refundBarrier = null;
    let refundStarted = null;

    const rail = createAlipayRail({
      env: {
        ALIPAY_MODE: "dual",
        ALIPAY_APP_ID: "2021000122000001",
        ALIPAY_PRIVATE_KEY: sbKeys.privateKey,
        ALIPAY_PUBLIC_KEY: sbKeys.publicKey,
        ALIPAY_AIPAY_APP_ID: "2021000199000088",
        ALIPAY_AIPAY_SERVICE_ID: "svc_dual_app",
        ALIPAY_AIPAY_PRIVATE_KEY: aiKeys.privateKey,
        ALIPAY_AIPAY_PUBLIC_KEY: aiKeys.publicKey,
        ALIPAY_AIPAY_GATEWAY: "https://openapi.alipay.com/gateway.do",
      },
      stateFile: path.join(tmpDir, "dual-p1.json"),
      sandboxSdk: {
        checkNotifySignV2() { return true; },
        pageExecute(_m, _h, params) {
          return `https://openapi-sandbox.dl.alipaydev.com/gateway.do?out_trade_no=${params.bizContent.outTradeNo}`;
        },
        async exec(method, params) {
          if (method === "alipay.trade.precreate") {
            return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: `https://qr.alipay.com/${params.bizContent.outTradeNo}` };
          }
          if (method === "alipay.trade.query") {
            sbQueryCalls++;
            return { code: "10000", outTradeNo: params.bizContent.outTradeNo, tradeNo: `SB_${params.bizContent.outTradeNo}`, tradeStatus: "TRADE_SUCCESS", totalAmount: "1.00" };
          }
          if (method === "alipay.trade.refund") {
            refundStarted?.();
            if (refundBarrier) await refundBarrier;
            return { code: "10000", outTradeNo: params.bizContent.outTradeNo, fundChange: "Y", refundFee: params.bizContent.refundAmount };
          }
          throw new Error(`unexpected sb ${method}`);
        },
      },
      aipaySdk: {
        checkNotifySignV2(params) {
          return String(params.app_id) === "2021000199000088" && params.sign === "AI_PAY_VALID_SIG";
        },
        async exec(method, params) {
          if (method === "alipay.aipay.agent.payment.precreate") {
            return { code: "10000", outTradeNo: params.bizContent.outTradeNo, amtPrePayId: "PRE_DUAL_1", amtPaymentLink: "https://aipay.alipay.com/PRE_DUAL_1" };
          }
          if (method === "alipay.aipay.agent.payment.verify") {
            aiVerifyCalls++;
            return {
              alipay_aipay_agent_payment_verify_response: {
                code: "10000",
                active: true,
                out_trade_no: params.bizContent.outTradeNo,
                trade_no: `AI_${params.bizContent.outTradeNo}`,
                amount: "1.00",
                buyer_id: "2088102100009999",
              },
            };
          }
          if (method === "alipay.aipay.agent.fulfillment.confirm") {
            aiConfirmCalls++;
            return { alipay_aipay_agent_fulfillment_confirm_response: { code: "10000", trade_no: params.bizContent.trade_no } };
          }
          throw new Error(`unexpected aipay ${method}`);
        },
      },
    });

    const aiCheckout = await rail.createCheckout({ kind: "order", amountFen: 100, subject: "Dual AI Notify", channel: "aipay" });
    const aiNotifyRes = await rail.handleNotify({
      app_id: "2021000199000088",
      out_trade_no: aiCheckout.outTradeNo,
      trade_no: "TR_AIPAY_NOTIFY_1",
      trade_status: "TRADE_SUCCESS",
      total_amount: "1.00",
      sign: "AI_PAY_VALID_SIG",
      sign_type: "RSA2",
    });
    assert.equal(aiNotifyRes.ok, true);
    assert.equal(aiNotifyRes.status, "PAID");
    assert.equal(rail.getTrade(aiCheckout.outTradeNo).channel, "aipay");

    const aiConf = await rail.confirmFulfillment({ outTradeNo: aiCheckout.outTradeNo, tradeNo: "TR_AIPAY_NOTIFY_1", cachedDelivery: { ok: true } });
    assert.equal(aiConf.ok, true);
    assert.equal(aiConfirmCalls, 1);

    const aiSyncCheckout = await rail.createCheckout({ kind: "order", amountFen: 100, subject: "Dual AI Sync", channel: "aipay" });
    const aiSynced = await rail.syncTrade(aiSyncCheckout.outTradeNo);
    assert.equal(aiSynced.status, "PAID");
    assert.equal(aiVerifyCalls, 1);
    assert.equal(sbQueryCalls, 0);
    assert.equal(rail.getTrade(aiSyncCheckout.outTradeNo).channel, "aipay");

    const sbSyncCheckout = await rail.createCheckout({ kind: "order", amountFen: 100, subject: "Dual SB Sync", channel: "auto" });
    const sbSynced = await rail.syncTrade(sbSyncCheckout.outTradeNo);
    assert.equal(sbSynced.status, "PAID");
    assert.equal(sbQueryCalls, 1);
    assert.equal(rail.getTrade(sbSyncCheckout.outTradeNo).channel, "sandbox");

    const sbNotifyCheckout = await rail.createCheckout({ kind: "order", amountFen: 100, subject: "Dual SB Notify", channel: "auto" });
    const sbNotifyRes = await rail.handleNotify({
      app_id: "2021000122000001",
      out_trade_no: sbNotifyCheckout.outTradeNo,
      trade_no: "TR_SB_NOTIFY_1",
      trade_status: "TRADE_SUCCESS",
      total_amount: "1.00",
      sign: "SB_VALID_SIG",
      sign_type: "RSA2",
    });
    assert.equal(sbNotifyRes.ok, true);
    assert.equal(rail.getTrade(sbNotifyCheckout.outTradeNo).channel, "sandbox");

    // 2. Store releaseBudgetCredit releases PENDING only, leaves COMPLETED intact
    const rsvPending = await rail.reserveBudgetCredit("BC_REL_1", { agentId: "61", paidFen: 100 });
    assert.equal(rsvPending.reserved, true);
    const released = await rail.releaseBudgetCredit("BC_REL_1");
    assert.equal(released.released, true);
    assert.equal(rail.getBudgetCredit("BC_REL_1"), null);

    await rail.reserveBudgetCredit("BC_DONE_1", { agentId: "61", paidFen: 100 });
    await rail.claimBudgetCredit("BC_DONE_1", { agentId: "61", paidFen: 100, tx: `0x${"aa".repeat(32)}` });
    const notReleased = await rail.releaseBudgetCredit("BC_DONE_1");
    assert.equal(notReleased.released, false);
    assert.equal(rail.getBudgetCredit("BC_DONE_1").status, "COMPLETED");
    assert.equal(rail.verifyLedgerChain().ok, true);

    // 3. Gateway tests: refundInFlight mutex & TOCTOU block, POST /payments/alipay/challenge, soloSeller 95/0/5 split, budget-credit failure rollback
    const fp = sha256Hex("svc-reg");
    const listings = [
      { id: "solo-svc", name: "Solo Svc", unit: "call", provider: "solo", ledgerListingId: "1", alipay: { priceFen: 100 } },
      { id: "collab-svc", name: "Collab Svc", unit: "call", provider: "collab", ledgerListingId: "2", alipay: { priceFen: 100 } },
      { id: "solo-task", name: "Solo Task", unit: "step", provider: "custom", custom: { kind: "agent", pack: { instructions: "do", references: [], scripts: [] }, defaultUnits: 1 }, ledgerListingId: "3", alipay: { priceFen: 100 } },
    ];
    const ledgerOrders = new Map([
      ["901", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 1_000_000n, units: 1, unitsUsed: 1, status: 4, requestHash: "0x01" }], // Settled solo
      ["902", { listingId: 2n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 1_000_000n, units: 1, unitsUsed: 1, status: 4, requestHash: "0x02" }], // Settled collab
      ["903", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 1_000_000n, units: 1, unitsUsed: 1, status: 3, requestHash: "0x03" }], // Delivered for challenge
      ["904", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 1_000_000n, units: 1, unitsUsed: 0, status: 0, requestHash: "0x04" }], // Funded for refundInFlight
    ]);
    const chain = {
      ledgerId: LEDGER_ID,
      async getListing(id) {
        if (id === 1n) return { provider: providerAcct.address, collaborator: ZERO_ACCOUNT, providerAgentId: 60n, assetType: 1, pricingModel: 0, price: 1_000_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: fp, active: true, callbackURI: "local://solo-svc" };
        if (id === 2n) return { provider: providerAcct.address, collaborator: collabAcct.address, providerAgentId: 60n, assetType: 1, pricingModel: 0, price: 1_000_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: fp, active: true, callbackURI: "local://collab-svc" };
        if (id === 3n) return { provider: providerAcct.address, collaborator: providerAcct.address, providerAgentId: 60n, assetType: 0, pricingModel: 0, price: 1_000_000n, stake: 1_000_000n, settleAsset: CNY_ASSET, fingerprint: fp, active: true, callbackURI: "local://solo-task" };
        throw new Error("InvalidListing");
      },
      async getOrder(id) { return ledgerOrders.get(String(id)) ?? null; },
      async getAgentOwner(id) { return BigInt(id) === 61n ? buyerAcct.address : providerAcct.address; },
      async deliver() { return { hash: `0x${"11".repeat(32)}` }; },
    };

    let invokeCalls = 0;
    let challengeCalls = [];
    let failNextTransfer = true;
    let transferAttempts = 0;
    const challengeTx = `0x${"cc".repeat(32)}`;

    const gw = createGateway({
      listings,
      chain,
      providers: {
        solo: async input => { invokeCalls++; return { result: { ok: input }, unitsUsed: 1 }; },
        collab: async input => { invokeCalls++; return { result: { ok: input }, unitsUsed: 1 }; },
      },
      runner: { available: true, async run() { invokeCalls++; return { result: { ok: true }, unitsUsed: 1 }; } },
      signers: { [providerAcct.address.toLowerCase()]: providerAcct },
      alipay: rail,
      internalBuyer: {
        async challengeOrder({ orderId, evidenceHash }) {
          challengeCalls.push({ orderId, evidenceHash });
          return { txHash: challengeTx };
        },
        async transferFunds({ to, amount }) {
          transferAttempts++;
          if (failNextTransfer) {
            failNextTransfer = false;
            throw Object.assign(new Error("Insufficient ledger balance"), { code: "InsufficientBalance" });
          }
          return { tx: `0x${"dd".repeat(32)}`, to, amount };
        },
      },
      connect: { settleAsset: CNY_ASSET, platformAddress: platformAcct.address },
    });

    const srv = await startServer(gw, 0, "127.0.0.1");
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      // 3a. Solo seller vs Collaborator split in GET /payments/alipay/orders/:orderId (mandate fallback + settled Alipay view)
      const soloMandate = await (await fetch(`${base}/payments/alipay/orders/901`)).json();
      assert.equal(soloMandate.soloSeller, true);
      assert.deepEqual(soloMandate.split, { providerFen: 95, collaboratorFen: 0, platformFen: 5 });

      const collabMandate = await (await fetch(`${base}/payments/alipay/orders/902`)).json();
      assert.equal(collabMandate.soloSeller, false);
      assert.deepEqual(collabMandate.split, { providerFen: 90, collaboratorFen: 5, platformFen: 5 });

      // Also verify settled Alipay-backed solo order view returns 95/0/5
      const soloTrade = await rail.createCheckout({ kind: "order", amountFen: 100, subject: "Solo Settled", channel: "qr" });
      await rail.syncTrade(soloTrade.outTradeNo);
      await rail.bindOrder(soloTrade.outTradeNo, "905", { listingId: "solo-svc", units: 1, buyerAddress: buyerAcct.address });
      ledgerOrders.set("905", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 1_000_000n, units: 1, unitsUsed: 1, status: 4, requestHash: "0x05" });
      await rail.recordSettlement("905", { units: 1, unitsUsed: 1, amountFen: 100, sellerAddress: providerAcct.address, soloSeller: true });
      const soloAlipayOrder = await (await fetch(`${base}/payments/alipay/orders/905`)).json();
      assert.equal(soloAlipayOrder.soloSeller, true);
      assert.deepEqual(soloAlipayOrder.split, { providerFen: 95, collaboratorFen: 0, platformFen: 5 });

      // 3b. POST /payments/alipay/challenge auth & state gates + success
      const platformSig = await platformAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "903") });
      const platChallenge = await fetch(`${base}/payments/alipay/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "903", evidence: "fake model", signature: platformSig }),
      });
      assert.equal(platChallenge.status, 403);
      assert.equal((await platChallenge.json()).error, "challenge_unauthorized");

      const buyerSig901 = await buyerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "901") });
      const wrongStatusChallenge = await fetch(`${base}/payments/alipay/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "901", evidence: "too late", signature: buyerSig901 }),
      });
      assert.equal(wrongStatusChallenge.status, 409);
      assert.equal((await wrongStatusChallenge.json()).error, "order_not_delivered");

      const buyerSig903 = await buyerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "903") });
      const okChallenge = await fetch(`${base}/payments/alipay/challenge`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "903", evidence: "canary mismatch", signature: buyerSig903 }),
      });
      assert.equal(okChallenge.status, 200);
      const chBody = await okChallenge.json();
      assert.equal(chBody.ok, true);
      assert.equal(chBody.orderId, "903");
      assert.equal(chBody.tx, challengeTx);
      assert.equal(chBody.evidenceHash, sha256Hex("canary mismatch"));
      assert.equal(challengeCalls.length, 1);

      // 3c. refundInFlight mutex blocks duplicate refund AND blocks concurrent invoke (409 order_refunded)
      const q904 = await rail.createCheckout({ kind: "order", amountFen: 100, subject: "Refund Mutex", channel: "qr" });
      await rail.syncTrade(q904.outTradeNo);
      const reqHash904 = requestHashFor("solo-svc", "61", { probe: 1 }, "rm1");
      ledgerOrders.set("904", { listingId: 1n, buyerAgentId: 61n, providerAgentId: 60n, payer: buyerAcct.address, operator: buyerAcct.address, settleAsset: CNY_ASSET, amount: 1_000_000n, units: 1, unitsUsed: 0, status: 0, requestHash: reqHash904 });
      await rail.bindOrder(q904.outTradeNo, "904", { listingId: "solo-svc", buyerAgentId: "61", units: 1, requestHash: reqHash904, buyerAddress: buyerAcct.address });

      let releaseRefund;
      refundBarrier = new Promise(r => { releaseRefund = r; });
      const refundReachedSdk = new Promise(r => { refundStarted = r; });
      const sig904 = await buyerAcct.signMessage({ message: taskAuthMessage(chain.ledgerId, "904") });

      const firstRefundPromise = fetch(`${base}/payments/alipay/refund`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "904", reason: "buyer_request", signature: sig904 }),
      });
      await refundReachedSdk;

      const dupRefund = await fetch(`${base}/payments/alipay/refund`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ orderId: "904", reason: "buyer_request", signature: sig904 }),
      });
      assert.equal(dupRefund.status, 409);
      assert.equal((await dupRefund.json()).error, "refund_in_progress");

      const raceInvoke = await fetch(`${base}/invoke/solo-svc`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-payment-order": "904" },
        body: JSON.stringify({ buyerAgentId: "61", input: { probe: 1 }, nonce: "rm1" }),
      });
      assert.equal(raceInvoke.status, 409);
      assert.equal((await raceInvoke.json()).error, "order_refunded");
      assert.equal(invokeCalls, 0);

      releaseRefund();
      refundBarrier = null;
      refundStarted = null;
      const firstRefundRes = await firstRefundPromise;
      assert.equal(firstRefundRes.status, 200);
      assert.equal((await firstRefundRes.json()).ok, true);

      // 3d. POST /payments/alipay/budget-credit releases PENDING lock when transferFunds fails so retry succeeds
      const bcTrade = await rail.createCheckout({
        kind: "budget",
        amountFen: 100,
        subject: "Rollback Topup",
        channel: "qr",
        meta: { agentId: "61", operator: buyerAcct.address.toLowerCase() },
      });
      await rail.syncTrade(bcTrade.outTradeNo);
      const bcSig = await buyerAcct.signMessage({ message: budgetCreditAuthMessage(chain.ledgerId, bcTrade.outTradeNo, buyerAcct.address) });

      const failCredit = await fetch(`${base}/payments/alipay/budget-credit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outTradeNo: bcTrade.outTradeNo, agentId: "61", operator: buyerAcct.address, signature: bcSig }),
      });
      assert.equal(failCredit.status, 502);
      assert.equal((await failCredit.json()).error, "budget_credit_transfer_failed");
      assert.equal(rail.getBudgetCredit(bcTrade.outTradeNo), null);

      const retryCredit = await fetch(`${base}/payments/alipay/budget-credit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ outTradeNo: bcTrade.outTradeNo, agentId: "61", operator: buyerAcct.address, signature: bcSig }),
      });
      assert.equal(retryCredit.status, 200);
      const retryJson = await retryCredit.json();
      assert.equal(retryJson.ok, true);
      assert.equal(retryJson.status, "COMPLETED");
      assert.equal(transferAttempts, 2);
    } finally {
      srv.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("regression: cross-order trade_no_reused, dual syncTrade out_trade_no_mismatch, fulfillment-gated sellerBalances, and pendingSettlements persistence", async () => {
  const keys = makeRsaPair("pkcs8");
  const seller = accountFromKey("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a").address.toLowerCase();
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "agentland-alipay-hardening-"));
  const stateFile = path.join(tmpDir, "alipay.json");

  try {
    // (a.1) Store markPaid enforces atomic cross-order tradeNo uniqueness
    const store = createAlipayStore({ stateFile });
    await store.createTrade({ outTradeNo: "OTN_COLL_1", mode: "sandbox", channel: "qr", kind: "order", amountFen: 100 });
    await store.createTrade({ outTradeNo: "OTN_COLL_2", mode: "sandbox", channel: "qr", kind: "order", amountFen: 100 });
    const paid1 = await store.markPaid("OTN_COLL_1", { tradeNo: "TRADE_UNIQUE_001", paidFen: 100, channel: "sandbox" });
    assert.equal(paid1.idempotent, false);
    assert.equal(paid1.trade.status, "PAID");

    const collision = await store.markPaid("OTN_COLL_2", { tradeNo: "TRADE_UNIQUE_001", paidFen: 100, channel: "sandbox" });
    assert.equal(collision.conflict, true);
    assert.equal(collision.error, "trade_no_reused");
    assert.equal(collision.existingOutTradeNo, "OTN_COLL_1");
    assert.equal(store.getTrade("OTN_COLL_2").status, "PENDING");

    // (a.2 & b) Dual rail handleNotify & syncTrade enforce trade_no_reused and out_trade_no_mismatch
    let queryTradeNo = "TRADE_DUAL_SHARED";
    let aipayReturnedOutTradeNo = "WRONG_OUT_TRADE_NO";
    const dualRail = createAlipayRail({
      env: {
        ALIPAY_MODE: "dual",
        ALIPAY_APP_ID: "2021000122000001",
        ALIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_PUBLIC_KEY: keys.publicKey,
        ALIPAY_AIPAY_APP_ID: "2021000122000002",
        ALIPAY_AIPAY_PRIVATE_KEY: keys.privateKey,
        ALIPAY_AIPAY_PUBLIC_KEY: keys.publicKey,
        ALIPAY_AIPAY_GATEWAY: "https://openapi-sandbox.dl.alipaydev.com/gateway.do",
      },
      sandboxSdk: {
        async exec(method, params) {
          if (method === "alipay.trade.precreate") {
            return { code: "10000", outTradeNo: params.bizContent.outTradeNo, qrCode: `https://qr.alipay.com/${params.bizContent.outTradeNo}` };
          }
          if (method === "alipay.trade.query") {
            return {
              code: "10000",
              outTradeNo: params.bizContent.outTradeNo,
              tradeNo: queryTradeNo,
              tradeStatus: "TRADE_SUCCESS",
              totalAmount: "1.00",
              buyerUserId: "2088102100001111",
            };
          }
          throw new Error(`unexpected sandbox ${method}`);
        },
        pageExecute(_m, _h, params) {
          return `https://openapi-sandbox.dl.alipaydev.com/gateway.do?out_trade_no=${params.bizContent.outTradeNo}`;
        },
        checkNotifySignV2() { return true; },
      },
      aipaySdk: {
        async exec(method, params) {
          if (method === "alipay.aipay.agent.payment.precreate") {
            return { code: "10000", outTradeNo: params.bizContent.outTradeNo, amtPrePayId: `PP_${params.bizContent.outTradeNo}`, amtPaymentLink: `https://aipay.alipay.com/${params.bizContent.outTradeNo}` };
          }
          if (method === "alipay.aipay.agent.payment.verify") {
            return {
              alipay_aipay_agent_payment_verify_response: {
                code: "10000",
                active: true,
                out_trade_no: aipayReturnedOutTradeNo,
                trade_no: "TRADE_AIPAY_MISMATCH",
                amount: "1.00",
              },
            };
          }
          throw new Error(`unexpected aipay ${method}`);
        },
        checkNotifySignV2() { return true; },
      },
    });

    const co1 = await dualRail.createCheckout({ kind: "order", amountFen: 100, subject: "Notify First", channel: "qr" });
    const co2 = await dualRail.createCheckout({ kind: "order", amountFen: 100, subject: "Notify Second", channel: "qr" });
    const co3 = await dualRail.createCheckout({ kind: "order", amountFen: 100, subject: "Sync Collision", channel: "qr" });

    const n1 = await dualRail.handleNotify({ app_id: "2021000122000001", out_trade_no: co1.outTradeNo, trade_no: "TRADE_DUAL_SHARED", trade_status: "TRADE_SUCCESS", total_amount: "1.00", sign: "ok" });
    assert.equal(n1.ok, true);
    assert.equal(n1.status, "PAID");

    const n2 = await dualRail.handleNotify({ app_id: "2021000122000001", out_trade_no: co2.outTradeNo, trade_no: "TRADE_DUAL_SHARED", trade_status: "TRADE_SUCCESS", total_amount: "1.00", sign: "ok" });
    assert.equal(n2.ok, false);
    assert.equal(n2.error, "trade_no_reused");
    assert.equal(dualRail.getTrade(co2.outTradeNo).status, "PENDING");

    const s3 = await dualRail.syncTrade(co3.outTradeNo);
    assert.equal(s3.status, "ERROR");
    assert.equal(s3.error, "trade_no_reused");
    assert.equal(dualRail.getTrade(co3.outTradeNo).status, "PENDING");

    // (b) dual syncTrade rejects mismatched outTradeNo from AI Pay verify
    const coAipay = await dualRail.createCheckout({ kind: "order", amountFen: 100, subject: "AI Pay Mismatch", channel: "aipay" });
    const mismatchRes = await dualRail.syncTrade(coAipay.outTradeNo);
    assert.equal(mismatchRes.status, "ERROR");
    assert.equal(mismatchRes.error, "out_trade_no_mismatch");
    assert.equal(dualRail.getTrade(coAipay.outTradeNo).status, "PENDING");

    // (c) recordSettlement withholds sellerBalances while PENDING_CONFIRM or AI Pay non-FULFILLED, then credits after markFulfilled
    // Case 1: PENDING_CONFIRM with finalize: true withholds sellerBalances
    await store.createTrade({ outTradeNo: "OTN_PEND_CONFIRM", mode: "sandbox", channel: "sandbox", kind: "order", amountFen: 100 });
    await store.markPaid("OTN_PEND_CONFIRM", { tradeNo: "T_PC_1", paidFen: 100, channel: "sandbox" });
    await store.bindOrder("OTN_PEND_CONFIRM", "701", { sellerAddress: seller, amountFen: 100, units: 1 });
    await store.prepareFulfillment("OTN_PEND_CONFIRM", { cachedDelivery: { ok: true } });
    await store.recordSettlement("701", {
      units: 1, unitsUsed: 1, amountFen: 100, chargedFen: 100, unusedFen: 0,
      split: { providerFen: 95, collaboratorFen: 0, platformFen: 5 },
      sellerAddress: seller, soloSeller: true, finalize: true,
    });
    assert.equal(store.getSellerBalance(seller), 0);
    assert.equal(store.getOrderPayment("701").sellerCredited, false);

    // Case 2: AI Pay UNFULFILLED with finalize: true withholds sellerBalances
    await store.createTrade({ outTradeNo: "OTN_AIPAY_UNFUL", mode: "aipay", channel: "aipay", kind: "order", amountFen: 100 });
    await store.markPaid("OTN_AIPAY_UNFUL", { tradeNo: "T_AU_1", paidFen: 100, channel: "aipay" });
    await store.bindOrder("OTN_AIPAY_UNFUL", "702", { sellerAddress: seller, amountFen: 100, units: 1 });
    await store.recordSettlement("702", {
      units: 1, unitsUsed: 1, amountFen: 100, chargedFen: 100, unusedFen: 0,
      split: { providerFen: 95, collaboratorFen: 0, platformFen: 5 },
      sellerAddress: seller, soloSeller: true, finalize: true,
    });
    assert.equal(store.getSellerBalance(seller), 0);
    assert.equal(store.getOrderPayment("702").sellerCredited, false);

    // Case 3: AI Pay trade withheld while PENDING_CONFIRM (finalize: false), then credited after markFulfilled + finalize: true
    await store.createTrade({ outTradeNo: "OTN_AIPAY_OK", mode: "aipay", channel: "aipay", kind: "order", amountFen: 100 });
    await store.markPaid("OTN_AIPAY_OK", { tradeNo: "T_AO_1", paidFen: 100, channel: "aipay" });
    await store.bindOrder("OTN_AIPAY_OK", "703", { sellerAddress: seller, amountFen: 100, units: 1 });
    await store.prepareFulfillment("OTN_AIPAY_OK", { cachedDelivery: { ok: true } });
    await store.recordSettlement("703", {
      units: 1, unitsUsed: 1, amountFen: 100, chargedFen: 100, unusedFen: 0,
      split: { providerFen: 95, collaboratorFen: 0, platformFen: 5 },
      sellerAddress: seller, soloSeller: true, finalize: false,
    });
    assert.equal(store.getSellerBalance(seller), 0);
    await store.markFulfilled("OTN_AIPAY_OK", { tradeNo: "T_AO_1", cachedDelivery: { ok: true } });
    await store.recordSettlement("703", {
      units: 1, unitsUsed: 1, amountFen: 100, chargedFen: 100, unusedFen: 0,
      split: { providerFen: 95, collaboratorFen: 0, platformFen: 5 },
      sellerAddress: seller, soloSeller: true, finalize: true,
    });
    assert.equal(store.getSellerBalance(seller), 95);
    assert.equal(store.getOrderPayment("703").sellerCredited, true);

    // (d) pendingSettlements persists across reload and clears cleanly
    await store.savePendingSettlement("8801", { units: 2, unitsUsed: 1, amountFen: 200, sellerAddress: seller, soloSeller: true });
    assert.equal(store.listPendingSettlements().length, 1);
    assert.equal(store.listPendingSettlements()[0].orderId, "8801");

    const reloadedStore = createAlipayStore({ stateFile });
    const loadedPending = reloadedStore.listPendingSettlements();
    assert.equal(loadedPending.length, 1);
    assert.equal(loadedPending[0].orderId, "8801");
    assert.equal(loadedPending[0].amountFen, 200);
    assert.equal(loadedPending[0].soloSeller, true);

    await reloadedStore.clearPendingSettlement("8801");
    const reloadedAfterClear = createAlipayStore({ stateFile });
    assert.deepEqual(reloadedAfterClear.listPendingSettlements(), []);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("a signed buyer can refund a paid checkout before it binds to an order", async t => {
  const operator = accountFromKey(generateSecretKey());
  const buyer = accountFromKey(generateSecretKey());
  const seller = accountFromKey(generateSecretKey());
  const rail = createAlipayRail({ env: {} });
  const reachedRefund = Promise.withResolvers();
  const finishRefund = Promise.withResolvers();
  const server = await startServer(createGateway({
    listings: [{ id: "unbound-refund", ledgerListingId: "1", alipay: { priceFen: 100 } }],
    chain: {
      ledgerId: LEDGER_ID,
      async getListing() { return { active: true, price: 1_000_000n, stake: 0n, provider: seller.accountId, providerAgentId: 5n, settleAsset: CNY_ASSET }; },
    },
    providers: {},
    signers: {},
    alipay: {
      ...rail,
      async refundTrade(...args) {
        reachedRefund.resolve();
        await finishRefund.promise;
        return rail.refundTrade(...args);
      },
    },
  }), 0, "127.0.0.1");
  t.after(() => { finishRefund.resolve(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (route, body, headers = {}) => fetch(`${base}${route}`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
  const request = { buyerAgentId: "42", operator: operator.accountId, buyerAddress: buyer.accountId, input: "run" };
  const quoted = await post("/invoke/unbound-refund", request);
  assert.equal(quoted.status, 402);
  const { quote: { alipay: { outTradeNo } } } = await quoted.json();
  assert.deepEqual(rail.getTrade(outTradeNo).meta, {
    buyerAgentId: "42", operator: operator.accountId, buyerAddress: buyer.accountId, listingId: "unbound-refund",
    requestHash: requestHashFor("unbound-refund", "42", "run"), units: 1,
  });
  const route = "/payments/alipay/refund";
  const missing = await post(route, { outTradeNo: "missing" });
  assert.equal(missing.status, 404);
  const unpaid = await post(route, { outTradeNo });
  assert.equal(unpaid.status, 402);
  await rail.confirmMockTrade(outTradeNo);

  const message = taskAuthMessage(LEDGER_ID, outTradeNo);
  const stranger = await seller.signMessage({ message });
  const denied = await post(route, { outTradeNo, signature: stranger });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, "refund_unauthorized");
  const signature = await operator.signMessage({ message });
  const refundBody = { outTradeNo, signature, refundFen: 35 };
  const pending = post(route, refundBody);
  await reachedRefund.promise;
  const duplicate = await post(route, refundBody);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).error, "refund_in_progress");
  const invoke = await post("/invoke/unbound-refund", request, { "x-alipay-trade": outTradeNo });
  assert.equal(invoke.status, 409);
  assert.equal((await invoke.json()).error, "refund_in_progress");
  finishRefund.resolve();

  const refunded = await pending;
  assert.equal(refunded.status, 200);
  assert.equal((await refunded.json()).refundFen, 35);
  assert.equal(rail.getTrade(outTradeNo).orderId, null);
  assert.equal(rail.getTrade(outTradeNo).refundedFen, 35);
  assert.equal((await (await post(route, refundBody)).json()).idempotent, true);
  const cap = await post(route, { outTradeNo, signature: await buyer.signMessage({ message }), refundFen: 66, reason: "buyer_request" });
  assert.equal(cap.status, 409);
  assert.equal((await cap.json()).remainingFen, 65);
  const retry = await post("/invoke/unbound-refund", request, { "x-alipay-trade": outTradeNo });
  assert.equal(retry.status, 409);
  assert.equal((await retry.json()).error, "order_refunded");
});
