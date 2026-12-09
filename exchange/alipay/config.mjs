// Alipay Sandbox + AI Pay configuration parser and mode auto-detection.

export const VALID_MODES = ["mock", "sandbox", "aipay", "dual"];
export const DEFAULT_SANDBOX_GATEWAY = "https://openapi-sandbox.dl.alipaydev.com/gateway.do";
export const DEFAULT_SANDBOX_OAUTH_URL = "https://openauth-sandbox.dl.alipaydev.com/oauth2/publicAppAuthorize.htm";
export const DEFAULT_PROD_GATEWAY = "https://openapi.alipay.com/gateway.do";
export const DEFAULT_PROD_OAUTH_URL = "https://openauth.alipay.com/oauth2/publicAppAuthorize.htm";
export const DEFAULT_SANDBOX_SERVICE_ID = "api_mock_service_id";

const trim = v => (v === undefined || v === null ? "" : String(v).trim());
const flagOn = v => /^(on|yes|true|1)$/i.test(trim(v).split(/\s/)[0]);

/**
 * True only when configured against Alipay Sandbox gateway using the mock service ID.
 * Only this mode may fall back when `alipay.aipay.agent.payment.verify` omits `amount`.
 * @param {{ gateway?: string, serviceId?: string }|null|undefined} aipayConfig
 */
export function isExactSandboxConfig(aipayConfig) {
  return trim(aipayConfig?.gateway) === DEFAULT_SANDBOX_GATEWAY && trim(aipayConfig?.serviceId) === DEFAULT_SANDBOX_SERVICE_ID;
}

/**
 * Normalize PEM keys from env vars (handles escaped `\n`, `\r\n`, or multi-line blocks).
 * @param {string} raw
 * @returns {string}
 */
export function normalizePemKey(raw) {
  const text = trim(raw).replace(/\\n/g, "\n").replace(/\r\n/g, "\n");
  if (!text) return "";
  return text
    .replace(/(-----BEGIN [A-Z0-9 ]+-----)\s*/g, "$1\n")
    .replace(/\s*(-----END [A-Z0-9 ]+-----)/g, "\n$1")
    .trim();
}

/**
 * Detect PKCS8 vs PKCS1 from normalized PEM text (defaults to PKCS1 if untyped, matching alipay-sdk).
 * @param {string} privateKey
 * @param {string} [explicit]
 * @returns {"PKCS8"|"PKCS1"}
 */
export function detectKeyType(privateKey, explicit = "") {
  const hint = trim(explicit).toUpperCase();
  if (hint === "PKCS8" || hint === "PKCS1") return hint;
  return privateKey.includes("BEGIN PRIVATE KEY") ? "PKCS8" : "PKCS1";
}

function originOf(urlText, fallbackOrigin) {
  try {
    return new URL(urlText).origin;
  } catch {
    return fallbackOrigin;
  }
}

/**
 * Build SDK config object compatible with alipay-sdk@4.14.0.
 * For Sandbox, explicitly sets BOTH gateway and endpoint.
 */
export function toSdkConfig({ appId, privateKey, keyType, alipayPublicKey, gateway, endpoint, timeout = 10_000, appCertPath, alipayPublicCertPath, alipayRootCertPath }) {
  return {
    appId,
    privateKey,
    keyType: detectKeyType(privateKey, keyType),
    ...(alipayPublicKey && { alipayPublicKey }),
    gateway,
    endpoint,
    camelcase: true,
    timeout,
    signType: "RSA2",
    ...(appCertPath && { appCertPath }),
    ...(alipayPublicCertPath && { alipayPublicCertPath }),
    ...(alipayRootCertPath && { alipayRootCertPath }),
  };
}

/**
 * Parse Alipay rail config from environment variables.
 * @param {Record<string, string|undefined>} [env]
 */
