// Alipay AI Pay / Machine Pay (HTTP 402 + Payment-Needed / Payment-Proof / Payment-Validation) client built on alipay-sdk@4.14.0.
import { createPrivateKey, createSign } from "node:crypto";
import { AlipaySdk } from "alipay-sdk";
import { isExactSandboxConfig, toSdkConfig } from "./config.mjs";

const SELLER_SIGN_KEYS = [
  "amount",
  "currency",
  "goods_name",
  "out_trade_no",
  "pay_before",
  "resource_id",
  "seller_id",
  "service_id",
];

function formatBeijingTime(epochMs) {
  const shifted = new Date(Number(epochMs) + 8 * 3600 * 1000);
  const pad = n => String(n).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
}

export function formatISO8601Beijing(epochMs) {
  const shifted = new Date(Number(epochMs) + 8 * 3600 * 1000);
  const pad = n => String(n).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}+08:00`;
}

export function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(typeof input === "string" ? input : JSON.stringify(input), "utf8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function base64UrlDecode(str) {
  const clean = String(str ?? "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = (4 - (clean.length % 4)) % 4;
  return Buffer.from(clean + "=".repeat(pad), "base64").toString("utf8");
}

export function normalizeAmount(val) {
  if (val === null || val === undefined || val === "") return null;
  const text = String(val).trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  if (frac.length > 2 && !/^0+$/.test(frac.slice(2))) return null;
  return `${BigInt(whole)}.${frac.slice(0, 2).padEnd(2, "0")}`;
}

export function amountsEqual(a, b) {
  const na = normalizeAmount(a);
  const nb = normalizeAmount(b);
  return na !== null && nb !== null && na === nb;
}

function loadSigningKey(privateKey) {
  const raw = String(privateKey ?? "").trim();
  if (!raw) throw new Error("Missing RSA private key for seller_signature");
  if (raw.includes("BEGIN ")) return createPrivateKey(raw);
  const der = Buffer.from(raw.replace(/\s+/g, ""), "base64");
  try {
    return createPrivateKey({ key: der, format: "der", type: "pkcs1" });
  } catch {
    return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  }
}

/**
 * Compute official A2M RSA-SHA256 `seller_signature` locally (no Alipay API call).
 * Signs alphabetically sorted non-empty fields joined by `&`.
 * @param {Record<string, string|number|undefined|null>} fields
 * @param {string} privateKey
 * @returns {string}
 */
export function generateSellerSignature(fields, privateKey) {
  const keyObj = loadSigningKey(privateKey);
  const signContent = SELLER_SIGN_KEYS
    .slice()
    .sort()
    .filter(k => fields?.[k] !== undefined && fields[k] !== null && String(fields[k]) !== "")
    .map(k => `${k}=${fields[k]}`)
    .join("&");
  return createSign("RSA-SHA256").update(signContent, "utf8").sign(keyObj, "base64");
}

/**
 * Build Base64URL-encoded `Payment-Needed` header per github.com/alipay/ai machine-pay contract.
 */
export function buildPaymentNeeded({
  outTradeNo,
  amountYuan,
  resourceId,
  payBefore,
  goodsName,
  sellerId = "",
  sellerName = "AgentLand Exchange",
  sellerAppId = "",
  serviceId = "",
  privateKey = "",
}) {
  const amount = normalizeAmount(amountYuan) ?? "0.00";
  const currency = "CNY";
  const effectiveGoodsName = String(goodsName || resourceId || outTradeNo);
  const effectiveSellerId = String(sellerId || sellerAppId || "");
  const payBeforeIso = String(payBefore || formatISO8601Beijing(Date.now() + 1800 * 1000));
  const sellerSignature = privateKey
    ? generateSellerSignature(
        {
          amount,
          currency,
          goods_name: effectiveGoodsName,
          out_trade_no: outTradeNo,
          pay_before: payBeforeIso,
          resource_id: resourceId,
          seller_id: effectiveSellerId,
          service_id: serviceId,
        },
        privateKey,
      )
    : "";
  const protocol = {
    out_trade_no: outTradeNo,
    amount,
    currency,
    resource_id: resourceId,
    pay_before: payBeforeIso,
    seller_signature: sellerSignature,
    seller_sign_type: "RSA2",
    seller_unique_id: effectiveSellerId,
  };
  const method = {
    seller_name: sellerName || "AgentLand Exchange",
    seller_id: effectiveSellerId,
    seller_app_id: sellerAppId || "",
    goods_name: effectiveGoodsName,
    seller_unique_id_key: "seller_id",
    service_id: serviceId || "",
  };
  const payload = { protocol, method };
  return {
    payload,
    protocol,
    method,
    headerValue: base64UrlEncode(payload),
  };
}

/**
 * Build Base64URL-encoded `Payment-Validation` header returned on fulfilled 200 responses.
 */
export function buildPaymentValidation({ tradeNo, outTradeNo, resourceId, validated = true }) {
  const payload = {
    trade_no: tradeNo,
    out_trade_no: outTradeNo,
    validated: Boolean(validated),
    ...(resourceId ? { resource_id: resourceId } : {}),
  };
  return {
    payload,
    headerValue: base64UrlEncode(payload),
  };
}

/**
 * Decode a `Payment-Proof` header (object, raw JSON, Base64/Base64URL JSON, or opaque token).
 * @param {unknown} proof
 * @returns {object|null}
 */
export function parsePaymentProof(proof) {
  if (proof === null || proof === undefined) return null;
  let parsed = null;
  let rawProof = null;
  if (typeof proof === "object" && !Array.isArray(proof)) {
    parsed = { ...proof };
    rawProof = typeof parsed.rawProof === "string" ? parsed.rawProof : null;
  } else if (typeof proof === "string") {
    const trimmed = proof.trim();
    if (!trimmed) return null;
    rawProof = trimmed;
    if (trimmed.startsWith("{")) {
      try {
        const obj = JSON.parse(trimmed);
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
        parsed = obj;
      } catch {
        return null;
      }
    } else {
      try {
        const decoded = base64UrlDecode(trimmed).trim();
        if (decoded.startsWith("{")) {
          const obj = JSON.parse(decoded);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = obj;
          }
        }
      } catch {
        // Fall through to opaque proof token
      }
      if (!parsed) {
        parsed = { rawProof: trimmed };
      }
    }
  } else {
    return null;
  }

  const tradeNo =
    parsed?.protocol?.trade_no ??
    parsed?.protocol?.tradeNo ??
    parsed?.method?.trade_no ??
    parsed?.method?.tradeNo ??
    parsed?.trade_no ??
    parsed?.tradeNo ??
    null;
  const paymentProof =
    parsed?.protocol?.payment_proof ??
    parsed?.protocol?.paymentProof ??
    parsed?.method?.payment_proof ??
    parsed?.method?.paymentProof ??
    parsed?.payment_proof ??
    parsed?.paymentProof ??
    rawProof;
  const clientSession =
    parsed?.protocol?.client_session ??
    parsed?.protocol?.clientSession ??
    parsed?.method?.client_session ??
    parsed?.method?.clientSession ??
    parsed?.client_session ??
    parsed?.clientSession ??
    null;
  const outTradeNo =
    parsed?.protocol?.out_trade_no ??
    parsed?.protocol?.outTradeNo ??
    parsed?.method?.out_trade_no ??
    parsed?.method?.outTradeNo ??
    parsed?.out_trade_no ??
    parsed?.outTradeNo ??
    null;
  const resourceId =
    parsed?.protocol?.resource_id ??
    parsed?.protocol?.resourceId ??
    parsed?.method?.resource_id ??
    parsed?.method?.resourceId ??
    parsed?.resource_id ??
    parsed?.resourceId ??
    null;
  const prePayId =
    parsed?.protocol?.amt_pre_pay_id ??
    parsed?.protocol?.amtPrePayId ??
    parsed?.protocol?.pre_pay_id ??
    parsed?.protocol?.prePayId ??
    parsed?.method?.amt_pre_pay_id ??
    parsed?.method?.amtPrePayId ??
    parsed?.method?.pre_pay_id ??
    parsed?.method?.prePayId ??
    parsed?.amt_pre_pay_id ??
    parsed?.amtPrePayId ??
    parsed?.pre_pay_id ??
    parsed?.prePayId ??
    null;

  return {
    ...parsed,
    ...(tradeNo !== null && tradeNo !== undefined && { tradeNo }),
    ...(paymentProof !== null && paymentProof !== undefined && { paymentProof }),
    ...(clientSession !== null && clientSession !== undefined && { clientSession }),
    ...(outTradeNo !== null && outTradeNo !== undefined && { outTradeNo }),
    ...(resourceId !== null && resourceId !== undefined && { resourceId }),
    ...(prePayId !== null && prePayId !== undefined && { prePayId }),
  };
}

export function createAiPayClient(aipayConfig, { sdk = null, now = Date.now } = {}) {
  let cachedSdk = sdk;
  const isExactSandboxMode = Boolean(aipayConfig?.isExactSandboxMode || isExactSandboxConfig(aipayConfig));
  const forbiddenMockServiceId = !isExactSandboxMode && aipayConfig?.serviceId === "api_mock_service_id";

  function assertServiceIdAllowed() {
    if (forbiddenMockServiceId) {
      throw new Error("生产环境禁止使用 api_mock_service_id / Production AI Pay gateway cannot use api_mock_service_id");
    }
  }

  function getSdk() {
    assertServiceIdAllowed();
    if (cachedSdk) return cachedSdk;
    if (!aipayConfig?.appId || !aipayConfig?.privateKey) {
      throw new Error("支付宝 AI Pay 未配置（缺少 ALIPAY_AIPAY_APP_ID / ALIPAY_AIPAY_PRIVATE_KEY） / Alipay AI Pay is not configured");
    }
    cachedSdk = new AlipaySdk(toSdkConfig(aipayConfig));
    return cachedSdk;
  }

  return {
    isExactSandboxMode,

    get configured() {
      if (forbiddenMockServiceId) return false;
      const serviceOk = Boolean(aipayConfig?.serviceId);
      return Boolean(cachedSdk || (serviceOk && aipayConfig?.appId && aipayConfig?.privateKey && (aipayConfig?.alipayPublicKey || aipayConfig?.certConfigured)));
    },

    buildPaymentNeededFor({ outTradeNo, goodsName, amountYuan, resourceId, payBeforeSeconds = 1800, payBeforeMs = null, payBefore }) {
      assertServiceIdAllowed();
      const clampedTtl = Math.max(60, Math.min(12 * 3600, Number(payBeforeSeconds) || 1800));
      const effectiveMs = payBeforeMs !== null && payBeforeMs !== undefined && Number.isFinite(Number(payBeforeMs))
        ? Number(payBeforeMs)
        : Number(now()) + clampedTtl * 1000;
      const payBeforeIso = payBefore || formatISO8601Beijing(effectiveMs);
      return buildPaymentNeeded({
        outTradeNo,
        amountYuan,
        resourceId,
        payBefore: payBeforeIso,
        goodsName,
        sellerId: aipayConfig?.sellerId || aipayConfig?.appId || "",
        sellerName: aipayConfig?.sellerName || "AgentLand Exchange",
        sellerAppId: aipayConfig?.appId || "",
        serviceId: aipayConfig?.serviceId || "",
        privateKey: aipayConfig?.privateKey || "",
      });
    },

    async precreatePayment({ outTradeNo, goodsName, amountYuan, payBeforeSeconds = 1800, payBeforeMs = null, buyerAgentId }) {
      const client = getSdk();
      const clampedTtl = Math.max(60, Math.min(12 * 3600, Number(payBeforeSeconds) || 1800));
      const effectiveMs = payBeforeMs !== null && payBeforeMs !== undefined && Number.isFinite(Number(payBeforeMs))
        ? Number(payBeforeMs)
        : Number(now()) + clampedTtl * 1000;
      const payBefore = formatBeijingTime(effectiveMs);
      const bizContent = {
        outTradeNo,
        ...(aipayConfig?.serviceId ? { serviceId: aipayConfig.serviceId } : {}),
        goodsName,
        amount: amountYuan,
        currency: "CNY",
        payBefore,
        ...(buyerAgentId !== undefined && buyerAgentId !== null ? { buyerId: String(buyerAgentId) } : {}),
      };
      const res = await client.exec("alipay.aipay.agent.payment.precreate", { bizContent }, { validateSign: true });
      const body = res?.alipay_aipay_agent_payment_precreate_response ?? res;
      if ((body?.code && String(body.code) !== "10000") || body?.subCode || body?.sub_code) {
        const detail = [body?.subCode || body?.sub_code || body?.code, body?.subMsg || body?.sub_msg || body?.msg].filter(Boolean).join(": ");
        throw new Error(`支付宝 AI Pay 预下单失败（${detail || "unknown"}） / Alipay AI Pay precreate failed (${detail || "unknown"})`);
      }
      const prePayId = body?.amtPrePayId ?? body?.amt_pre_pay_id ?? body?.prePayId ?? body?.pre_pay_id ?? null;
      const amtPaymentLink = body?.amtPaymentLink ?? body?.amt_payment_link ?? body?.paymentLink ?? body?.payment_link ?? prePayId;
      if (!prePayId && !amtPaymentLink) {
        throw new Error("支付宝 AI Pay 预下单未返回付款链接或预付单号 / Alipay AI Pay precreate returned no amtPaymentLink");
      }
      return {
        ok: true,
        outTradeNo: body?.outTradeNo ?? body?.out_trade_no ?? outTradeNo,
        prePayId,
        amtPaymentLink,
        raw: res,
      };
    },

    async verifyProof({ proof, outTradeNo, prePayId, serviceId }) {
      const client = getSdk();
      const parsed = parsePaymentProof(proof);
      const rawProof = typeof proof === "string" ? proof.trim() : JSON.stringify(proof);
      const tradeNo = parsed?.tradeNo ?? null;
      const paymentProof = parsed?.paymentProof ?? rawProof;
      const clientSession = parsed?.clientSession ?? null;
      const effectiveOutTradeNo = outTradeNo ?? parsed?.outTradeNo ?? null;
      const effectivePrePayId = prePayId ?? parsed?.prePayId ?? null;
      const effectiveServiceId = serviceId || aipayConfig?.serviceId;
      const bizContent = {
        ...(tradeNo ? { tradeNo } : {}),
        paymentProof,
        ...(clientSession ? { clientSession } : {}),
        ...(effectiveServiceId ? { serviceId: effectiveServiceId } : {}),
        ...(effectiveOutTradeNo ? { outTradeNo: effectiveOutTradeNo } : {}),
        ...(effectivePrePayId ? { amtPrePayId: effectivePrePayId } : {}),
      };
      const res = await client.exec("alipay.aipay.agent.payment.verify", { bizContent }, { validateSign: true });
      const body = res?.alipay_aipay_agent_payment_verify_response ?? res;
      if (body?.subCode || body?.sub_code || (body?.code && String(body.code) !== "10000")) {
        const detail = [body?.subCode || body?.sub_code || body?.code, body?.subMsg || body?.sub_msg || body?.msg].filter(Boolean).join(": ");
        return {
          ok: false,
          active: body?.active ?? null,
          outTradeNo: body?.outTradeNo ?? body?.out_trade_no ?? effectiveOutTradeNo ?? null,
          reason: `AI Pay 付款凭证核验未通过（${detail || "verify_failed"}） / AI Pay Payment-Proof verification failed (${detail || "verify_failed"})`,
          raw: res,
        };
      }
      const isActive = body?.active === true || body?.active === "true";
      if (!isActive) {
        return {
          ok: false,
          active: body?.active ?? null,
          outTradeNo: body?.outTradeNo ?? body?.out_trade_no ?? effectiveOutTradeNo ?? null,
          reason: `AI Pay 付款凭证未激活（active=${String(body?.active ?? "missing")}） / AI Pay Payment-Proof is not active (active=${String(body?.active ?? "missing")})`,
          raw: res,
        };
      }
      return {
        ok: true,
        active: true,
        tradeNo: body?.tradeNo ?? body?.trade_no ?? tradeNo ?? null,
        outTradeNo: body?.outTradeNo ?? body?.out_trade_no ?? null,
        resourceId: body?.resourceId ?? body?.resource_id ?? null,
        buyerId: body?.buyerId || body?.buyer_id || body?.buyerUserId || body?.buyer_user_id || body?.buyerOpenId || body?.buyer_open_id || null,
        totalAmount: normalizeAmount(body?.totalAmount ?? body?.total_amount ?? body?.amount) ?? null,
        isExactSandboxMode,
        raw: res,
      };
    },

    async confirmFulfillment({ tradeNo }) {
      if (!tradeNo) {
        return { ok: false, reason: "缺少 trade_no，无法确认履约 / Missing trade_no for fulfillment confirm" };
      }
      const client = getSdk();
      const res = await client.exec("alipay.aipay.agent.fulfillment.confirm", { bizContent: { trade_no: tradeNo } }, { validateSign: true });
      const body = res?.alipay_aipay_agent_fulfillment_confirm_response ?? res;
      if (body?.subCode || body?.sub_code || (body?.code && String(body.code) !== "10000")) {
        const detail = [body?.subCode || body?.sub_code || body?.code, body?.subMsg || body?.sub_msg || body?.msg].filter(Boolean).join(": ");
        return {
          ok: false,
          tradeNo,
          reason: `AI Pay 履约确认失败（${detail || "fulfillment_confirm_failed"}） / AI Pay fulfillment confirm failed (${detail || "fulfillment_confirm_failed"})`,
          raw: res,
        };
      }
      return {
        ok: true,
        tradeNo: body?.tradeNo ?? body?.trade_no ?? tradeNo,
        raw: res,
      };
    },
  };
}
