// Unified Alipay settlement rail entrypoint (Mock + Sandbox + AI Pay 402 + Dual).
import { createHash, randomBytes } from "node:crypto";
import { isAccountId, normalizeAccountId } from "../ledger/crypto.mjs";
import { amountsEqual, buildPaymentValidation, createAiPayClient, formatISO8601Beijing, parsePaymentProof } from "./aipay.mjs";
import { loadAlipayConfig } from "./config.mjs";
import {
  FEN_SCALE,
  fenToUnits,
  formatCny,
  formatYuan,
  requireNonNegativeFen,
  requirePositiveFen,
  splitCny90_5_5,
  unitsToFen,
  yuanToFen,
} from "./money.mjs";
import { createSandboxClient, parseNotifyParams } from "./sandbox.mjs";
import { createAlipayStore } from "./store.mjs";

export { FEN_SCALE, unitsToFen, fenToUnits, formatCny, formatYuan, splitCny90_5_5 };

const VALID_KINDS = new Set(["order", "budget", "stake", "credits"]);
const VALID_CHANNELS = new Set(["qr", "page", "aipay", "auto"]);
const ALLOWED_REFUND_REASONS = new Set(["unused", "reject", "slash", "cancel", "buyer_request", "manual", "smoke"]);
const DETERMINISTIC_SANDBOX_REFUND_LIMIT_CODES = new Set([
  "ACQ.REFUND_AMT_NOT_EQUAL_TOTAL",
  "ACQ.TRADE_HAS_SUCCESS",
  "ACQ.TRADE_STATUS_ERROR",
  "ACQ.REASON_ILLEGAL_STATUS",
  "ACQ.REASON_TRADE_BEEN_FREEZEN",
  "ACQ.PART_REFUND_NOT_SUPPORT",
]);

const MOCK_PERSONAS = {
  mock_buyer: {
    userId: "2088102100000001",
    openId: "alipay_open_buyer_001",
    accountId: "alipay:2088102100000001",
    nickName: "林小买 (演示买家)",
    name: "林小买 (演示买家)",
    nameEn: "Alex Buyer (Demo)",
    role: "buyer",
    verified: true,
    creditTier: "EXCELLENT",
    badge: "实名认证 · 芝麻信用极好",
    badgeEn: "Verified · Zhima Credit Excellent",
  },
  mock_creator: {
    userId: "2088102100000002",
    openId: "alipay_open_creator_002",
    accountId: "alipay:2088102100000002",
    nickName: "陈匠心 (演示创作者)",
    name: "陈匠心 (演示创作者)",
    nameEn: "Sam Creator (Demo)",
    role: "creator",
    verified: true,
    creditTier: "EXCELLENT",
    badge: "实名开发者 · 支付宝签约商家",
    badgeEn: "Verified Creator · Alipay Merchant",
  },
  mock_impostor: {
    userId: "2088102100000003",
    openId: "alipay_open_impostor_003",
    accountId: "alipay:2088102100000003",
    nickName: "冒充者测试号",
    name: "冒充者测试号",
    nameEn: "Impostor Test Seller",
    role: "impostor",
    verified: true,
    creditTier: "WATCH",
    badge: "演示对照账号 · 仅缴纳低额保证金",
    badgeEn: "Demo Counterparty · Low Collateral",
  },
};

function cleanSubject(raw, fallback = "AgentLand Capability") {
  const text = String(raw || fallback).replace(/[&=/\\<>]/g, " ").replace(/\s+/g, " ").trim();
  return (text || fallback).slice(0, 120);
}

function sanitizeReason(reason) {
  const cleaned = String(reason || "manual").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 32);
  return ALLOWED_REFUND_REASONS.has(cleaned) ? cleaned : "manual";
}

function cleanPayeeIdentity(raw) {
  return String(raw ?? "").trim().replace(/^alipay:/i, "").trim();
}

export function detectPayeeIdentityType(identity) {
  const clean = cleanPayeeIdentity(identity);
  if (/^2088\d{12}$/.test(clean)) return "ALIPAY_USER_ID";
  if (/^(?:alipay_)?open_/i.test(clean)) return "ALIPAY_OPEN_ID";
  return "ALIPAY_LOGON_ID";
}

function detectTransInType(identity) {
  const clean = cleanPayeeIdentity(identity);
  if (/^2088\d{12}$/.test(clean)) return "userId";
  if (/^(?:alipay_)?open_/i.test(clean)) return "openId";
  return "loginName";
}

/**
 * Create the Alipay settlement rail facade.
 * @param {object} [opts]
 * @param {Record<string, string|undefined>} [opts.env]
 * @param {string|null} [opts.stateFile]
 * @param {() => number} [opts.now]
 * @param {(...args: any[]) => void} [opts.log]
 * @param {object|null} [opts.sandboxSdk]  optional SDK injection for tests
 * @param {object|null} [opts.aipaySdk]    optional SDK injection for tests
 */
