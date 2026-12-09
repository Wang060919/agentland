// Read-only Alipay readiness diagnostics and optional non-destructive live network probe (`npm run alipay:check [-- --live]`).
// Security invariant: NEVER print raw private keys, public keys, secrets, or sensitive credentials.
import { createPrivateKey, createPublicKey, createVerify } from "node:crypto";
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createAiPayClient } from "../exchange/alipay/aipay.mjs";
import { DEFAULT_SANDBOX_GATEWAY, loadAlipayConfig, normalizePemKey } from "../exchange/alipay/config.mjs";
import { createSandboxClient } from "../exchange/alipay/sandbox.mjs";
import { loadEnv } from "../exchange/ledger/env.mjs";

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

function validatePrivateKeyMaterial(raw) {
  const text = normalizePemKey(raw);
  if (!text) return { status: "EMPTY", valid: false };
  try {
    let keyObj;
    let keyType;
    if (text.includes("-----BEGIN ")) {
      keyObj = createPrivateKey(text);
      keyType = text.includes("BEGIN PRIVATE KEY") ? "PKCS8" : "PKCS1";
    } else {
      const clean = text.replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/=]+$/.test(clean)) throw new Error("not valid PEM or base64 DER");
      const der = Buffer.from(clean, "base64");
      try {
        keyObj = createPrivateKey({ key: der, format: "der", type: "pkcs1" });
        keyType = "PKCS1";
      } catch {
        keyObj = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
        keyType = "PKCS8";
      }
    }
    if (keyObj.asymmetricKeyType !== "rsa") {
      return { status: `INVALID (${keyObj.asymmetricKeyType})`, valid: false, reason: "must be RSA key" };
    }
    return { status: `SET (${keyType}, valid PEM/RSA)`, valid: true, keyType };
  } catch (err) {
    return { status: "INVALID PEM", valid: false, reason: err?.message || "invalid private key" };
  }
}

function validatePublicKeyMaterial(raw) {
  const text = normalizePemKey(raw);
  if (!text) return { status: "EMPTY", valid: false };
  try {
    let keyObj;
    if (text.includes("-----BEGIN ")) {
      keyObj = createPublicKey(text);
    } else {
      const clean = text.replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/=]+$/.test(clean)) throw new Error("not valid PEM or base64 DER");
      keyObj = createPublicKey({ key: Buffer.from(clean, "base64"), format: "der", type: "spki" });
    }
    if (keyObj.asymmetricKeyType !== "rsa") {
      return { status: `INVALID (${keyObj.asymmetricKeyType})`, valid: false, reason: "must be RSA public key" };
    }
    return { status: "SET (valid RSA public key)", valid: true };
  } catch (err) {
    return { status: "INVALID PEM", valid: false, reason: err?.message || "invalid public key" };
  }
}

function validateHttpUrl(raw) {
  const val = String(raw ?? "").trim();
  if (!val) return { set: false, valid: false };
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { set: true, valid: false, reason: `unsupported protocol ${parsed.protocol}` };
    }
    return { set: true, valid: true, url: parsed };
  } catch {
    return { set: true, valid: false, reason: "malformed URL" };
  }
}

/**
 * Strip userinfo, query string, and hash before displaying a URL in diagnostics.
 * @param {string} raw
 */
export function sanitizeUrlForDisplay(raw) {
  const res = validateHttpUrl(raw);
  if (!res.valid) return "<invalid-url>";
  return `${res.url.protocol}//${res.url.host}${res.url.pathname}`;
}

/**
 * Diagnose Alipay environment configuration without printing or returning secret material.
 * @param {Record<string, string|undefined>} [env]
 */