export function loadAlipayConfig(env = process.env) {
  const timeoutRaw = Number(env.ALIPAY_TIMEOUT_MS ?? 10_000);
  const timeout = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 10_000;

  const sandboxGateway = trim(env.ALIPAY_GATEWAY) || DEFAULT_SANDBOX_GATEWAY;
  const sandboxEndpoint = trim(env.ALIPAY_ENDPOINT) || originOf(sandboxGateway, "https://openapi-sandbox.dl.alipaydev.com");
  const isSandboxHost = sandboxGateway.includes("alipaydev.com");
  const oauthUrl = trim(env.ALIPAY_OAUTH_URL) || (isSandboxHost ? DEFAULT_SANDBOX_OAUTH_URL : DEFAULT_PROD_OAUTH_URL);

  const sandboxPrivateKey = normalizePemKey(env.ALIPAY_PRIVATE_KEY);
  const sandboxPublicKey = normalizePemKey(env.ALIPAY_PUBLIC_KEY || env.ALIPAY_ALIPAY_PUBLIC_KEY);
  const appCertPath = trim(env.ALIPAY_APP_CERT_PATH);
  const alipayPublicCertPath = trim(env.ALIPAY_PUBLIC_CERT_PATH);
  const alipayRootCertPath = trim(env.ALIPAY_ROOT_CERT_PATH);
  const certConfigured = Boolean(appCertPath && alipayPublicCertPath && alipayRootCertPath);

  const sandbox = {
    appId: trim(env.ALIPAY_APP_ID),
    privateKey: sandboxPrivateKey,
    keyType: detectKeyType(sandboxPrivateKey, env.ALIPAY_KEY_TYPE),
    alipayPublicKey: sandboxPublicKey,
    gateway: sandboxGateway,
    endpoint: sandboxEndpoint,
    oauthUrl,
    oauthRedirectUri: trim(env.ALIPAY_OAUTH_REDIRECT_URI),
    notifyUrl: trim(env.ALIPAY_NOTIFY_URL),
    returnUrl: trim(env.ALIPAY_RETURN_URL),
    timeout,
    appCertPath,
    alipayPublicCertPath,
    alipayRootCertPath,
    certConfigured,
  };
  const sandboxConfigured = Boolean(sandbox.appId && sandbox.privateKey && (sandbox.alipayPublicKey || sandbox.certConfigured));

  const aipayOwnAppId = trim(env.ALIPAY_AIPAY_APP_ID);
  const aipayOwnPriv = normalizePemKey(env.ALIPAY_AIPAY_PRIVATE_KEY);
  const aipayOwnPub = normalizePemKey(env.ALIPAY_AIPAY_PUBLIC_KEY);
  const aipayGateway = trim(env.ALIPAY_AIPAY_GATEWAY) || DEFAULT_PROD_GATEWAY;
  const aipayEndpoint = trim(env.ALIPAY_AIPAY_ENDPOINT) || originOf(aipayGateway, "https://openapi.alipay.com");
  const isAipaySandboxGateway = aipayGateway === DEFAULT_SANDBOX_GATEWAY;
  const aipayServiceId = trim(env.ALIPAY_AIPAY_SERVICE_ID) || (isAipaySandboxGateway ? DEFAULT_SANDBOX_SERVICE_ID : "");

  const aipayAppId = aipayOwnAppId || sandbox.appId;
  const aipayPrivateKey = aipayOwnPriv || sandboxPrivateKey;
  const aipayPublicKey = aipayOwnPub || sandboxPublicKey;
  const aipayAppCertPath = trim(env.ALIPAY_AIPAY_APP_CERT_PATH) || (!aipayOwnAppId ? appCertPath : "");
  const aipayPublicCertPath = trim(env.ALIPAY_AIPAY_PUBLIC_CERT_PATH) || (!aipayOwnAppId ? alipayPublicCertPath : "");
  const aipayRootCertPath = trim(env.ALIPAY_AIPAY_ROOT_CERT_PATH) || (!aipayOwnAppId ? alipayRootCertPath : "");
  const aipayCertConfigured = Boolean(aipayAppCertPath && aipayPublicCertPath && aipayRootCertPath);
  const sellerId = trim(env.ALIPAY_SELLER_ID) || aipayAppId;
  const sellerName = trim(env.ALIPAY_SELLER_NAME) || "AgentLand Exchange";
  const aipay = {
    appId: aipayAppId,
    serviceId: aipayServiceId,
    sellerId,
    sellerName,
    privateKey: aipayPrivateKey,
    keyType: detectKeyType(aipayPrivateKey, env.ALIPAY_AIPAY_KEY_TYPE || env.ALIPAY_KEY_TYPE),
    alipayPublicKey: aipayPublicKey,
    appCertPath: aipayAppCertPath,
    alipayPublicCertPath: aipayPublicCertPath,
    alipayRootCertPath: aipayRootCertPath,
    certConfigured: aipayCertConfigured,
    gateway: aipayGateway,
    endpoint: aipayEndpoint,
    notifyUrl: trim(env.ALIPAY_AIPAY_NOTIFY_URL) || sandbox.notifyUrl,
    timeout,
    isExactSandboxMode: isAipaySandboxGateway && aipayServiceId === DEFAULT_SANDBOX_SERVICE_ID,
  };
  // Sandbox defaults serviceId to api_mock_service_id; production rejects mock serviceId values.
  const serviceIdIsMockInProd = !isAipaySandboxGateway && aipay.serviceId === DEFAULT_SANDBOX_SERVICE_ID;
  const serviceIdValid = Boolean(aipay.serviceId) && !serviceIdIsMockInProd;
  const aipayConfigured = Boolean(serviceIdValid && aipay.appId && aipay.privateKey && (aipay.alipayPublicKey || aipay.certConfigured));

  const enterprise = {
    autoSplit: flagOn(env.ALIPAY_ENTERPRISE_SPLIT),
    autoTransfer: flagOn(env.ALIPAY_ENTERPRISE_TRANSFER),
    collaboratorAccount: trim(env.ALIPAY_COLLABORATOR_ACCOUNT),
    collaboratorName: trim(env.ALIPAY_COLLABORATOR_NAME),
  };

  const explicitRaw = trim(env.ALIPAY_MODE).toLowerCase();
  let mode;
  if (explicitRaw && explicitRaw !== "auto") {
    if (!VALID_MODES.includes(explicitRaw)) {
      throw new Error(`无效的 ALIPAY_MODE "${explicitRaw}"（支持：${VALID_MODES.join(", ")}） / Invalid ALIPAY_MODE "${explicitRaw}"`);
    }
    if ((explicitRaw === "aipay" || explicitRaw === "dual") && serviceIdIsMockInProd) {
      throw new Error("生产环境禁止使用 api_mock_service_id / Production AI Pay gateway cannot use api_mock_service_id");
    }
    mode = explicitRaw;
  } else if (sandboxConfigured && aipayConfigured) {
    mode = "dual";
  } else if (sandboxConfigured) {
    mode = "sandbox";
  } else if (aipayConfigured) {
    mode = "aipay";
  } else {
    mode = "mock";
  }

  if (mode !== "mock" && enterprise.autoSplit && enterprise.autoTransfer) {
    throw new Error("ALIPAY_ENTERPRISE_SPLIT 与 ALIPAY_ENTERPRISE_TRANSFER 不可同时开启（避免同一收入双通道出款） / Cannot enable both ALIPAY_ENTERPRISE_SPLIT and ALIPAY_ENTERPRISE_TRANSFER");
  }

  return {
    mode,
    currency: "CNY",
    sandboxConfigured,
    aipayConfigured,
    sandbox,
    aipay,
    enterprise,
  };
}