export function createAlipayRail({
  env = process.env,
  stateFile = null,
  now = Date.now,
  log = console.warn,
  sandboxSdk = null,
  aipaySdk = null,
} = {}) {
  const cfg = loadAlipayConfig(env);
  const store = createAlipayStore({ stateFile, now });
  const sandbox = createSandboxClient(cfg.sandbox, { sdk: sandboxSdk });
  const aipay = createAiPayClient(cfg.aipay, { sdk: aipaySdk, now });
  const pendingQuoteLocks = new Map();
  const pendingRefundLocks = new Map();
  const pendingConfirmLocks = new Map();
  const pendingPayoutLocks = new Map();
  let tradeSeq = 0;

  const nextOutTradeNo = () => `AL_${Number(now())}_${++tradeSeq}_${randomBytes(3).toString("hex")}`;

  function status() {
    return {
      rail: "alipay",
      mode: cfg.mode,
      currency: "CNY",
      sandboxConfigured: cfg.sandboxConfigured,
      aipayConfigured: cfg.aipayConfigured,
      enterpriseSplit: Boolean(cfg.enterprise?.autoSplit),
      enterpriseTransfer: Boolean(cfg.enterprise?.autoTransfer),
      certConfigured: Boolean(cfg.sandbox?.certConfigured),
    };
  }

  function resolveQuoteFen({ listing, ledgerListing, units }) {
    const qty = Number(units ?? 1);
    if (!Number.isInteger(qty) || qty < 1) {
      throw new RangeError("units 必须是正整数 / units must be a positive integer");
    }
    if (ledgerListing?.price !== undefined && ledgerListing?.price !== null && BigInt(ledgerListing.price) > 0n) {
      return unitsToFen(BigInt(ledgerListing.price) * BigInt(qty));
    }
    if (listing?.alipay?.priceFen !== undefined && listing?.alipay?.priceFen !== null) {
      return requirePositiveFen(BigInt(listing.alipay.priceFen) * BigInt(qty), "priceFen");
    }
    if (listing?.local?.priceUnits !== undefined && listing?.local?.priceUnits !== null) {
      return unitsToFen(BigInt(listing.local.priceUnits) * BigInt(qty));
    }
    throw new Error(`无法计算商品的人民币报价：${listing?.id ?? "unknown"} / Cannot compute CNY quote for listing`);
  }

  async function issuePaymentArtifacts({ outTradeNo, amountFen, amountYuan, subject, channel, buyerAgentId, kind, payBeforeSeconds = 1800, payBeforeMs = null }) {
    let qrCode;
    let checkoutUrl;
    let prePayId;
    let amtPaymentLink;

    if (cfg.mode === "mock") {
      if (channel === "qr" || channel === "auto") {
        qrCode = `alipay-mock://qr?outTradeNo=${outTradeNo}&amount=${amountYuan}`;
      }
      if (channel === "page" || channel === "auto") {
        checkoutUrl = `alipay-mock://page?outTradeNo=${outTradeNo}&amount=${amountYuan}`;
      }
      if (channel === "aipay" || channel === "auto") {
        prePayId = `PREPAY_${outTradeNo}`;
        amtPaymentLink = `alipays://platformapi/startapp?appId=aipay-mock&prePayId=${prePayId}&outTradeNo=${outTradeNo}&amount=${amountYuan}`;
      }
      return { qrCode, checkoutUrl, prePayId, amtPaymentLink };
    }

    if (cfg.mode === "sandbox") {
      if (channel === "aipay") {
        throw new Error("当前为沙箱模式，未配置 AI Pay / AI Pay is not configured in sandbox mode");
      }
      if (channel === "page") {
        checkoutUrl = sandbox.pagePayUrl({ outTradeNo, amountYuan, subject, method: "GET" });
        return { checkoutUrl };
      }
      // "qr" or "auto": try precreate + generate PC web checkout URL.
      try {
        const pre = await sandbox.precreate({ outTradeNo, amountYuan, subject });
        qrCode = pre.qrCode;
      } catch (err) {
        if (channel === "qr") throw err;
        log(`[alipay] precreate failed in auto channel, falling back to page.pay: ${err.message}`);
      }
      checkoutUrl = sandbox.pagePayUrl({ outTradeNo, amountYuan, subject, method: "GET" });
      return { ...(qrCode && { qrCode }), checkoutUrl };
    }

    if (cfg.mode === "aipay") {
      if (channel === "qr" || channel === "page") {
        throw new Error("当前仅配置了 AI Pay，不支持当面付或电脑网站支付 / Only AI Pay is configured");
      }
      if (channel === "auto") {
        try {
          const res = await aipay.precreatePayment({ outTradeNo, goodsName: subject, amountYuan, payBeforeSeconds, payBeforeMs, buyerAgentId });
          return {
            prePayId: res.prePayId ?? undefined,
            amtPaymentLink: res.amtPaymentLink ?? undefined,
          };
        } catch (err) {
          log(`[alipay] aipay precreate warning (using local Payment-Needed RSA2): ${err.message}`);
          return {};
        }
      }
      const res = await aipay.precreatePayment({ outTradeNo, goodsName: subject, amountYuan, payBeforeSeconds, payBeforeMs, buyerAgentId });
      return {
        prePayId: res.prePayId ?? undefined,
        amtPaymentLink: res.amtPaymentLink ?? undefined,
      };
    }

    // cfg.mode === "dual"
    if (channel === "aipay") {
      const res = await aipay.precreatePayment({ outTradeNo, goodsName: subject, amountYuan, payBeforeSeconds, payBeforeMs, buyerAgentId });
      return {
        prePayId: res.prePayId ?? undefined,
        amtPaymentLink: res.amtPaymentLink ?? undefined,
      };
    }
    if (channel === "page") {
      checkoutUrl = sandbox.pagePayUrl({ outTradeNo, amountYuan, subject, method: "GET" });
      return { checkoutUrl };
    }
    if (channel === "qr") {
      const pre = await sandbox.precreate({ outTradeNo, amountYuan, subject });
      checkoutUrl = sandbox.pagePayUrl({ outTradeNo, amountYuan, subject, method: "GET" });
      return { qrCode: pre.qrCode, checkoutUrl };
    }

    // dual + auto: produce Sandbox QR/Page AND AI Pay 402 link where applicable.
    let lastError = null;
    try {
      const pre = await sandbox.precreate({ outTradeNo, amountYuan, subject });
      qrCode = pre.qrCode;
    } catch (err) {
      lastError = err;
      log(`[alipay] dual precreate warning: ${err.message}`);
    }
    try {
      checkoutUrl = sandbox.pagePayUrl({ outTradeNo, amountYuan, subject, method: "GET" });
    } catch (err) {
      lastError = err;
      log(`[alipay] dual pagePayUrl warning: ${err.message}`);
    }
    const wantAipayPrecreate = aipay.configured && (!cfg.aipay.isExactSandboxMode || Boolean(aipaySdk) || /^(on|yes|true|1)$/i.test(String(env.ALIPAY_AIPAY_PRECREATE ?? "").trim()));
    if (kind === "order" && wantAipayPrecreate) {
      try {
        const res = await aipay.precreatePayment({ outTradeNo, goodsName: subject, amountYuan, payBeforeSeconds, payBeforeMs, buyerAgentId });
        prePayId = res.prePayId ?? undefined;
        amtPaymentLink = res.amtPaymentLink ?? undefined;
      } catch (err) {
        lastError = err;
        log(`[alipay] dual aipay precreate warning: ${err.message}`);
      }
    }
    if (!qrCode && !checkoutUrl && !amtPaymentLink) {
      throw lastError || new Error("支付宝双通道下单失败 / Dual Alipay checkout creation failed");
    }
    return {
      ...(qrCode && { qrCode }),
      ...(checkoutUrl && { checkoutUrl }),
      ...(prePayId && { prePayId }),
      ...(amtPaymentLink && { amtPaymentLink }),
    };
  }

  function formatQuoteFromTrade(trade) {
    return {
      amountFen: trade.amountFen,
      amountYuan: trade.amountYuan,
      displayAmount: trade.displayAmount,
      currency: "CNY",
      outTradeNo: trade.outTradeNo,
      ...(trade.resourceId && { resourceId: trade.resourceId }),
      ...(trade.payBefore && { payBefore: trade.payBefore }),
      ...(trade.paymentNeeded && { paymentNeeded: trade.paymentNeeded }),
      ...(trade.prePayId && { prePayId: trade.prePayId }),
      ...(trade.amtPaymentLink && { amtPaymentLink: trade.amtPaymentLink }),
      ...(trade.qrCode && { qrCode: trade.qrCode }),
      ...(trade.checkoutUrl && { checkoutUrl: trade.checkoutUrl, cashier_url: trade.checkoutUrl }),
      mode: cfg.mode,
    };
  }

  async function quoteFor({ listing, ledgerListing = null, buyerAgentId = null, operator = null, buyerAddress = null, units = 1, requestHash = null, resourceId = null, payBeforeSeconds = 1800 } = {}) {
    const amountFen = resolveQuoteFen({ listing, ledgerListing, units });
    operator = isAccountId(operator) ? normalizeAccountId(operator) : null;
    buyerAddress = isAccountId(buyerAddress) ? normalizeAccountId(buyerAddress) : null;
    const query = {
      listingId: listing?.id,
      buyerAgentId,
      operator,
      buyerAddress,
      units,
      requestHash,
      amountFen,
      mode: cfg.mode,
    };
    const existing = store.findPendingQuote(query);
    if (existing) {
      return formatQuoteFromTrade(existing);
    }

    const lockKey = requestHash
      ? `${listing?.id ?? ""}|${buyerAgentId ?? ""}|${Number(units)}|${String(requestHash)}|${amountFen}|${operator ?? ""}|${buyerAddress ?? ""}`
      : null;
    if (lockKey && pendingQuoteLocks.has(lockKey)) {
      return pendingQuoteLocks.get(lockKey);
    }

    const run = (async () => {
      const rechecked = store.findPendingQuote(query);
      if (rechecked) {
        return formatQuoteFromTrade(rechecked);
      }
      const outTradeNo = nextOutTradeNo();
      const amountYuan = formatYuan(amountFen);
      const displayAmount = formatCny(amountFen);
      const subject = cleanSubject(`AgentLand ${listing?.name || listing?.id || "Service"} x${units}`);
      const effectiveResourceId = resourceId ? String(resourceId) : `${listing?.id || "service"}:${outTradeNo}`;
      const clampedTtl = Math.max(60, Math.min(12 * 3600, Number(payBeforeSeconds) || 1800));
      const payBeforeMs = Number(now()) + clampedTtl * 1000;
      const canBuildPaymentNeeded = cfg.mode === "mock" || aipay.configured;
      const paymentNeededObj = canBuildPaymentNeeded
        ? aipay.buildPaymentNeededFor({
            outTradeNo,
            goodsName: subject,
            amountYuan,
            resourceId: effectiveResourceId,
            payBeforeSeconds: clampedTtl,
            payBeforeMs,
          })
        : null;
      const payBefore = paymentNeededObj?.protocol?.pay_before ?? formatISO8601Beijing(payBeforeMs);
      const paymentNeeded = paymentNeededObj?.headerValue ?? null;
      const artifacts = await issuePaymentArtifacts({
        outTradeNo,
        amountFen,
        amountYuan,
        subject,
        channel: "auto",
        buyerAgentId,
        kind: "order",
        payBeforeSeconds: clampedTtl,
        payBeforeMs,
      });

      await store.createTrade({
        outTradeNo,
        mode: cfg.mode,
        channel: "auto",
        kind: "order",
        status: "PENDING",
        amountFen,
        subject,
        resourceId: effectiveResourceId,
        payBefore,
        ...(paymentNeeded && { paymentNeeded }),
        meta: {
          ...(listing?.id !== undefined && { listingId: String(listing.id) }),
          ...(buyerAgentId !== undefined && buyerAgentId !== null && { buyerAgentId: String(buyerAgentId) }),
          ...(operator && { operator }),
          ...(buyerAddress && { buyerAddress }),
          units: Number(units),
          ...(requestHash && { requestHash: String(requestHash) }),
        },
        ...artifacts,
      });

      return {
        amountFen,
        amountYuan,
        displayAmount,
        currency: "CNY",
        outTradeNo,
        resourceId: effectiveResourceId,
        payBefore,
        ...(paymentNeeded && { paymentNeeded }),
        ...artifacts,
        ...(artifacts.checkoutUrl && { cashier_url: artifacts.checkoutUrl }),
        mode: cfg.mode,
      };
    })();

    if (lockKey) {
      pendingQuoteLocks.set(lockKey, run);
      try {
        return await run;
      } finally {
        pendingQuoteLocks.delete(lockKey);
      }
    }
    return run;
  }

  async function createCheckout({ kind = "order", amountFen, subject, meta = {}, channel = "auto" } = {}) {
    if (!VALID_KINDS.has(kind)) {
      throw new Error(`无效的结算类型 "${kind}" / Invalid checkout kind "${kind}"`);
    }
    if (!VALID_CHANNELS.has(channel)) {
      throw new Error(`无效的支付渠道 "${channel}" / Invalid checkout channel "${channel}"`);
    }
    const fen = requirePositiveFen(amountFen, "amountFen");
    const amountYuan = formatYuan(fen);
    const displayAmount = formatCny(fen);
    const outTradeNo = nextOutTradeNo();
    const cleanSubj = cleanSubject(subject, `AgentLand ${kind}`);

    const artifacts = await issuePaymentArtifacts({
      outTradeNo,
      amountFen: fen,
      amountYuan,
      subject: cleanSubj,
      channel,
      buyerAgentId: meta?.buyerAgentId ?? null,
      kind,
    });

    await store.createTrade({
      outTradeNo,
      mode: cfg.mode,
      channel,
      kind,
      status: "PENDING",
      amountFen: fen,
      subject: cleanSubj,
      meta,
      ...artifacts,
    });

    return {
      outTradeNo,
      amountFen: fen,
      amountYuan,
      displayAmount,
      ...artifacts,
      ...(artifacts.checkoutUrl && { cashier_url: artifacts.checkoutUrl }),
      mode: cfg.mode,
      status: "PENDING",
    };
  }

  function proofDigest(raw) {
    if (!raw) return null;
    return createHash("sha256").update(String(raw), "utf8").digest("hex");
  }

  async function verifyPaymentProof({ proof, listingId = null, requestHash = null, amountFen = null, units = null, buyerAgentId = null, resourceId = null } = {}) {
    const parsed = parsePaymentProof(proof);
    if (!parsed) {
      return { ok: false, reason: "缺少或无法解析 Payment-Proof 支付凭证 / Missing or malformed Payment-Proof" };
    }

    const proofOutTradeNo = parsed.outTradeNo ?? parsed.out_trade_no ?? null;
    const proofPrePayId = parsed.prePayId ?? parsed.amtPrePayId ?? parsed.amt_pre_pay_id ?? null;
    const proofResourceId = parsed.resourceId ?? parsed.resource_id ?? null;
    const proofTradeNo = parsed.tradeNo ?? parsed.trade_no ?? null;
    const proofBuyerId = parsed.buyerId ?? parsed.buyer_id ?? parsed.payer ?? null;

    if (parsed.listingId !== undefined && listingId !== null && String(parsed.listingId) !== String(listingId)) {
      return { ok: false, ...(proofOutTradeNo && { outTradeNo: proofOutTradeNo }), reason: "付款凭证与目标商品不匹配 / Payment-Proof listingId mismatch" };
    }
    if (parsed.requestHash !== undefined && requestHash !== null && String(parsed.requestHash).toLowerCase() !== String(requestHash).toLowerCase()) {
      return { ok: false, ...(proofOutTradeNo && { outTradeNo: proofOutTradeNo }), reason: "付款凭证与当前请求摘要不匹配 / Payment-Proof requestHash mismatch" };
    }
    if (parsed.units !== undefined && units !== null && Number(parsed.units) !== Number(units)) {
      return { ok: false, ...(proofOutTradeNo && { outTradeNo: proofOutTradeNo }), reason: "付款凭证与当前数量不匹配 / Payment-Proof units mismatch" };
    }
    if (parsed.buyerAgentId !== undefined && buyerAgentId !== null && String(parsed.buyerAgentId) !== String(buyerAgentId)) {
      return { ok: false, ...(proofOutTradeNo && { outTradeNo: proofOutTradeNo }), reason: "付款凭证与当前买方身份不匹配 / Payment-Proof buyerAgentId mismatch" };
    }
    if (proofResourceId && resourceId !== null && resourceId !== undefined && String(proofResourceId) !== String(resourceId)) {
      return { ok: false, ...(proofOutTradeNo && { outTradeNo: proofOutTradeNo }), reason: "付款凭证与目标资源不匹配 / Payment-Proof resource_id mismatch" };
    }

    const checkBindingAndAmount = (trade, { paidFenOverride = null, verifiedTotalFen = null, checkAmount = true } = {}) => {
      if (!trade) {
        return "未找到对应的本地交易记录 / Local trade record not found for Payment-Proof";
      }
      if (cfg.mode !== "mock" && (trade.mode === "mock" || trade.channel === "mock")) {
        return "模拟模式订单不能在非模拟模式下核验，请重新发起支付 / Mock-mode trade cannot be verified in non-mock mode";
      }
      if (trade.kind !== "order") {
        return `交易类型无效（${trade.kind}），仅支持订单交易 / Trade kind "${trade.kind}" cannot settle an order`;
      }
      if (trade.status === "CLOSED" || trade.status === "REFUNDED") {
        return `交易状态不可用（${trade.status}） / Trade status is ${trade.status}`;
      }
      if (trade.status === "PENDING" && (trade.fulfillStatus || "UNFULFILLED") === "UNFULFILLED" && trade.payBefore) {
        const payBeforeMs = Date.parse(trade.payBefore);
        if (Number.isFinite(payBeforeMs) && payBeforeMs <= Number(now())) {
          return "支付报价已超过 pay_before 有效期，请重新发起 402 请求 / Payment-Needed pay_before expired";
        }
      }
      if (proofResourceId && trade.resourceId && String(proofResourceId) !== String(trade.resourceId)) {
        return "付款凭证 resource_id 与订单不一致 / Trade resource_id mismatch";
      }
      if (resourceId !== null && resourceId !== undefined && trade.resourceId && String(resourceId) !== String(trade.resourceId)) {
        return "请求 resource_id 与订单不一致 / Order resource_id mismatch";
      }
      if (trade.orderId) {
        const boundOrder = store.getOrderPayment(trade.orderId);
        if (boundOrder) {
          if (listingId !== null && listingId !== undefined && (!boundOrder.listingId || String(boundOrder.listingId) !== String(listingId))) {
            return "该交易已绑定其他商品订单 / Trade is already bound to a different listing";
          }
          if (requestHash !== null && requestHash !== undefined && (!boundOrder.requestHash || String(boundOrder.requestHash).toLowerCase() !== String(requestHash).toLowerCase())) {
            return "该交易已绑定其他请求摘要 / Trade is already bound to a different requestHash";
          }
        }
      }
      if (listingId !== null && listingId !== undefined) {
        if (!trade.meta?.listingId || String(trade.meta.listingId) !== String(listingId)) {
          return "付款凭证绑定的商品与当前请求不一致 / Trade listingId mismatch";
        }
      }
      if (requestHash !== null && requestHash !== undefined) {
        if (!trade.meta?.requestHash || String(trade.meta.requestHash).toLowerCase() !== String(requestHash).toLowerCase()) {
          return "付款凭证绑定的请求摘要与当前请求不一致 / Trade requestHash mismatch";
        }
      }
      if (units !== null && units !== undefined) {
        if (trade.meta?.units === undefined || trade.meta?.units === null || Number(trade.meta.units) !== Number(units)) {
          return "付款凭证绑定的数量与当前请求不一致 / Trade units mismatch";
        }
      }
      const boundBuyerId = trade.meta?.buyerAgentId;
      if (buyerAgentId !== null && buyerAgentId !== undefined && boundBuyerId !== undefined && boundBuyerId !== null && String(boundBuyerId) !== "") {
        if (String(boundBuyerId) !== String(buyerAgentId)) {
          return "付款凭证绑定的买方身份与当前请求不一致 / Trade buyerAgentId mismatch";
        }
      }
      if (checkAmount) {
        const requiredFen = amountFen !== null && amountFen !== undefined ? Number(amountFen) : Number(trade.amountFen ?? 0);
        const effectivePaidFen = paidFenOverride !== null && paidFenOverride !== undefined ? Number(paidFenOverride) : Number(trade.paidFen ?? 0);
        if (requiredFen > 0 && effectivePaidFen < requiredFen) {
          return `实付金额不足：实付 ${formatCny(effectivePaidFen)}，应付 ${formatCny(requiredFen)} / Insufficient payment: paid ${formatCny(effectivePaidFen)} < required ${formatCny(requiredFen)}`;
        }
        if (verifiedTotalFen !== null && verifiedTotalFen !== undefined) {
          const minRequired = Math.max(requiredFen, Number(trade.amountFen ?? 0));
          if (minRequired > 0 && verifiedTotalFen < minRequired) {
            return `AI Pay 实付金额不足：实付 ${formatCny(verifiedTotalFen)}，应付 ${formatCny(minRequired)} / AI Pay paid amount ${formatCny(verifiedTotalFen)} < required ${formatCny(minRequired)}`;
          }
        }
      }
      return null;
    };

    const checkReusableTradeNo = (candidateTradeNo, targetOutTradeNo) => {
      if (!candidateTradeNo) return null;
      const used = store.findTradeByTradeNo(candidateTradeNo);
      if (used && (!targetOutTradeNo || used.outTradeNo !== targetOutTradeNo)) {
        return `支付宝交易号 trade_no（${candidateTradeNo}）已被其他订单使用，禁止跨单复用 / Alipay trade_no already used by another order`;
      }
      return null;
    };

    const existingTrade = proofOutTradeNo
      ? store.getTrade(proofOutTradeNo)
      : proofPrePayId
        ? store.findTradeByPrePayId(proofPrePayId)
        : proofTradeNo
          ? store.findTradeByTradeNo(proofTradeNo)
          : null;

    const tradeNoCollision = checkReusableTradeNo(proofTradeNo, existingTrade?.outTradeNo ?? proofOutTradeNo);
    if (tradeNoCollision) {
      return { ok: false, ...(existingTrade?.outTradeNo ? { outTradeNo: existingTrade.outTradeNo } : proofOutTradeNo ? { outTradeNo: proofOutTradeNo } : {}), reason: tradeNoCollision };
    }

    if (cfg.mode === "mock") {
      if (!existingTrade) {
        return { ok: false, ...(proofOutTradeNo && { outTradeNo: proofOutTradeNo }), reason: "未找到对应交易订单 / Trade not found for Payment-Proof" };
      }
      if (existingTrade.status !== "PAID") {
        return { ok: false, outTradeNo: existingTrade.outTradeNo, reason: "交易尚未支付确认 / Trade has not been paid yet" };
      }
      const err = checkBindingAndAmount(existingTrade);
      if (err) return { ok: false, outTradeNo: existingTrade.outTradeNo, reason: err };
      return {
        ok: true,
        tradeNo: existingTrade.tradeNo,
        outTradeNo: existingTrade.outTradeNo,
        resourceId: existingTrade.resourceId ?? undefined,
        fulfillStatus: existingTrade.fulfillStatus ?? "UNFULFILLED",
        ...(existingTrade.cachedDelivery !== undefined && existingTrade.cachedDelivery !== null && { cachedDelivery: existingTrade.cachedDelivery }),
        buyerId: existingTrade.buyerId || proofBuyerId || "mock_buyer",
      };
    }

    if (cfg.mode === "aipay" || cfg.mode === "dual") {
      if (proofOutTradeNo && !existingTrade) {
        return { ok: false, outTradeNo: proofOutTradeNo, reason: "未找到对应本地交易订单 / Local trade record not found for Payment-Proof" };
      }
      if (existingTrade) {
        const preCheckErr = checkBindingAndAmount(existingTrade, { checkAmount: false });
        if (preCheckErr) {
          return { ok: false, outTradeNo: existingTrade.outTradeNo, reason: preCheckErr };
        }
      }
      // Safe idempotent retry if order was already paid via verified Payment-Proof and is in PENDING_CONFIRM or FULFILLED.
      if (
        existingTrade?.status === "PAID" &&
        (existingTrade.fulfillStatus === "FULFILLED" || existingTrade.fulfillStatus === "PENDING_CONFIRM")
      ) {
        const err = checkBindingAndAmount(existingTrade);
        if (err) return { ok: false, outTradeNo: existingTrade.outTradeNo, reason: err };
        const incomingDigest = proofDigest(parsed.paymentProof);
        const matchesTrade = Boolean(proofTradeNo && existingTrade.tradeNo && String(proofTradeNo) === String(existingTrade.tradeNo));
        const matchesDigest = Boolean(
          existingTrade.paymentProofDigest &&
          incomingDigest &&
          existingTrade.paymentProofDigest === incomingDigest,
        );
        if (matchesTrade && matchesDigest) {
          return {
            ok: true,
            idempotent: true,
            tradeNo: existingTrade.tradeNo ?? undefined,
            outTradeNo: existingTrade.outTradeNo,
            resourceId: existingTrade.resourceId ?? undefined,
            fulfillStatus: existingTrade.fulfillStatus,
            ...(existingTrade.cachedDelivery !== undefined && existingTrade.cachedDelivery !== null && { cachedDelivery: existingTrade.cachedDelivery }),
            buyerId: existingTrade.buyerId || proofBuyerId || undefined,
          };
        }
      }
      try {
        const verified = await aipay.verifyProof({
          proof,
          outTradeNo: proofOutTradeNo ?? existingTrade?.outTradeNo,
          prePayId: proofPrePayId ?? existingTrade?.prePayId,
        });
        if (!verified.ok) {
          return {
            ok: false,
            ...(verified.outTradeNo && { outTradeNo: verified.outTradeNo }),
            reason: verified.reason,
          };
        }
        if (!verified.outTradeNo) {
          return {
            ok: false,
            ...(proofOutTradeNo && { outTradeNo: proofOutTradeNo }),
            reason: "AI Pay 核验响应缺少 out_trade_no / AI Pay verify response missing out_trade_no",
          };
        }
        if (proofOutTradeNo && String(verified.outTradeNo) !== String(proofOutTradeNo)) {
          return {
            ok: false,
            outTradeNo: proofOutTradeNo,
            reason: "AI Pay 返回 out_trade_no 与凭证不匹配 / AI Pay out_trade_no mismatch",
          };
        }
        const resolvedTrade = store.getTrade(verified.outTradeNo);
        if (!resolvedTrade) {
          return {
            ok: false,
            outTradeNo: verified.outTradeNo,
            reason: "未找到对应本地交易订单 / Local trade record not found for Payment-Proof",
          };
        }
        const verifiedCollision = checkReusableTradeNo(verified.tradeNo, resolvedTrade.outTradeNo);
        if (verifiedCollision) {
          return { ok: false, outTradeNo: resolvedTrade.outTradeNo, reason: verifiedCollision };
        }
        if (verified.outTradeNo && String(verified.outTradeNo) !== String(resolvedTrade.outTradeNo)) {
          return { ok: false, outTradeNo: resolvedTrade.outTradeNo, reason: "AI Pay 返回 out_trade_no 与订单不匹配 / AI Pay out_trade_no mismatch" };
        }
        if (verified.resourceId && resolvedTrade.resourceId && String(verified.resourceId) !== String(resolvedTrade.resourceId)) {
          return { ok: false, outTradeNo: resolvedTrade.outTradeNo, reason: "AI Pay 返回 resource_id 与订单不匹配 / AI Pay resource_id mismatch" };
        }

        const expectedYuan = resolvedTrade.amountYuan || formatYuan(resolvedTrade.amountFen);
        let paidFen;
        let verifiedTotalFen = null;
        if (verified.totalAmount !== null && verified.totalAmount !== undefined) {
          if (!amountsEqual(verified.totalAmount, expectedYuan)) {
            return {
              ok: false,
              outTradeNo: resolvedTrade.outTradeNo,
              reason: `AI Pay 实付金额与订单不符：实付 ¥${verified.totalAmount}，应付 ¥${expectedYuan} / AI Pay amount mismatch: got ${verified.totalAmount}, expected ${expectedYuan}`,
            };
          }
          verifiedTotalFen = yuanToFen(verified.totalAmount);
          paidFen = verifiedTotalFen;
        } else if (verified.isExactSandboxMode) {
          paidFen = Number(resolvedTrade.amountFen ?? 0);
        } else {
          return {
            ok: false,
            outTradeNo: resolvedTrade.outTradeNo,
            reason: "AI Pay 核验响应缺少实付金额 amount（仅沙箱 api_mock_service_id 允许回退） / AI Pay verify response missing amount",
          };
        }

        const err = checkBindingAndAmount(resolvedTrade, { paidFenOverride: paidFen, verifiedTotalFen });
        if (err) {
          return { ok: false, outTradeNo: resolvedTrade.outTradeNo, reason: err };
        }
        const paidMark = await store.markPaid(resolvedTrade.outTradeNo, {
          tradeNo: verified.tradeNo,
          paidFen,
          buyerId: verified.buyerId || proofBuyerId,
          paymentProofDigest: proofDigest(parsed.paymentProof),
          channel: "aipay",
        });
        if (paidMark?.conflict) {
          return {
            ok: false,
            outTradeNo: resolvedTrade.outTradeNo,
            reason: `支付宝交易号已被其它订单 (${paidMark.existingOutTradeNo}) 使用，拒绝重复核验 / Alipay trade_no already used by another order`,
          };
        }
        const updatedTrade = store.getTrade(resolvedTrade.outTradeNo);
        return {
          ok: true,
          tradeNo: verified.tradeNo ?? resolvedTrade.tradeNo ?? undefined,
          outTradeNo: resolvedTrade.outTradeNo,
          resourceId: resolvedTrade.resourceId ?? verified.resourceId ?? undefined,
          fulfillStatus: updatedTrade?.fulfillStatus ?? "UNFULFILLED",
          ...(updatedTrade?.cachedDelivery !== undefined && updatedTrade?.cachedDelivery !== null && { cachedDelivery: updatedTrade.cachedDelivery }),
          buyerId: verified.buyerId || resolvedTrade.buyerId || proofBuyerId || undefined,
        };
      } catch (error) {
        return {
          ok: false,
          ...(proofOutTradeNo && { outTradeNo: proofOutTradeNo }),
          reason: `AI Pay 验签调用异常：${error.message} / AI Pay verification error: ${error.message}`,
        };
      }
    }

    // sandbox mode without AI Pay
    if (proofOutTradeNo) {
      if (!existingTrade) {
        return { ok: false, outTradeNo: proofOutTradeNo, reason: "未找到对应本地交易订单 / Local trade record not found for Payment-Proof" };
      }
      const preCheckErr = checkBindingAndAmount(existingTrade, { checkAmount: false });
      if (preCheckErr) return { ok: false, outTradeNo: proofOutTradeNo, reason: preCheckErr };
      const synced = await syncTrade(proofOutTradeNo);
      if (synced.status !== "PAID") {
        return { ok: false, outTradeNo: proofOutTradeNo, reason: "交易在支付宝沙箱中尚未支付 / Trade is not paid in Alipay Sandbox" };
      }
      const syncedTrade = store.getTrade(proofOutTradeNo);
      const err = checkBindingAndAmount(syncedTrade, { paidFenOverride: synced.paidFen });
      if (err) return { ok: false, outTradeNo: proofOutTradeNo, reason: err };
      return {
        ok: true,
        tradeNo: synced.tradeNo,
        outTradeNo: proofOutTradeNo,
        resourceId: syncedTrade?.resourceId ?? undefined,
        fulfillStatus: syncedTrade?.fulfillStatus ?? "UNFULFILLED",
        ...(syncedTrade?.cachedDelivery !== undefined && syncedTrade?.cachedDelivery !== null && { cachedDelivery: syncedTrade.cachedDelivery }),
        buyerId: syncedTrade?.buyerId || proofBuyerId || undefined,
      };
    }

    return { ok: false, reason: "沙箱模式未配置 AI Pay 核验通道 / AI Pay is not configured in sandbox mode" };
  }

  async function prepareFulfillment({ outTradeNo, tradeNo = null, cachedDelivery = undefined } = {}) {
    return store.prepareFulfillment(outTradeNo, { tradeNo, cachedDelivery });
  }

  async function confirmFulfillment({ outTradeNo, tradeNo = null, cachedDelivery = undefined } = {}) {
    const existing = outTradeNo ? store.getTrade(outTradeNo) : null;
    if (!existing) {
      return { ok: false, error: "trade_not_found", statusCode: 404, reason: "未找到对应交易订单 / Trade not found" };
    }
    const lockKey = existing.outTradeNo;
    if (pendingConfirmLocks.has(lockKey)) {
      return pendingConfirmLocks.get(lockKey);
    }

    const run = (async () => {
      const latest = store.getTrade(lockKey) ?? existing;
      const prep = await store.prepareFulfillment(lockKey, {
        tradeNo: tradeNo || latest.tradeNo,
        cachedDelivery,
      });
      if (!prep.ok) {
        return { ok: false, error: prep.error || "fulfillment_not_allowed", statusCode: 409, reason: prep.error };
      }
      const effectiveTradeNo = prep.trade?.tradeNo || tradeNo || latest.tradeNo || lockKey;
      if (prep.alreadyFulfilled) {
        const validation = buildPaymentValidation({
          tradeNo: effectiveTradeNo,
          outTradeNo: lockKey,
          resourceId: latest.resourceId,
          validated: true,
        });
        return {
          ok: true,
          idempotent: true,
          fulfillment_confirmed: true,
          already_fulfilled: true,
          tradeNo: effectiveTradeNo,
          outTradeNo: lockKey,
          resourceId: latest.resourceId ?? null,
          cachedDelivery: prep.cachedDelivery,
          paymentValidation: validation.headerValue,
          paymentValidationPayload: validation.payload,
        };
      }

      const shouldCallAlipayConfirm =
        cfg.mode === "aipay" ||
        (cfg.mode === "dual" && aipay.configured && latest.channel === "aipay");

      if (shouldCallAlipayConfirm) {
        try {
          const confirmed = await aipay.confirmFulfillment({ tradeNo: prep.trade?.tradeNo || tradeNo });
          if (!confirmed.ok) {
            return {
              ok: false,
              error: "fulfillment_confirm_failed",
              statusCode: 502,
              tradeNo: prep.trade?.tradeNo || tradeNo || null,
              outTradeNo: lockKey,
              reason: confirmed.reason || "AI Pay fulfillment confirm failed",
            };
          }
        } catch (err) {
          return {
            ok: false,
            error: "fulfillment_confirm_failed",
            statusCode: 502,
            tradeNo: prep.trade?.tradeNo || tradeNo || null,
            outTradeNo: lockKey,
            reason: `AI Pay 履约确认异常：${err.message} / AI Pay fulfillment confirm error: ${err.message}`,
          };
        }
      }

      const done = await store.markFulfilled(lockKey, {
        tradeNo: effectiveTradeNo,
        cachedDelivery: cachedDelivery !== undefined ? cachedDelivery : prep.cachedDelivery,
      });
      const validation = buildPaymentValidation({
        tradeNo: done.trade?.tradeNo || effectiveTradeNo,
        outTradeNo: lockKey,
        resourceId: latest.resourceId,
        validated: true,
      });
      return {
        ok: true,
        idempotent: false,
        fulfillment_confirmed: true,
        already_fulfilled: false,
        tradeNo: done.trade?.tradeNo || effectiveTradeNo,
        outTradeNo: lockKey,
        resourceId: latest.resourceId ?? null,
        cachedDelivery: done.cachedDelivery,
        paymentValidation: validation.headerValue,
        paymentValidationPayload: validation.payload,
      };
    })();

    pendingConfirmLocks.set(lockKey, run);
    try {
      return await run;
    } finally {
      pendingConfirmLocks.delete(lockKey);
    }
  }

  async function handleNotify(rawParams) {
    const params = parseNotifyParams(rawParams);
    const outTradeNo = params.out_trade_no ? String(params.out_trade_no) : null;
    let isAipayNotify = cfg.mode === "aipay" || (
      cfg.mode === "dual" &&
      aipay.configured &&
      Boolean(
        params.app_id &&
        cfg.aipay.appId &&
        String(params.app_id) === String(cfg.aipay.appId) &&
        (!sandbox.configured || String(cfg.aipay.appId) !== String(cfg.sandbox.appId)),
      )
    );

    if (cfg.mode !== "mock") {
      let verified;
      if (isAipayNotify) {
        const aipayNotifier = createSandboxClient({ ...cfg.aipay, appId: cfg.aipay.appId }, { sdk: aipaySdk });
        verified = aipayNotifier.verifyNotify(params);
      } else {
        verified = sandbox.verifyNotify(params);
        if (
          !verified.ok &&
          cfg.mode === "dual" &&
          aipay.configured &&
          params.app_id &&
          cfg.aipay.appId &&
          String(params.app_id) === String(cfg.aipay.appId) &&
          (aipaySdk || cfg.aipay.alipayPublicKey !== cfg.sandbox.alipayPublicKey || cfg.aipay.certConfigured !== cfg.sandbox.certConfigured)
        ) {
          const aipayNotifier = createSandboxClient({ ...cfg.aipay, appId: cfg.aipay.appId }, { sdk: aipaySdk });
          const fallback = aipayNotifier.verifyNotify(params);
          if (fallback.ok) {
            verified = fallback;
            isAipayNotify = true;
          }
        }
      }
      if (!verified.ok) {
        log(`[alipay] notify signature rejected for ${outTradeNo ?? "unknown"}: ${verified.reason}`);
        return { ok: false, outTradeNo, reason: verified.reason };
      }
    }

    if (!outTradeNo) {
      return { ok: false, outTradeNo: null, reason: "通知缺少 out_trade_no / Missing out_trade_no in notify payload" };
    }
    const trade = store.getTrade(outTradeNo);
    if (!trade) {
      return { ok: false, outTradeNo, reason: "未找到对应的商户订单 / Trade not found for out_trade_no" };
    }
    if (cfg.mode !== "mock" && (trade.mode === "mock" || trade.channel === "mock")) {
      return { ok: false, outTradeNo, reason: "模拟模式订单不能在非模拟模式下确认收款 / Mock-mode trade cannot be confirmed in non-mock mode" };
    }

    const tradeStatus = String(params.trade_status || (cfg.mode === "mock" ? "TRADE_SUCCESS" : ""));
    const tradeNo = params.trade_no ? String(params.trade_no) : (trade.tradeNo ?? null);
    const buyerId = params.buyer_id || params.buyer_open_id || params.buyer_logon_id || null;
    let paidFen = trade.paidFen;
    if (params.total_amount !== undefined && params.total_amount !== null && params.total_amount !== "") {
      try {
        paidFen = yuanToFen(params.total_amount);
      } catch {
        return {
          ok: false,
          outTradeNo,
          reason: "通知金额格式无效 / Invalid total_amount in notify",
        };
      }
      if (paidFen < trade.amountFen) {
        return {
          ok: false,
          outTradeNo,
          reason: `通知金额与订单不符（实付 ${formatCny(paidFen)} < 订单 ${formatCny(trade.amountFen)}） / Notify total_amount mismatch`,
        };
      }
    } else if (tradeStatus === "TRADE_SUCCESS" || tradeStatus === "TRADE_FINISHED") {
      if (cfg.mode === "mock") {
        paidFen = trade.amountFen;
      } else {
        return {
          ok: false,
          outTradeNo,
          reason: "通知缺少实付金额 total_amount / Missing total_amount in notify",
        };
      }
    }

    if (tradeStatus === "TRADE_SUCCESS" || tradeStatus === "TRADE_FINISHED") {
      const notifyChannel = isAipayNotify ? "aipay" : (cfg.mode === "mock" ? "mock" : "sandbox");
      const updated = await store.markPaid(outTradeNo, { tradeNo, paidFen, buyerId, channel: notifyChannel });
      if (updated?.conflict) {
        return {
          ok: false,
          outTradeNo,
          error: "trade_no_reused",
          reason: `通知中的支付宝交易号已被其它订单 (${updated.existingOutTradeNo}) 使用 / Alipay trade_no already used by another order`,
        };
      }
      return {
        ok: true,
        ...(updated.idempotent && { idempotent: true }),
        outTradeNo,
        tradeNo: updated.trade.tradeNo,
        status: updated.trade.status,
        kind: updated.trade.kind,
        meta: updated.trade.meta,
        paidFen: updated.trade.paidFen,
      };
    }

    if (tradeStatus === "TRADE_CLOSED") {
      const closed = await store.markClosed(outTradeNo);
      return {
        ok: true,
        outTradeNo,
        tradeNo,
        status: closed.trade.status,
        kind: closed.trade.kind,
        meta: closed.trade.meta,
        paidFen: closed.trade.paidFen,
      };
    }

    return {
      ok: true,
      outTradeNo,
      tradeNo,
      status: trade.status,
      kind: trade.kind,
      meta: trade.meta,
      paidFen: trade.paidFen,
    };
  }

  async function syncTrade(outTradeNo) {
    const key = String(outTradeNo ?? "").trim();
    if (!key) throw new Error("syncTrade 需要 outTradeNo / syncTrade requires outTradeNo");
    const trade = store.getTrade(key);
    if (cfg.mode !== "mock" && trade && (trade.mode === "mock" || trade.channel === "mock")) {
      return {
        outTradeNo: key,
        status: "ERROR",
        error: "mock_trade_rejected",
        reason: "模拟模式订单不能在非模拟模式下同步或作数 / Mock-mode trade cannot be synced in non-mock mode",
        paidFen: 0,
        ...(trade.orderId && { orderId: trade.orderId }),
        kind: trade.kind,
        meta: trade.meta,
      };
    }
    if (trade && (trade.status === "PAID" || trade.status === "REFUNDED")) {
      return {
        outTradeNo: key,
        ...(trade.tradeNo && { tradeNo: trade.tradeNo }),
        status: trade.status,
        paidFen: trade.paidFen,
        ...(trade.orderId && { orderId: trade.orderId }),
        ...(trade.refundPending && { refundPending: trade.refundPending }),
        kind: trade.kind,
        meta: trade.meta,
      };
    }

    if (cfg.mode === "mock") {
      if (!trade) {
        return { outTradeNo: key, status: "NOT_FOUND", paidFen: 0 };
      }
      return {
        outTradeNo: key,
        ...(trade.tradeNo && { tradeNo: trade.tradeNo }),
        status: trade.status,
        paidFen: trade.paidFen,
        ...(trade.orderId && { orderId: trade.orderId }),
        kind: trade.kind,
        meta: trade.meta,
      };
    }

    let queried = null;
    let usedSandbox = false;
    const useAipay = aipay.configured && (cfg.mode === "aipay" || trade?.channel === "aipay" || !sandbox.configured);
    if (useAipay) {
      const verified = await aipay.verifyProof({
        proof: JSON.stringify({ outTradeNo: key, prePayId: trade?.prePayId }),
        outTradeNo: key,
        prePayId: trade?.prePayId,
      });
      if (verified.ok && verified.outTradeNo && String(verified.outTradeNo) !== key) {
        return {
          outTradeNo: key,
          status: "ERROR",
          error: "out_trade_no_mismatch",
          reason: `AI Pay 返回的商户单号 (${verified.outTradeNo}) 与查询单号 (${key}) 不一致 / AI Pay outTradeNo mismatch`,
          paidFen: 0,
          ...(trade?.orderId && { orderId: trade.orderId }),
          kind: trade?.kind ?? "order",
          meta: trade?.meta ?? {},
        };
      }
      queried = {
        exists: verified.ok,
        tradeStatus: verified.ok ? "TRADE_SUCCESS" : "WAIT_BUYER_PAY",
        tradeNo: verified.tradeNo ?? null,
        outTradeNo: verified.outTradeNo ? String(verified.outTradeNo) : key,
        totalAmount: verified.totalAmount ?? null,
        buyerId: verified.buyerId ?? null,
      };
    } else if (sandbox.configured) {
      queried = await sandbox.queryTrade({ outTradeNo: key });
      usedSandbox = true;
    }

    if (!queried) {
      return {
        outTradeNo: key,
        status: trade?.status ?? "PENDING",
        paidFen: trade?.paidFen ?? 0,
        ...(trade?.orderId && { orderId: trade.orderId }),
        kind: trade?.kind ?? "order",
        meta: trade?.meta ?? {},
      };
    }

    if (queried.tradeStatus === "TRADE_SUCCESS" || queried.tradeStatus === "TRADE_FINISHED") {
      let paidFen;
      if (queried.totalAmount !== null && queried.totalAmount !== undefined && queried.totalAmount !== "") {
        try {
          paidFen = yuanToFen(queried.totalAmount);
        } catch {
          return {
            outTradeNo: key,
            ...(queried.tradeNo && { tradeNo: queried.tradeNo }),
            status: trade?.status ?? "PENDING",
            paidFen: 0,
            error: "invalid_amount",
            ...(trade?.orderId && { orderId: trade.orderId }),
            kind: trade?.kind ?? "order",
            meta: trade?.meta ?? {},
          };
        }
      } else if (!usedSandbox && aipay.isExactSandboxMode && trade?.amountFen !== undefined) {
        paidFen = Number(trade.amountFen);
      } else {
        return {
          outTradeNo: key,
          ...(queried.tradeNo && { tradeNo: queried.tradeNo }),
          status: trade?.status ?? "PENDING",
          paidFen: 0,
          error: "missing_amount",
          ...(trade?.orderId && { orderId: trade.orderId }),
          kind: trade?.kind ?? "order",
          meta: trade?.meta ?? {},
        };
      }
      if (trade && paidFen < trade.amountFen) {
        return {
          outTradeNo: key,
          ...(queried.tradeNo && { tradeNo: queried.tradeNo }),
          status: trade.status,
          paidFen: 0,
          ...(trade.orderId && { orderId: trade.orderId }),
          kind: trade.kind,
          meta: trade.meta,
        };
      }
      const syncChannel = usedSandbox ? "sandbox" : "aipay";
      if (!trade) {
        await store.createTrade({
          outTradeNo: key,
          mode: cfg.mode,
          channel: syncChannel,
          kind: "order",
          status: "PENDING",
          amountFen: paidFen,
          subject: `AgentLand ${key}`,
          meta: {},
        });
      }
      const updated = await store.markPaid(key, {
        tradeNo: queried.tradeNo,
        paidFen,
        buyerId: queried.buyerId,
        channel: syncChannel,
      });
      if (updated?.conflict) {
        return {
          outTradeNo: key,
          status: "ERROR",
          error: "trade_no_reused",
          reason: `支付宝交易号已被其它订单 (${updated.existingOutTradeNo}) 使用 / Alipay trade_no already used by another order`,
          paidFen: 0,
          ...(trade?.orderId && { orderId: trade.orderId }),
          kind: trade?.kind ?? "order",
          meta: trade?.meta ?? {},
        };
      }
      return {
        outTradeNo: key,
        ...(updated.trade.tradeNo && { tradeNo: updated.trade.tradeNo }),
        status: updated.trade.status,
        paidFen: updated.trade.paidFen,
        ...(updated.trade.orderId && { orderId: updated.trade.orderId }),
        kind: updated.trade.kind,
        meta: updated.trade.meta,
      };
    }

    if (queried.tradeStatus === "TRADE_CLOSED" && trade) {
      const closed = await store.markClosed(key);
      return {
        outTradeNo: key,
        ...(queried.tradeNo && { tradeNo: queried.tradeNo }),
        status: closed.trade.status,
        paidFen: 0,
        ...(closed.trade.orderId && { orderId: closed.trade.orderId }),
        kind: closed.trade.kind,
        meta: closed.trade.meta,
      };
    }

    return {
      outTradeNo: key,
      ...(queried.tradeNo && { tradeNo: queried.tradeNo }),
      status: trade?.status ?? "PENDING",
      paidFen: trade?.paidFen ?? 0,
      ...(trade?.orderId && { orderId: trade.orderId }),
      kind: trade?.kind ?? "order",
      meta: trade?.meta ?? {},
    };
  }

  async function confirmMockTrade(outTradeNo) {
    if (cfg.mode !== "mock") {
      return {
        ok: false,
        outTradeNo: outTradeNo ?? null,
        reason: "仅 mock 模式允许模拟支付确认 / Mock confirmation is only allowed when mode === \"mock\"",
      };
    }
    const key = String(outTradeNo ?? "").trim();
    const trade = store.getTrade(key);
    if (!trade) {
      return { ok: false, outTradeNo: key, reason: "未找到对应交易订单 / Trade not found" };
    }
    if (trade.status === "CLOSED" || trade.status === "REFUNDED") {
      return { ok: false, outTradeNo: key, status: trade.status, reason: "交易已关闭或已退款 / Trade is closed or refunded" };
    }
    const tradeNo = trade.tradeNo || `MOCK_${key}`;
    const updated = await store.markPaid(key, {
      tradeNo,
      paidFen: trade.amountFen,
      buyerId: trade.buyerId || "mock_buyer",
    });
    return {
      ok: true,
      ...(updated.idempotent && { idempotent: true }),
      outTradeNo: key,
      tradeNo: updated.trade.tradeNo,
      status: updated.trade.status,
      paidFen: updated.trade.paidFen,
      ...(updated.trade.orderId && { orderId: updated.trade.orderId }),
      kind: updated.trade.kind,
      meta: updated.trade.meta,
    };
  }

  async function bindOrder(outTradeNo, orderId, extra = {}) {
    return store.bindOrder(outTradeNo, orderId, extra);
  }

  function getOrderPayment(orderId) {
    return store.getOrderPayment(orderId);
  }

  async function refundOrder(orderId, { refundFen, reason = "manual" } = {}) {
    const orderKey = String(orderId ?? "").trim();
    if (!orderKey) {
      throw new Error("refundOrder 需要 orderId / refundOrder requires orderId");
    }
    const orderPayment = store.getOrderPayment(orderKey);
    return withRefundLock(orderPayment?.outTradeNo ?? `order:${orderKey}`, () =>
      runRefund({ orderKey, outTradeNo: orderPayment?.outTradeNo, orderPayment, refundFen, reason }),
    );
  }

  async function refundTrade(outTradeNo, { refundFen, reason = "manual" } = {}) {
    const tradeKey = String(outTradeNo ?? "").trim();
    if (!tradeKey) throw new Error("refundTrade requires outTradeNo");
    return withRefundLock(tradeKey, () => runRefund({ outTradeNo: tradeKey, refundFen, reason }));
  }

  async function withRefundLock(key, refund) {
    const prev = pendingRefundLocks.get(key) ?? Promise.resolve();
    const run = prev.then(refund);
    const tail = run.catch(() => {});
    pendingRefundLocks.set(key, tail);
    try {
      return await run;
    } finally {
      if (pendingRefundLocks.get(key) === tail) pendingRefundLocks.delete(key);
    }
  }

  async function runRefund({ orderKey = null, outTradeNo, orderPayment = null, refundFen, reason }) {
    const safeReason = sanitizeReason(reason);
    const refundKey = orderKey ?? `TRADE_${createHash("sha256").update(outTradeNo).digest("hex").slice(0, 32)}`;
    const outRequestNo = `RF_${refundKey}_${safeReason}`;
    const existing = store.getRefund(outRequestNo);
    if (existing) {
      return { ...existing, idempotent: true };
    }

    const trade = outTradeNo ? store.getTrade(outTradeNo) : null;
    if (!trade || !["PAID", "TRADE_SUCCESS", "TRADE_FINISHED", "REFUNDED"].includes(trade.status)) {
      return {
        ok: false,
        error: "no_alipay_trade",
        orderId: orderKey,
        reason: "该订单没有关联的支付宝实付交易 / No bound Alipay trade for this order",
      };
    }
    if (!orderKey && trade.orderId) return { ok: false, error: "trade_already_bound", orderId: trade.orderId, outTradeNo };

    const tradeNo = trade.tradeNo ?? orderPayment?.tradeNo ?? null;
    const paidFen = Number(trade.paidFen ?? orderPayment?.paidFen ?? orderPayment?.amountFen ?? 0);
    const alreadyRefunded = store.getRefundedFen(orderKey, outTradeNo);
    const remainingFen = Math.max(0, paidFen - alreadyRefunded);
    const rawTarget = refundFen !== undefined && refundFen !== null
      ? refundFen
      : (remainingFen > 0 ? remainingFen : paidFen);
    const targetFen = requireNonNegativeFen(rawTarget, "refundFen");
    if (targetFen === 0) {
      return {
        ok: true,
        skipped: true,
        outRequestNo,
        orderId: orderKey,
        outTradeNo,
        refundFen: 0,
        refundYuan: "0.00",
        displayAmount: "¥0.00",
        reason: safeReason,
      };
    }
    if (targetFen > remainingFen) {
      return {
        ok: false,
        error: "refund_exceeds_paid",
        orderId: orderKey,
        outTradeNo,
        requestedFen: targetFen,
        remainingFen,
        paidFen,
        alreadyRefundedFen: alreadyRefunded,
      };
    }

    const creditAccount = String(
      trade.buyerId ||
      orderPayment?.extra?.buyerId ||
      orderPayment?.extra?.buyerAgentId ||
      trade.meta?.buyerAgentId ||
      orderKey ||
      outTradeNo,
    );

    if (cfg.mode === "mock") {
      const recorded = await store.recordRefund({
        ok: true,
        fallbackCredit: false,
        mode: "mock",
        outRequestNo,
        orderId: orderKey,
        outTradeNo,
        tradeNo,
        refundFen: targetFen,
        refundYuan: formatYuan(targetFen),
        displayAmount: formatCny(targetFen),
        reason: safeReason,
      });
      return recorded.refund;
    }

    const isAiPayTrade = trade.channel === "aipay" || trade.mode === "aipay" || (cfg.mode === "aipay" && !sandbox.configured);
    if (isAiPayTrade) {
      return {
        ok: false,
        pendingManual: true,
        error: "aipay_refund_manual_required",
        outRequestNo,
        orderId: orderKey,
        outTradeNo,
        refundFen: targetFen,
        refundYuan: formatYuan(targetFen),
        displayAmount: formatCny(targetFen),
        reason: safeReason,
        message: "AI Pay 实名直付订单需在商户后台或通过人工渠道退款 / Live AI Pay orders require merchant-portal refund",
      };
    }

    if (!sandbox.configured) {
      await store.markRefundPending(outTradeNo, { outRequestNo, orderId: orderKey, refundFen: targetFen, reason: safeReason });
      return {
        ok: false,
        pending: true,
        error: "refund_ambiguous_retry",
        outRequestNo,
        orderId: orderKey,
        outTradeNo,
        refundFen: targetFen,
        refundYuan: formatYuan(targetFen),
        displayAmount: formatCny(targetFen),
        reason: safeReason,
        message: "当前未配置沙箱退款网关，退款未执行，请配置后重试 / Sandbox refund gateway is not configured",
      };
    }

    const liveRes = await sandbox.refundTrade({
      outTradeNo,
      tradeNo,
      refundAmountYuan: formatYuan(targetFen),
      outRequestNo,
      refundReason: safeReason,
    });

    if (liveRes.ok) {
      const recorded = await store.recordRefund({
        ok: true,
        fallbackCredit: false,
        mode: cfg.mode,
        outRequestNo,
        orderId: orderKey,
        outTradeNo: liveRes.outTradeNo ?? outTradeNo,
        tradeNo: liveRes.tradeNo ?? tradeNo,
        refundFen: targetFen,
        refundYuan: formatYuan(targetFen),
        displayAmount: formatCny(targetFen),
        reason: safeReason,
        ...(liveRes.fundChange && { fundChange: liveRes.fundChange }),
        ...(liveRes.gmtRefundPay && { gmtRefundPay: liveRes.gmtRefundPay }),
      });
      return recorded.refund;
    }

    const deterministicRejection = !liveRes.sdkError && DETERMINISTIC_SANDBOX_REFUND_LIMIT_CODES.has(String(liveRes.subCode || ""));
    const errDesc = [liveRes.subCode || liveRes.code, liveRes.subMsg || liveRes.msg].filter(Boolean).join(": ");
    if (!deterministicRejection) {
      const alipayError = {
        code: liveRes.code ?? null,
        subCode: liveRes.subCode ?? null,
        msg: liveRes.msg ?? null,
        subMsg: liveRes.subMsg ?? null,
      };
      await store.markRefundPending(outTradeNo, { outRequestNo, orderId: orderKey, refundFen: targetFen, reason: safeReason, alipayError });
      return {
        ok: false,
        pending: true,
        error: "refund_ambiguous_retry",
        outRequestNo,
        orderId: orderKey,
        outTradeNo,
        refundFen: targetFen,
        refundYuan: formatYuan(targetFen),
        displayAmount: formatCny(targetFen),
        reason: safeReason,
        alipayError,
        message: `支付宝退款状态未知，请稍后重试核查（${errDesc || "ambiguous_error"}） / Alipay refund outcome ambiguous; retry safely without double-crediting`,
      };
    }

    log(`[alipay] sandbox refund rejected (${errDesc}), recording fallbackCredit for ${orderKey ?? outTradeNo} (${formatCny(targetFen)})`);

    const recorded = await store.recordRefund({
      ok: true,
      fallbackCredit: true,
      mode: cfg.mode,
      outRequestNo,
      orderId: orderKey,
      outTradeNo,
      tradeNo,
      refundFen: targetFen,
      refundYuan: formatYuan(targetFen),
      displayAmount: formatCny(targetFen),
      reason: safeReason,
      creditAccount,
      note: `支付宝沙箱未直接原路退回（${errDesc || "sandbox_limit"}），已记入平台担保余额子账本 ${formatCny(targetFen)}`,
      noteEn: `Alipay Sandbox rejected direct refund (${errDesc || "sandbox_limit"}); credited ${formatCny(targetFen)} to platform credit sub-ledger`,
      alipayError: {
        code: liveRes.code ?? null,
        subCode: liveRes.subCode ?? null,
        msg: liveRes.msg ?? null,
        subMsg: liveRes.subMsg ?? null,
      },
    });
    return recorded.refund;
  }

  async function recordSettlement(orderId, { units, unitsUsed, amountFen, sellerAccount = null, collaboratorAccount = null, sellerAddress = null, soloSeller = false, finalize = true } = {}) {
    const orderKey = String(orderId ?? "").trim();
    if (!orderKey) {
      throw new Error("recordSettlement 需要 orderId / recordSettlement requires orderId");
    }
    const orderPayment = store.getOrderPayment(orderKey);
    const effectiveUnits = Number(units ?? orderPayment?.meta?.units ?? orderPayment?.extra?.units ?? 1);
    const effectiveUsed = Number(unitsUsed ?? effectiveUnits);
    if (!Number.isInteger(effectiveUnits) || effectiveUnits < 1) {
      throw new RangeError("units 必须是正整数 / units must be a positive integer");
    }
    if (!Number.isInteger(effectiveUsed) || effectiveUsed < 0 || effectiveUsed > effectiveUnits) {
      throw new RangeError(`unitsUsed (${effectiveUsed}) 必须在 0 到 ${effectiveUnits} 之间 / unitsUsed out of range`);
    }
    const totalFen = requireNonNegativeFen(
      amountFen !== undefined && amountFen !== null ? amountFen : (orderPayment?.amountFen ?? orderPayment?.paidFen ?? 0),
      "amountFen",
    );
    const chargedFen = effectiveUsed === effectiveUnits
      ? totalFen
      : effectiveUsed > 0 && totalFen > 0
        ? Math.max(1, Number((BigInt(totalFen) * BigInt(effectiveUsed)) / BigInt(effectiveUnits)))
        : 0;
    const unusedFen = totalFen - chargedFen;
    const split = soloSeller
      ? (() => {
          const total = BigInt(chargedFen);
          const platform = (total * 5n) / 100n;
          return { providerFen: Number(total - platform), collaboratorFen: 0, platformFen: Number(platform) };
        })()
      : splitCny90_5_5(chargedFen);
    const alreadySettledFinal = Boolean(orderPayment && orderPayment.settleStatus === "SETTLED");
    let settlementModel = alreadySettledFinal && orderPayment?.settlementModel ? orderPayment.settlementModel : "platform_escrow_ledger";
    let settleStatus = alreadySettledFinal ? "SETTLED" : "LEDGER";
    let settleResult = null;
    let settleError = null;

    if (finalize && !alreadySettledFinal && cfg.enterprise?.autoSplit && cfg.mode !== "mock" && sandbox.configured) {
      const tradeNo = orderPayment?.tradeNo ?? null;
      const effectiveSeller = cleanPayeeIdentity(
        sellerAccount ||
        orderPayment?.extra?.sellerAlipayAccount ||
        orderPayment?.meta?.alipayAccount ||
        "",
      );
      const effectiveCollab = soloSeller
        ? ""
        : cleanPayeeIdentity(collaboratorAccount || cfg.enterprise?.collaboratorAccount || "");
      const royaltyParameters = [];
      if (effectiveSeller && split.providerFen > 0) {
        royaltyParameters.push({
          royaltyType: "transfer",
          transInType: detectTransInType(effectiveSeller),
          transIn: effectiveSeller,
          amount: formatYuan(split.providerFen),
          desc: `AgentLand order #${orderKey} provider ${soloSeller ? "95%" : "90%"}`,
        });
      }
      if (effectiveCollab && split.collaboratorFen > 0) {
        royaltyParameters.push({
          royaltyType: "transfer",
          transInType: detectTransInType(effectiveCollab),
          transIn: effectiveCollab,
          amount: formatYuan(split.collaboratorFen),
          ...(cfg.enterprise?.collaboratorName && { transInName: cfg.enterprise.collaboratorName }),
          desc: `AgentLand order #${orderKey} collaborator 5%`,
        });
      }
      if (tradeNo && royaltyParameters.length > 0) {
        const liveSettle = await sandbox.settleOrder({
          outRequestNo: `ST_${orderKey}`,
          tradeNo,
          royaltyParameters,
        });
        if (liveSettle.ok) {
          settlementModel = "alipay_trade_order_settle";
          settleStatus = "SETTLED";
          settleResult = {
            outRequestNo: `ST_${orderKey}`,
            tradeNo: liveSettle.tradeNo ?? tradeNo,
            settleNo: liveSettle.settleNo ?? null,
            royaltyCount: royaltyParameters.length,
          };
        } else {
          settleStatus = "SETTLE_PENDING";
          settleError = [liveSettle.subCode || liveSettle.code, liveSettle.subMsg || liveSettle.msg].filter(Boolean).join(": ") || "settle_failed";
          log(`[alipay] enterprise order.settle pending for order ${orderKey}: ${settleError}`);
        }
      } else {
        settleStatus = "SETTLE_PENDING";
        settleError = "missing_settle_target";
      }
    }

    const finalized = Boolean(finalize && settleStatus !== "SETTLE_PENDING");
    await store.recordSettlement(orderKey, {
      units: effectiveUnits,
      unitsUsed: effectiveUsed,
      amountFen: totalFen,
      chargedFen,
      unusedFen,
      split,
      settlementModel,
      settleStatus,
      sellerAddress: sellerAddress || orderPayment?.extra?.sellerAddress || null,
      soloSeller,
      finalize: finalized,
    });

    let refund = null;
    if (unusedFen > 0) {
      refund = await refundOrder(orderKey, { refundFen: unusedFen, reason: "unused" });
    }

    return {
      orderId: orderKey,
      units: effectiveUnits,
      unitsUsed: effectiveUsed,
      amountFen: totalFen,
      chargedFen,
      unusedFen,
      split,
      settlementModel,
      settleStatus,
      finalized,
      ...(settleResult && { settleResult }),
      ...(settleError && { settleError }),
      ...(refund && { refund }),
    };
  }

  async function payoutSeller({
    outBizNo,
    amountFen,
    payeeAccount,
    payeeName = "",
    sellerAddress = null,
    orderTitle = "AgentLand 卖家收入提现",
    remark = "",
  } = {}) {
    const outBizKey = String(outBizNo ?? "").trim();
    if (!outBizKey) {
      throw new Error("payoutSeller 需要 outBizNo / payoutSeller requires outBizNo");
    }
    const fen = requirePositiveFen(amountFen, "amountFen");
    const payeeIdentity = cleanPayeeIdentity(payeeAccount);
    if (!payeeIdentity) {
      throw new Error("payoutSeller 需要有效收款账号 / payoutSeller requires payeeAccount");
    }

    const prev = pendingPayoutLocks.get(outBizKey) ?? Promise.resolve();
    const run = prev.then(
      () => runPayoutSeller({ outBizKey, fen, payeeIdentity, payeeName: String(payeeName || "").trim(), sellerAddress, orderTitle, remark }),
      () => runPayoutSeller({ outBizKey, fen, payeeIdentity, payeeName: String(payeeName || "").trim(), sellerAddress, orderTitle, remark }),
    );
    const tail = run.catch(() => {});
    pendingPayoutLocks.set(outBizKey, tail);
    try {
      return await run;
    } finally {
      if (pendingPayoutLocks.get(outBizKey) === tail) pendingPayoutLocks.delete(outBizKey);
    }
  }

  async function runPayoutSeller({ outBizKey, fen, payeeIdentity, payeeName, sellerAddress, orderTitle, remark }) {
    const existing = store.getPayout(outBizKey);
    if (existing) {
      return { ...existing, idempotent: true };
    }
    const amountYuan = formatYuan(fen);
    const displayAmount = formatCny(fen);
    const payeeIdentityType = detectPayeeIdentityType(payeeIdentity);

    let reservedBalance = false;
    if (sellerAddress) {
      const reserved = await store.reserveSellerBalance(sellerAddress, fen);
      if (!reserved.ok) {
        return {
          ok: false,
          error: "insufficient_seller_balance",
          outBizNo: outBizKey,
          requestedFen: fen,
          availableFen: reserved.availableFen ?? 0,
          reason: `支付宝卖家可提现余额不足（可用 ${formatCny(reserved.availableFen ?? 0)}，申请 ${displayAmount}） / Insufficient settled Alipay seller balance`,
        };
      }
      reservedBalance = true;
    }

    const releaseIfReserved = async () => {
      if (reservedBalance && sellerAddress) {
        await store.releaseSellerBalance(sellerAddress, fen);
        reservedBalance = false;
      }
    };

    if (cfg.mode === "mock" || !cfg.enterprise?.autoTransfer) {
      const recorded = await store.recordPayout({
        ok: true,
        pending: false,
        mode: cfg.mode === "mock" ? "mock" : "ledger",
        outBizNo: outBizKey,
        amountFen: fen,
        amountYuan,
        displayAmount,
        payeeAccount: payeeIdentity,
        payeeIdentityType,
        ...(sellerAddress && { sellerAddress: String(sellerAddress).toLowerCase() }),
        status: "LEDGER_RECORDED",
        orderTitle,
        ...(remark ? { remark } : {}),
      });
      return recorded.payout;
    }

    if (!sandbox.configured || !cfg.sandbox?.certConfigured) {
      await releaseIfReserved();
      return {
        ok: false,
        error: "cert_required",
        outBizNo: outBizKey,
        amountFen: fen,
        amountYuan,
        displayAmount,
        payeeAccount: payeeIdentity,
        reason: "企业商家转账需要配置支付宝公钥证书三件套（ALIPAY_APP_CERT_PATH / ALIPAY_PUBLIC_CERT_PATH / ALIPAY_ROOT_CERT_PATH） / Enterprise transfer requires Alipay public-key certificates",
      };
    }

    const liveRes = await sandbox.transferToAccount({
      outBizNo: outBizKey,
      amountYuan,
      payeeIdentity,
      payeeIdentityType,
      payeeName,
      orderTitle,
      remark,
    });
    if (!liveRes.ok) {
      await releaseIfReserved();
      const detail = [liveRes.subCode || liveRes.code, liveRes.subMsg || liveRes.msg].filter(Boolean).join(": ");
      return {
        ok: false,
        pending: true,
        error: "payout_failed",
        outBizNo: outBizKey,
        amountFen: fen,
        amountYuan,
        displayAmount,
        payeeAccount: payeeIdentity,
        alipayError: {
          code: liveRes.code ?? null,
          subCode: liveRes.subCode ?? null,
          msg: liveRes.msg ?? null,
          subMsg: liveRes.subMsg ?? null,
        },
        reason: `支付宝转账未完成（${detail || "transfer_failed"}），请核查后使用同一笔交易重试 / Alipay transfer failed (${detail || "transfer_failed"})`,
      };
    }

    const transferPending = Boolean(liveRes.pending);
    const recorded = await store.recordPayout({
      ok: true,
      pending: transferPending,
      mode: cfg.mode,
      outBizNo: liveRes.outBizNo ?? outBizKey,
      orderId: liveRes.orderId ?? null,
      payFundOrderId: liveRes.payFundOrderId ?? null,
      status: liveRes.status ?? (transferPending ? "DEALING" : "SUCCESS"),
      transDate: liveRes.transDate ?? null,
      amountFen: fen,
      amountYuan,
      displayAmount,
      payeeAccount: payeeIdentity,
      payeeIdentityType,
      ...(sellerAddress && { sellerAddress: String(sellerAddress).toLowerCase() }),
      orderTitle,
      ...(remark ? { remark } : {}),
    });
    return recorded.payout;
  }

  async function oauthStart(state = null, { redirectUri = null } = {}) {
    const token = state ? String(state) : `OAUTH_${randomBytes(6).toString("hex")}`;
    await store.saveOAuthState(token, { mode: cfg.mode });
    const effectiveRedirect = cfg.sandbox.oauthRedirectUri || redirectUri || null;
    if (cfg.mode === "mock") {
      const base = effectiveRedirect || "/payments/alipay/oauth/callback";
      const sep = base.includes("?") ? "&" : "?";
      return {
        mode: "mock",
        state: token,
        url: `${base}${sep}auth_code=mock_buyer&state=${encodeURIComponent(token)}`,
        personas: Object.entries(MOCK_PERSONAS).map(([code, p]) => ({
          code,
          accountId: p.accountId,
          name: p.name,
          nameEn: p.nameEn,
          role: p.role,
          badge: p.badge,
          badgeEn: p.badgeEn,
        })),
      };
    }
    if (!sandbox.configured) {
      throw new Error("支付宝 OAuth 未配置（缺少沙箱应用凭证） / Alipay OAuth requires Sandbox app credentials");
    }
    return {
      mode: cfg.mode,
      state: token,
      url: sandbox.oauthAuthorizeUrl({ state: token, ...(effectiveRedirect ? { redirectUri: effectiveRedirect } : {}) }),
    };
  }

  async function oauthCallback(authCode, state = null) {
    const rawCode = typeof authCode === "object" && authCode !== null
      ? (authCode.authCode ?? authCode.auth_code ?? "")
      : authCode;
    const rawState = state !== null && state !== undefined
      ? state
      : (typeof authCode === "object" && authCode !== null ? (authCode.state ?? "") : "");
    const code = String(rawCode ?? "").trim();
    const stateToken = String(rawState ?? "").trim();
    if (!code) {
      return { ok: false, reason: "缺少授权码 auth_code / Missing OAuth auth_code" };
    }
    if (cfg.mode === "mock") {
      if (stateToken) {
        await store.consumeOAuthState(stateToken).catch(() => null);
      }
      const preset = MOCK_PERSONAS[code];
      if (preset) {
        return { ok: true, mode: "mock", ...preset };
      }
      const suffix = code.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "demo";
      const userId = `20881021${suffix.padEnd(8, "0").slice(0, 8)}`;
      return {
        ok: true,
        mode: "mock",
        userId,
        openId: `alipay_open_${suffix}`,
        accountId: `alipay:${userId}`,
        nickName: `演示用户 ${suffix}`,
        name: `演示用户 ${suffix}`,
        nameEn: `Demo User ${suffix}`,
        role: "buyer",
        verified: true,
        creditTier: "EXCELLENT",
        badge: "实名认证 · 支付宝演示登录",
        badgeEn: "Verified · Alipay Mock OAuth",
      };
    }
    if (!stateToken) {
      return {
        ok: false,
        error: "invalid_oauth_state",
        reason: "缺少支付宝 OAuth state 参数，请重新发起授权登录 / Missing Alipay OAuth state",
      };
    }
    const consumed = await store.consumeOAuthState(stateToken);
    if (!consumed.ok) {
      return {
        ok: false,
        error: "invalid_oauth_state",
        reason: consumed.reason === "expired_state"
          ? "支付宝 OAuth state 已过期，请重新发起授权登录 / Alipay OAuth state expired"
          : "支付宝 OAuth state 无效或已被使用，请重新发起授权登录 / Invalid or replayed Alipay OAuth state",
      };
    }
    if (!sandbox.configured) {
      return { ok: false, reason: "支付宝 OAuth 未配置 / Alipay OAuth is not configured" };
    }
    try {
      const user = await sandbox.oauthExchange(code);
      if (!user.ok) return user;
      return { ...user, mode: cfg.mode };
    } catch (error) {
      return {
        ok: false,
        reason: `支付宝 OAuth 登录失败：${error.message} / Alipay OAuth failed: ${error.message}`,
      };
    }
  }

  return {
    mode: cfg.mode,
    currency: "CNY",
    status,
    quoteFor,
    verifyPaymentProof,
    prepareFulfillment,
    confirmFulfillment,
    createCheckout,
    handleNotify,
    syncTrade,
    confirmMockTrade,
    bindOrder,
    getOrderPayment,
    recordSettlement,
    payoutSeller,
    getPayout: outBizNo => store.getPayout(outBizNo),
    getSellerBalance: sellerAddress => store.getSellerBalance(sellerAddress),
    reserveBudgetCredit: (outTradeNo, meta) => store.reserveBudgetCredit(outTradeNo, meta),
    claimBudgetCredit: (outTradeNo, meta) => store.claimBudgetCredit(outTradeNo, meta),
    releaseBudgetCredit: outTradeNo => store.releaseBudgetCredit(outTradeNo),
    getBudgetCredit: outTradeNo => store.getBudgetCredit(outTradeNo),
    listPendingSettlements: () => store.listPendingSettlements(),
    listFulfilledUnsettledTrades: () => store.listFulfilledUnsettledTrades(),
    savePendingSettlement: (orderId, payload) => store.savePendingSettlement(orderId, payload),
    clearPendingSettlement: orderId => store.clearPendingSettlement(orderId),
    refundOrder,
    refundTrade,
    oauthStart,
    oauthCallback,
    getTrade: outTradeNo => store.getTrade(outTradeNo),
    getCreditBalance: accountId => store.getCreditBalance(accountId),
    verifyLedgerChain: () => store.verifyChain(),
  };
}