export function diagnoseAlipayConfig(env = process.env) {
  const errors = [];
  const warnings = [];
  const checks = [];

  const rail = String(env.SETTLEMENT_RAIL ?? "alipay").trim() || "alipay";
  if (rail !== "alipay") {
    warnings.push(`SETTLEMENT_RAIL="${rail}"，当前未启用支付宝结算通道 / SETTLEMENT_RAIL is not "alipay"`);
  }

  let cfg = null;
  try {
    cfg = loadAlipayConfig(env);
  } catch (err) {
    errors.push(err?.message || "loadAlipayConfig failed");
    return {
      ok: false,
      rail,
      mode: null,
      checks,
      warnings,
      errors,
      missingForSandbox: [],
      missingForAiPay: [],
      configSummary: null,
    };
  }

  const sandboxPriv = validatePrivateKeyMaterial(env.ALIPAY_PRIVATE_KEY);
  const sandboxPub = validatePublicKeyMaterial(env.ALIPAY_PUBLIC_KEY || env.ALIPAY_ALIPAY_PUBLIC_KEY);
  checks.push({ key: "ALIPAY_PRIVATE_KEY", status: sandboxPriv.status });
  checks.push({ key: "ALIPAY_PUBLIC_KEY", status: sandboxPub.status });

  if (String(env.ALIPAY_PRIVATE_KEY ?? "").trim() && !sandboxPriv.valid) {
    errors.push(`ALIPAY_PRIVATE_KEY 格式无效（${sandboxPriv.reason}） / Invalid ALIPAY_PRIVATE_KEY PEM`);
  }
  if (String(env.ALIPAY_PUBLIC_KEY || env.ALIPAY_ALIPAY_PUBLIC_KEY || "").trim() && !sandboxPub.valid) {
    errors.push(`ALIPAY_PUBLIC_KEY 格式无效（${sandboxPub.reason}） / Invalid ALIPAY_PUBLIC_KEY PEM`);
  }

  const aipayOwnPrivRaw = String(env.ALIPAY_AIPAY_PRIVATE_KEY ?? "").trim();
  const aipayOwnPubRaw = String(env.ALIPAY_AIPAY_PUBLIC_KEY ?? "").trim();
  if (aipayOwnPrivRaw) {
    const res = validatePrivateKeyMaterial(aipayOwnPrivRaw);
    checks.push({ key: "ALIPAY_AIPAY_PRIVATE_KEY", status: res.status });
    if (!res.valid) errors.push(`ALIPAY_AIPAY_PRIVATE_KEY 格式无效（${res.reason}） / Invalid ALIPAY_AIPAY_PRIVATE_KEY PEM`);
  }
  if (aipayOwnPubRaw) {
    const res = validatePublicKeyMaterial(aipayOwnPubRaw);
    checks.push({ key: "ALIPAY_AIPAY_PUBLIC_KEY", status: res.status });
    if (!res.valid) errors.push(`ALIPAY_AIPAY_PUBLIC_KEY 格式无效（${res.reason}） / Invalid ALIPAY_AIPAY_PUBLIC_KEY PEM`);
  }

  const certEntries = [
    ["ALIPAY_APP_CERT_PATH", cfg.sandbox.appCertPath],
    ["ALIPAY_PUBLIC_CERT_PATH", cfg.sandbox.alipayPublicCertPath],
    ["ALIPAY_ROOT_CERT_PATH", cfg.sandbox.alipayRootCertPath],
    ["ALIPAY_AIPAY_APP_CERT_PATH", env.ALIPAY_AIPAY_APP_CERT_PATH?.trim() || ""],
    ["ALIPAY_AIPAY_PUBLIC_CERT_PATH", env.ALIPAY_AIPAY_PUBLIC_CERT_PATH?.trim() || ""],
    ["ALIPAY_AIPAY_ROOT_CERT_PATH", env.ALIPAY_AIPAY_ROOT_CERT_PATH?.trim() || ""],
  ];
  const anySandboxCert = Boolean(cfg.sandbox.appCertPath || cfg.sandbox.alipayPublicCertPath || cfg.sandbox.alipayRootCertPath);
  if (anySandboxCert && !cfg.sandbox.certConfigured) {
    warnings.push("支付宝沙箱/生产证书路径仅填写了部分，需要同时配置 APP / PUBLIC / ROOT 三个证书路径 / Partial sandbox cert paths set; need all 3 cert paths");
  }
  for (const [k, p] of certEntries) {
    if (!p) continue;
    const exists = existsSync(p);
    checks.push({ key: k, status: exists ? `FOUND (${p})` : `MISSING (${p})` });
    if (!exists) {
      errors.push(`证书文件不存在：${k}=${p} / Certificate file not found: ${k}`);
    }
  }

  const urlFields = [
    ["ALIPAY_GATEWAY", cfg.sandbox.gateway],
    ["ALIPAY_NOTIFY_URL", cfg.sandbox.notifyUrl],
    ["ALIPAY_RETURN_URL", cfg.sandbox.returnUrl],
    ["ALIPAY_OAUTH_REDIRECT_URI", cfg.sandbox.oauthRedirectUri],
    ["ALIPAY_AIPAY_NOTIFY_URL", env.ALIPAY_AIPAY_NOTIFY_URL?.trim() || ""],
    ["SITE_URL", env.SITE_URL?.trim() || ""],
    ["GATEWAY_PUBLIC_URL", env.GATEWAY_PUBLIC_URL?.trim() || ""],
  ];
  for (const [k, val] of urlFields) {
    if (!val) continue;
    const res = validateHttpUrl(val);
    const safeUrl = res.valid ? sanitizeUrlForDisplay(val) : null;
    checks.push({ key: k, status: res.valid ? `OK (${safeUrl})` : `INVALID (${res.reason})` });
    if (!res.valid) {
      errors.push(`URL 格式无效：${k} (${res.reason}) / Invalid URL in ${k}`);
    } else if (
      cfg.mode !== "mock" &&
      ["ALIPAY_NOTIFY_URL", "ALIPAY_RETURN_URL", "ALIPAY_OAUTH_REDIRECT_URI", "ALIPAY_AIPAY_NOTIFY_URL"].includes(k) &&
      (/localhost|127\.0\.0\.1/.test(res.url.hostname) || res.url.protocol !== "https:")
    ) {
      warnings.push(`${k} 当前为 ${res.url.protocol}//${res.url.host}（非公网 HTTPS），支付宝服务端回调或正式 OAuth 白名单可能无法访问 / ${k} is not public HTTPS`);
    }
  }

  if (cfg.sandbox.returnUrl && cfg.sandbox.oauthRedirectUri && cfg.sandbox.returnUrl === cfg.sandbox.oauthRedirectUri) {
    warnings.push("ALIPAY_RETURN_URL 与 ALIPAY_OAUTH_REDIRECT_URI 相同，会导致支付回跳与 OAuth 回调路由冲突 / ALIPAY_RETURN_URL matches ALIPAY_OAUTH_REDIRECT_URI");
  }
  if (cfg.sandbox.returnUrl && cfg.sandbox.returnUrl.includes("/oauth/callback")) {
    warnings.push("ALIPAY_RETURN_URL 指向了 OAuth 回调路径；支付回跳应使用 /payments/alipay/return / ALIPAY_RETURN_URL should point to /payments/alipay/return");
  }
  if (cfg.sandbox.oauthRedirectUri && cfg.sandbox.oauthRedirectUri.includes("/payments/alipay/return")) {
    warnings.push("ALIPAY_OAUTH_REDIRECT_URI 指向了支付回跳路径；OAuth 回调应使用 /payments/alipay/oauth/callback / ALIPAY_OAUTH_REDIRECT_URI should point to /payments/alipay/oauth/callback");
  }

  if (cfg.enterprise.autoTransfer && cfg.mode !== "mock" && !cfg.sandbox.certConfigured) {
    warnings.push("已开启 ALIPAY_ENTERPRISE_TRANSFER，但未配置三套证书（ALIPAY_APP_CERT_PATH / ALIPAY_PUBLIC_CERT_PATH / ALIPAY_ROOT_CERT_PATH），实时转账将被拒绝 / Enterprise transfer requires all 3 cert files");
  }

  const missingForSandbox = [];
  if (!cfg.sandbox.appId) missingForSandbox.push("ALIPAY_APP_ID");
  if (!cfg.sandbox.privateKey) missingForSandbox.push("ALIPAY_PRIVATE_KEY");
  if (!cfg.sandbox.alipayPublicKey && !cfg.sandbox.certConfigured) {
    missingForSandbox.push("ALIPAY_PUBLIC_KEY (or 3x CERT_PATH)");
  }

  const missingForAiPay = [];
  if (!cfg.aipay.appId) missingForAiPay.push("ALIPAY_AIPAY_APP_ID (or ALIPAY_APP_ID)");
  if (!cfg.aipay.privateKey) missingForAiPay.push("ALIPAY_AIPAY_PRIVATE_KEY (or ALIPAY_PRIVATE_KEY)");
  if (!cfg.aipay.alipayPublicKey && !cfg.aipay.certConfigured) {
    missingForAiPay.push("ALIPAY_AIPAY_PUBLIC_KEY (or ALIPAY_PUBLIC_KEY / CERT_PATH)");
  }
  if (!cfg.aipay.serviceId) {
    missingForAiPay.push(
      cfg.aipay.gateway === DEFAULT_SANDBOX_GATEWAY
        ? "ALIPAY_AIPAY_SERVICE_ID (sandbox defaults to api_mock_service_id)"
        : "ALIPAY_AIPAY_SERVICE_ID (or set ALIPAY_AIPAY_GATEWAY to sandbox)",
    );
  }

  return {
    ok: errors.length === 0,
    rail,
    mode: cfg.mode,
    checks,
    warnings,
    errors,
    missingForSandbox,
    missingForAiPay,
    configSummary: {
      mode: cfg.mode,
      sandboxConfigured: cfg.sandboxConfigured,
      aipayConfigured: cfg.aipayConfigured,
      sandboxAppId: cfg.sandbox.appId || null,
      sandboxGateway: cfg.sandbox.gateway ? sanitizeUrlForDisplay(cfg.sandbox.gateway) : "",
      sandboxCertConfigured: cfg.sandbox.certConfigured,
      aipayAppId: cfg.aipay.appId || null,
      aipayGateway: cfg.aipay.gateway ? sanitizeUrlForDisplay(cfg.aipay.gateway) : "",
      aipayServiceId: cfg.aipay.serviceId || null,
      aipayCertConfigured: cfg.aipay.certConfigured,
      enterpriseSplit: cfg.enterprise.autoSplit,
      enterpriseTransfer: cfg.enterprise.autoTransfer,
    },
  };
}

/**
 * Execute non-destructive live verification probes when sandbox or AI Pay credentials are configured.
 */
export async function runLiveProbe(
  env = process.env,
  { now = Date.now, sandboxClientFactory = createSandboxClient, aipayClientFactory = createAiPayClient } = {},
) {
  const diag = diagnoseAlipayConfig(env);
  if (!diag.ok) {
    return { ok: false, stage: "config", ...diag };
  }
  if (diag.mode === "mock") {
    return {
      ...diag,
      ok: false,
      skipped: true,
      stage: "mock",
      reason: "当前处于 mock 演示模式，请先配置沙箱或 AI Pay 密钥后再执行 --live 真网探测 / Live probe skipped in mock mode",
    };
  }

  const cfg = loadAlipayConfig(env);
  const out = {
    ok: true,
    stage: "live",
    mode: cfg.mode,
    sandboxProbe: null,
    aipayProbe: null,
  };
  let executed = 0;

  if (cfg.sandboxConfigured) {
    executed += 1;
    try {
      const sb = sandboxClientFactory(cfg.sandbox);
      const probeTradeNo = `AL_PROBE_${Number(now())}`;
      const q = await sb.queryTrade({ outTradeNo: probeTradeNo });
      out.sandboxProbe = { ok: true, outTradeNo: probeTradeNo, exists: q.exists, tradeStatus: q.tradeStatus };
    } catch (err) {
      out.sandboxProbe = { ok: false, reason: err?.message || String(err) };
      out.ok = false;
    }
  }

  if (cfg.aipayConfigured) {
    executed += 1;
    try {
      const aipay = aipayClientFactory(cfg.aipay, { now });
      const pn = aipay.buildPaymentNeededFor({
        outTradeNo: `AL_PROBE_${Number(now())}`,
        goodsName: "AgentLand Probe",
        amountYuan: "0.01",
        resourceId: "probe:health",
      });
      const canonical = SELLER_SIGN_KEYS
        .slice()
        .sort()
        .map(k => {
          const val = k in pn.protocol ? pn.protocol[k] : pn.method[k];
          return val !== undefined && val !== null && String(val) !== "" ? `${k}=${val}` : null;
        })
        .filter(Boolean)
        .join("&");
      const privNormalized = normalizePemKey(cfg.aipay.privateKey);
      const privKey = privNormalized.includes("BEGIN ")
        ? createPrivateKey(privNormalized)
        : createPrivateKey({ key: Buffer.from(privNormalized.replace(/\s+/g, ""), "base64"), format: "der", type: cfg.aipay.keyType === "PKCS8" ? "pkcs8" : "pkcs1" });
      const pubKey = createPublicKey(privKey);
      const sigOk = createVerify("RSA-SHA256").update(canonical, "utf8").verify(pubKey, pn.protocol.seller_signature, "base64");
      out.aipayProbe = {
        ok: sigOk,
        localSignatureVerified: sigOk,
        gateway: sanitizeUrlForDisplay(cfg.aipay.gateway),
        serviceId: cfg.aipay.serviceId,
        isExactSandboxMode: cfg.aipay.isExactSandboxMode,
      };
      if (!sigOk) out.ok = false;
    } catch (err) {
      out.aipayProbe = { ok: false, reason: err?.message || String(err) };
      out.ok = false;
    }
  }

  if (
    executed === 0 ||
    (cfg.mode === "sandbox" && !out.sandboxProbe) ||
    (cfg.mode === "aipay" && !out.aipayProbe) ||
    (cfg.mode === "dual" && (!out.sandboxProbe || !out.aipayProbe))
  ) {
    out.ok = false;
    out.reason = "未执行当前模式所需的真网探测（缺少可用凭据） / Required live probes did not execute (missing credentials)";
  }

  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const live = process.argv.includes("--live");
  const env = loadEnv();
  const diag = diagnoseAlipayConfig(env);

  console.log(`\nAgentLand Alipay Readiness Check`);
  console.log(`  rail               ${diag.rail}`);
  console.log(`  mode               ${diag.mode ?? "invalid"}`);
  if (diag.configSummary) {
    console.log(`  sandboxConfigured  ${diag.configSummary.sandboxConfigured}`);
    console.log(`  aipayConfigured    ${diag.configSummary.aipayConfigured}`);
    console.log(`  certConfigured     ${diag.configSummary.sandboxCertConfigured}`);
    console.log(`  enterpriseSplit    ${diag.configSummary.enterpriseSplit}`);
    console.log(`  enterpriseTransfer ${diag.configSummary.enterpriseTransfer}`);
  }
  if (diag.checks.length) {
    console.log(`\nChecks:`);
    for (const c of diag.checks) console.log(`  - ${c.key}: ${c.status}`);
  }
  if (diag.missingForSandbox.length) {
    console.log(`\nMissing for sandbox mode: ${diag.missingForSandbox.join(", ")}`);
  }
  if (diag.missingForAiPay.length) {
    console.log(`Missing for aipay/dual mode: ${diag.missingForAiPay.join(", ")}`);
  }
  if (diag.warnings.length) {
    console.log(`\nWarnings:`);
    for (const w of diag.warnings) console.log(`  ! ${w}`);
  }
  if (diag.errors.length) {
    console.log(`\nErrors:`);
    for (const e of diag.errors) console.log(`  x ${e}`);
  }

  if (live) {
    const res = await runLiveProbe(env);
    console.log(`\nLive Probe (--live): ${res.ok ? "OK" : res.skipped ? "SKIPPED" : "FAILED"}`);
    if (res.reason) console.log(`  note: ${res.reason}`);
    if (res.sandboxProbe) console.log(`  sandbox: ${JSON.stringify(res.sandboxProbe)}`);
    if (res.aipayProbe) console.log(`  aipay:   ${JSON.stringify(res.aipayProbe)}`);
    process.exit(res.ok ? 0 : 1);
  }
  process.exit(diag.ok ? 0 : 1);
}
