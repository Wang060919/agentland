// Typed Alipay Gateway client, sandbox OAuth/persona session store, and pure-TS ISO QR encoder.
// Lives in shell/lib so shell, market, agent, and world can all share it without violating module boundaries.
import { useSyncExternalStore } from "react";
import { GATEWAY_URL, IS_ALIPAY } from "./config";
import { usePoll } from "./hooks";
import { bi, pick, tr, type Bi } from "./i18n";

export type AlipayMode = "mock" | "sandbox" | "aipay" | "dual";

export type AlipayHealth = {
  rail?: "alipay";
  currency?: "CNY";
  alipay?: {
    mode: AlipayMode;
    sandboxConfigured: boolean;
    aipayConfigured: boolean;
    enterpriseSplit?: boolean;
    enterpriseTransfer?: boolean;
    certConfigured?: boolean;
  };
};

export type AlipayCheckoutKind = "order" | "budget" | "stake" | "credits";
export type AlipayCheckoutChannel = "qr" | "page" | "aipay" | "auto";

export type AlipayCheckoutRequest = {
  kind: AlipayCheckoutKind;
  amountFen: number;
  subject: string;
  meta?: Record<string, unknown>;
  channel?: AlipayCheckoutChannel;
};

export type AlipayCheckoutResponse = {
  outTradeNo: string;
  amountFen: number;
  amountYuan: string;
  displayAmount: string;
  qrCode?: string;
  checkoutUrl?: string;
  amtPaymentLink?: string;
  prePayId?: string;
  mode: AlipayMode;
  status: string;
  currency?: string;
};

export type AlipayTradeStatus = {
  outTradeNo: string;
  tradeNo?: string;
  status: string;
  paidFen: number;
  orderId?: string;
  kind?: string;
  meta?: Record<string, unknown>;
};

export type AlipayOrderRefund = {
  outRequestNo?: string;
  refundFen?: number;
  amountFen?: number;
  reason?: string;
  status?: string;
  fallbackCredit?: boolean;
  at?: number;
};

export type AlipayOrderReceipt = {
  tradeNo?: string;
  outTradeNo?: string;
  amountFen: number;
  chargedFen?: number;
  unusedFen?: number;
  split?: { providerFen?: number; collaboratorFen?: number; platformFen?: number };
  refunds?: AlipayOrderRefund[];
  fallbackCredit?: boolean;
  hasAlipayTrade?: boolean;
  buyerAgentId?: string;
  settlementModel?: string;
  soloSeller?: boolean;
  status?: string;
  mode?: AlipayMode;
};

export type AlipayOAuthUser = {
  ok?: boolean;
  userId: string;
  accountId?: string;
  openId?: string;
  nickName?: string;
  name?: string;
  nameEn?: string;
  avatar?: string;
  verified?: boolean;
  creditScore?: number;
  role?: "buyer" | "creator" | "impostor" | "owner" | "provider";
  mock?: boolean;
  error?: string;
  reason?: string;
};

export function extractAlipayQuote(body: any): Partial<AlipayCheckoutResponse> | null {
  const q = body?.quote?.alipay ?? body?.alipay ?? (body?.rail === "alipay" && body?.outTradeNo ? body : null);
  if (!q || typeof q !== "object") return null;
  const outTradeNo = typeof q.outTradeNo === "string" ? q.outTradeNo.trim() : String(q.outTradeNo ?? "").trim();
  if (!outTradeNo) return null;
  return { ...q, outTradeNo } as Partial<AlipayCheckoutResponse>;
}

// ─────────────── Gateway HTTP helpers ───────────────

async function jsonReq<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(new Error(String(body?.message || body?.error || `HTTP ${res.status}`)), {
      status: res.status,
      body,
    });
  }
  return body as T;
}

export async function fetchAlipayHealth(): Promise<AlipayHealth> {
  return jsonReq<AlipayHealth>(`${GATEWAY_URL}/health`);
}

export function useAlipayMode(): AlipayMode | undefined {
  return usePoll(() => fetchAlipayHealth().catch(() => null), [], 60_000).data?.alipay?.mode;
}

export async function createAlipayCheckout(req: AlipayCheckoutRequest): Promise<AlipayCheckoutResponse> {
  return jsonReq<AlipayCheckoutResponse>(`${GATEWAY_URL}/payments/alipay/checkout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ channel: "auto", ...req }),
  });
}

export async function fetchAlipayStatus(outTradeNo: string): Promise<AlipayTradeStatus> {
  return jsonReq<AlipayTradeStatus>(`${GATEWAY_URL}/payments/alipay/status/${encodeURIComponent(outTradeNo)}`);
}

export async function fetchAlipayOrder(orderId: string | bigint): Promise<AlipayOrderReceipt | null> {
  const res = await fetch(`${GATEWAY_URL}/payments/alipay/orders/${encodeURIComponent(String(orderId))}`).catch(() => null);
  if (!res || !res.ok) return null;
  return res.json().catch(() => null);
}

export async function requestAlipayRefund(payload: {
  orderId?: string;
  outTradeNo?: string;
  refundFen?: number;
  reason?: string;
  signature?: string;
  taskToken?: string;
}): Promise<{
  ok?: boolean;
  skipped?: boolean;
  pending?: boolean;
  pendingManual?: boolean;
  error?: string;
  message?: string;
  refundFen?: number;
  fallbackCredit?: boolean;
  status?: string;
  outRequestNo?: string;
  reason?: string;
}> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (payload.taskToken) headers["x-task-token"] = payload.taskToken;
  const httpRes = await fetch(`${GATEWAY_URL}/payments/alipay/refund`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const res = (await httpRes.json().catch(() => ({}))) as {
    ok?: boolean;
    skipped?: boolean;
    pending?: boolean;
    pendingManual?: boolean;
    error?: string;
    message?: string;
    refundFen?: number;
    fallbackCredit?: boolean;
    status?: string;
    outRequestNo?: string;
    reason?: string;
  };
  const isPending = Boolean(
    res?.pending ||
      res?.pendingManual ||
      res?.error === "refund_ambiguous_retry" ||
      res?.error === "refund_pending",
  );
  if (isPending) {
    return {
      ...res,
      ok: false,
      pending: Boolean(res?.pending || res?.error === "refund_ambiguous_retry" || res?.error === "refund_pending"),
      pendingManual: Boolean(res?.pendingManual),
    };
  }
  if (!httpRes.ok || res?.ok === false || res?.skipped) {
    throw Object.assign(
      new Error(
        String(
          res?.message ||
            res?.reason ||
            res?.error ||
            (res?.skipped ? tr("退款金额为 0，未执行退款", "Refund skipped (zero amount)") : tr("支付宝退款未成功", "Alipay refund failed")) ||
            `HTTP ${httpRes.status}`,
        ),
      ),
      { status: httpRes.status, body: res },
    );
  }
  return res;
}

export async function requestAlipayChallenge(payload: {
  orderId?: string;
  outTradeNo?: string;
  evidence?: string;
  reason?: string;
  taskToken?: string;
  signature?: string;
}): Promise<{
  ok?: boolean;
  orderId?: string;
  tx?: string | null;
  evidenceHash?: string;
  error?: string;
  message?: string;
}> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (payload.taskToken) headers["x-task-token"] = payload.taskToken;
  const res = await jsonReq<{
    ok?: boolean;
    orderId?: string;
    tx?: string | null;
    evidenceHash?: string;
    error?: string;
    message?: string;
  }>(`${GATEWAY_URL}/payments/alipay/challenge`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (res?.ok === false) {
    throw new Error(String(res?.message || res?.error || tr("发起支付宝订单挑战失败", "Alipay order challenge failed")));
  }
  return res;
}

export async function confirmAlipaySandboxMock(outTradeNo: string): Promise<{ ok: boolean; status?: string; tradeNo?: string; paidFen?: number }> {
  return jsonReq(`${GATEWAY_URL}/payments/alipay/sandbox-confirm`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ outTradeNo }),
  });
}

export async function requestAlipayPayout(payload: {
  txHash: string;
  payeeAccount: string;
  payeeName?: string;
  signature: string;
}): Promise<{
  ok: boolean;
  pending?: boolean;
  outBizNo?: string;
  orderId?: string | null;
  status?: string;
  displayAmount?: string;
  reason?: string;
  error?: string;
}> {
  const res = await jsonReq<{
    ok?: boolean;
    pending?: boolean;
    outBizNo?: string;
    orderId?: string | null;
    status?: string;
    displayAmount?: string;
    reason?: string;
    error?: string;
  }>(`${GATEWAY_URL}/payments/alipay/payout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (res?.ok === false) {
    throw new Error(String(res.reason || res.error || tr("支付宝商家转账提现未成功", "Alipay payout transfer failed")));
  }
  return res as { ok: boolean; pending?: boolean; outBizNo?: string; orderId?: string | null; status?: string; displayAmount?: string };
}

export async function claimAlipayBudgetCredit(payload: {
  outTradeNo: string;
  agentId: string;
  operator: string;
  signature: string;
}): Promise<{ ok: boolean; idempotent?: boolean; outTradeNo: string; paidFen?: number; tx?: string }> {
  const res = await fetch(`${GATEWAY_URL}/payments/alipay/budget-credit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.ok === false) {
    const err: any = new Error(String(body?.message || body?.reason || body?.error || `HTTP ${res.status}`));
    err.code = body?.error;
    err.status = res.status;
    throw err;
  }
  return body;
}

export async function startAlipayOAuth(state = "web"): Promise<{
  url?: string;
  mode?: AlipayMode;
  state?: string;
  personas?: AlipayOAuthUser[];
  mockPersonas?: AlipayOAuthUser[];
}> {
  return jsonReq(`${GATEWAY_URL}/payments/alipay/oauth/start?state=${encodeURIComponent(state)}`);
}

export async function callbackAlipayOAuth(authCode: string, state = "web"): Promise<AlipayOAuthUser> {
  return jsonReq(`${GATEWAY_URL}/payments/alipay/oauth/callback?auth_code=${encodeURIComponent(authCode)}&state=${encodeURIComponent(state)}`);
}

// ─────────────── Alipay Identity / Demo Persona Session ───────────────

export type AlipayPersonaKey = "buyer" | "creator" | "impostor";
export type WalletRole = "owner" | "agent" | "provider" | "creator" | "impostor";

export type AlipayPersonaSpec = {
  key: AlipayPersonaKey;
  walletRole: WalletRole;
  userId: string;
  alipayAccount: string;
  name: Bi;
  desc: Bi;
  creditScore: number;
};

export const ALIPAY_PERSONAS: Record<AlipayPersonaKey, AlipayPersonaSpec> = {
  buyer: {
    key: "buyer",
    walletRole: "owner",
    userId: "2088102190010001",
    alipayAccount: "buyer-demo@alipay.sandbox",
    name: bi("买家", "Buyer"),
    desc: bi("管理 Dotti 预授权额度卡、一键购买并验收验真回执", "Manage Dotti's pre-auth card, buy capabilities, and review receipts"),
    creditScore: 782,
  },
  creator: {
    key: "creator",
    walletRole: "creator",
    userId: "2088102190010002",
    alipayAccount: "creator-demo@alipay.sandbox",
    name: bi("创作者", "Creator"),
    desc: bi("拖入技能包上架收费、缴纳担保押金、绑定支付宝收款", "Drop in skill packs to sell, lock guarantee stake, and receive RMB payouts"),
    creditScore: 765,
  },
  impostor: {
    key: "impostor",
    walletRole: "impostor",
    userId: "2088102190010003",
    alipayAccount: "impostor-demo@alipay.sandbox",
    name: bi("冒充卖家", "Impostor seller"),
    desc: bi("演示专用：用劣质模型冒充上架，触发金丝雀验真罚没与 2× 赔付", "Demo only: serves a fake model, triggering Canary catch and 2× stake slash"),
    creditScore: 520,
  },
};

export const isDemoPersonaSession = (userId?: string | null) =>
  !!userId && Object.values(ALIPAY_PERSONAS).some(p => p.userId === userId);

export type AlipaySession = {
  userId: string;
  nickName: string;
  alipayAccount: string;
  verified: boolean;
  creditScore?: number;
  persona: AlipayPersonaKey;
  loggedInAt: number;
};

const SESSION_KEY = "al.alipay.session";
const SIGNED_OUT_SENTINEL = "signed_out";
const PAYOUT_KEY = "al.sellerAlipayId";
const PENDING_PAYOUT_PREFIX = "al.alipay.pendingPayout:";
const OAUTH_STATE_KEY = "al.alipay.oauthState";
const PENDING_CHECKOUT_PREFIX = "al.alipay.pending:";
const ORDER_TOKEN_PREFIX = "al.alipay.orderToken:";

function readRawSession(): { raw: string | null; session: AlipaySession | null } {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (raw === null) return { raw: null, session: null };
    if (raw === SIGNED_OUT_SENTINEL) return { raw, session: null };
    const parsed = JSON.parse(raw);
    if (parsed === SIGNED_OUT_SENTINEL || parsed?.signedOut) return { raw, session: null };
    return { raw, session: parsed?.userId ? (parsed as AlipaySession) : null };
  } catch {
    return { raw: null, session: null };
  }
}

let currentSession: AlipaySession | null = typeof localStorage !== "undefined"
  ? (() => {
      const { session } = readRawSession();
      return session ?? null;
    })()
  : null;

const sessionSubs = new Set<() => void>();
const notifySession = () => sessionSubs.forEach(fn => fn());

export function getAlipaySession() {
  return currentSession;
}

export function setAlipaySession(next: AlipaySession | null) {
  currentSession = next;
  try {
    if (next) localStorage.setItem(SESSION_KEY, JSON.stringify(next));
    else localStorage.setItem(SESSION_KEY, SIGNED_OUT_SENTINEL);
  } catch { /* storage unavailable */ }
  notifySession();
}

export function loginAlipayDemoPersona(persona: AlipayPersonaKey): AlipaySession {
  const spec = ALIPAY_PERSONAS[persona];
  const session: AlipaySession = {
    userId: spec.userId,
    nickName: pick(spec.name),
    alipayAccount: spec.alipayAccount,
    verified: true,
    creditScore: spec.creditScore,
    persona,
    loggedInAt: Date.now(),
  };
  setAlipaySession(session);
  return session;
}

export function clearAlipaySession() {
  setAlipaySession(null);
}

export function saveOAuthState(state: string) {
  try {
    sessionStorage.setItem(OAUTH_STATE_KEY, state);
  } catch { /* storage unavailable */ }
}

export function consumeOAuthCallbackFromHash(): { ok: boolean; session?: AlipaySession; error?: string } | null {
  if (typeof window === "undefined") return null;
  const hash = window.location.hash || "";
  const qIdx = hash.indexOf("?");
  if (qIdx < 0) return null;
  const hashBase = hash.slice(0, qIdx) || "#/";
  const params = new URLSearchParams(hash.slice(qIdx + 1));
  if (params.get("alipay_oauth") !== "1") return null;

  const okParam = params.get("ok");
  const userId = (params.get("userId") || "").trim();
  const nickName = (params.get("nickName") || "").trim();
  const accountId = (params.get("accountId") || "").trim();
  const role = (params.get("role") || "buyer").trim();
  const state = (params.get("state") || "").trim();
  const reason = (params.get("reason") || params.get("error") || "").trim();
  const verifiedParam = (params.get("verified") || "").trim().toLowerCase();
  const creditParam = (params.get("creditScore") || "").trim();

  // Always strip OAuth callback parameters from the URL hash once parsed.
  for (const key of ["alipay_oauth", "ok", "userId", "nickName", "accountId", "role", "state", "error", "reason", "verified", "creditScore"]) {
    params.delete(key);
  }
  const rest = params.toString();
  const cleanHash = rest ? `${hashBase}?${rest}` : hashBase;
  try {
    window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}${cleanHash}`);
  } catch { /* history replace unavailable */ }

  let expectedState: string | null = null;
  try {
    expectedState = sessionStorage.getItem(OAUTH_STATE_KEY);
    sessionStorage.removeItem(OAUTH_STATE_KEY);
  } catch { /* storage unavailable */ }

  if (!expectedState || !state || expectedState !== state) {
    return {
      ok: false,
      error: tr("支付宝 OAuth state 校验失败，请重新发起授权登录", "Alipay OAuth state verification failed; please sign in again"),
    };
  }
  if (okParam !== "1") {
    return {
      ok: false,
      error: reason || tr("支付宝授权未成功，请稍后重试", "Alipay authorization failed; please try again"),
    };
  }
  if (!userId && !accountId) {
    return {
      ok: false,
      error: tr("支付宝授权回调缺少用户信息", "Alipay OAuth callback is missing user identity"),
    };
  }
  const resolvedId = userId || accountId;
  const resolvedAccount = accountId || (resolvedId.startsWith("alipay:") ? resolvedId : `alipay:${resolvedId}`);
  const creditScore = creditParam && /^\d+$/.test(creditParam) ? Number(creditParam) : undefined;
  const session: AlipaySession = {
    userId: resolvedId,
    nickName: nickName || resolvedAccount,
    alipayAccount: resolvedAccount,
    verified: verifiedParam === "1" || verifiedParam === "true",
    ...(creditScore !== undefined && { creditScore }),
    persona: personaFromRole(role),
    loggedInAt: Date.now(),
  };
  setAlipaySession(session);
  return { ok: true, session };
}

function pendingCheckoutKey(req: Pick<AlipayCheckoutRequest, "kind" | "amountFen" | "subject">): string {
  return `${PENDING_CHECKOUT_PREFIX}${req.kind}:${Number(req.amountFen)}:${req.subject}`;
}

export function savePendingCheckout(
  req: Pick<AlipayCheckoutRequest, "kind" | "amountFen" | "subject">,
  checkout: Partial<AlipayCheckoutResponse>,
): void {
  if (!checkout?.outTradeNo || typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(pendingCheckoutKey(req), JSON.stringify({ ...checkout, savedAt: Date.now() }));
  } catch { /* storage unavailable */ }
}

export function loadPendingCheckout(
  req: Pick<AlipayCheckoutRequest, "kind" | "amountFen" | "subject">,
): Partial<AlipayCheckoutResponse> | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(pendingCheckoutKey(req));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed?.outTradeNo || (parsed.savedAt && Date.now() - Number(parsed.savedAt) > 30 * 60_000)) {
      sessionStorage.removeItem(pendingCheckoutKey(req));
      return null;
    }
    return parsed as Partial<AlipayCheckoutResponse>;
  } catch {
    return null;
  }
}

export function clearPendingCheckout(
  req: Pick<AlipayCheckoutRequest, "kind" | "amountFen" | "subject">,
): void {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.removeItem(pendingCheckoutKey(req));
  } catch { /* storage unavailable */ }
}

export function saveOrderToken(orderId: string | bigint, token?: string | null): void {
  const id = String(orderId ?? "").trim();
  const val = String(token ?? "").trim();
  if (!id || !val) return;
  try { sessionStorage.setItem(`${ORDER_TOKEN_PREFIX}${id}`, val); } catch { /* ignore */ }
  try { localStorage.setItem(`${ORDER_TOKEN_PREFIX}${id}`, val); } catch { /* ignore */ }
}

export function getOrderToken(orderId: string | bigint): string | null {
  const id = String(orderId ?? "").trim();
  if (!id) return null;
  try {
    const s = sessionStorage.getItem(`${ORDER_TOKEN_PREFIX}${id}`);
    if (s) return s;
  } catch { /* ignore */ }
  try {
    return localStorage.getItem(`${ORDER_TOKEN_PREFIX}${id}`);
  } catch {
    return null;
  }
}

export type PendingPayoutRecord = {
  txHash: string;
  payeeAccount: string;
  status?: string;
  pending?: boolean;
  savedAt: number;
};

export function savePendingPayout(address: string, record: Omit<PendingPayoutRecord, "savedAt">): void {
  const addr = String(address || "").trim().toLowerCase();
  if (!addr || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(`${PENDING_PAYOUT_PREFIX}${addr}`, JSON.stringify({ ...record, savedAt: Date.now() }));
  } catch { /* storage unavailable */ }
}

export function loadPendingPayout(address: string): PendingPayoutRecord | null {
  const addr = String(address || "").trim().toLowerCase();
  if (!addr || typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(`${PENDING_PAYOUT_PREFIX}${addr}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed?.txHash && parsed?.payeeAccount ? (parsed as PendingPayoutRecord) : null;
  } catch {
    return null;
  }
}

export function clearPendingPayout(address: string): void {
  const addr = String(address || "").trim().toLowerCase();
  if (!addr || typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(`${PENDING_PAYOUT_PREFIX}${addr}`);
  } catch { /* storage unavailable */ }
}

export function useAlipaySession() {
  return useSyncExternalStore(
    fn => { sessionSubs.add(fn); return () => { sessionSubs.delete(fn); }; },
    () => currentSession,
  );
}

export function personaFromRole(role: string): AlipayPersonaKey {
  if (role === "creator" || role === "provider") return "creator";
  if (role === "impostor") return "impostor";
  return "buyer";
}

let payoutId = (() => {
  try { return localStorage.getItem(PAYOUT_KEY) || "creator-demo@alipay.sandbox"; }
  catch { return "creator-demo@alipay.sandbox"; }
})();
const payoutSubs = new Set<() => void>();

export function getSellerAlipayId() {
  return payoutId;
}

export function setSellerAlipayId(value: string) {
  payoutId = value.trim();
  try { localStorage.setItem(PAYOUT_KEY, payoutId); } catch { /* ignore */ }
  payoutSubs.forEach(fn => fn());
}

export function useSellerAlipayId() {
  return useSyncExternalStore(
    fn => { payoutSubs.add(fn); return () => { payoutSubs.delete(fn); }; },
    () => payoutId,
  );
}

// ─────────────── Pure-TS ISO/IEC 18004 QR Code Matrix (Versions 1–10, Byte Mode, EC Level L) ───────────────

type VersionSpec = { v: number; maxBytes: number; blocks: [number, number, number][]; align: number[] };
// [count, dataCodewords, ecCodewordsPerBlock]
const VERSIONS: VersionSpec[] = [
  { v: 1, maxBytes: 17, blocks: [[1, 19, 7]], align: [] },
  { v: 2, maxBytes: 32, blocks: [[1, 34, 10]], align: [6, 18] },
  { v: 3, maxBytes: 53, blocks: [[1, 55, 15]], align: [6, 22] },
  { v: 4, maxBytes: 78, blocks: [[1, 80, 20]], align: [6, 26] },
  { v: 5, maxBytes: 106, blocks: [[1, 108, 26]], align: [6, 30] },
  { v: 6, maxBytes: 134, blocks: [[2, 68, 18]], align: [6, 34] },
  { v: 7, maxBytes: 154, blocks: [[2, 78, 20]], align: [6, 22, 38] },
  { v: 8, maxBytes: 192, blocks: [[2, 97, 24]], align: [6, 24, 42] },
  { v: 9, maxBytes: 230, blocks: [[2, 116, 30]], align: [6, 26, 46] },
  { v: 10, maxBytes: 271, blocks: [[2, 68, 18], [2, 69, 18]], align: [6, 28, 50] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a: number, b: number) {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    for (let j = 0; j < ecCount; j++) res[j] ^= gfMul(gen[j + 1], factor);
  }
  return res;
}

function bchFormatInfo(mask: number): number {
  const data = (0b01 << 3) | mask; // EC Level L = 01
  let d = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((d >> i) & 1) d ^= 0x537 << (i - 10);
  }
  return (((data << 10) | d) ^ 0x5412) & 0x7fff;
}

function bchVersionInfo(version: number): number {
  let d = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((d >> i) & 1) d ^= 0x1f25 << (i - 12);
  }
  return ((version << 12) | d) & 0x3ffff;
}

export function encodeQrMatrix(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > 271) return null;
  const spec = VERSIONS.find(s => bytes.length <= s.maxBytes)!;
  const v = spec.v;
  const size = 17 + 4 * v;

  // Build data bit stream (Byte mode 0100)
  const totalData = spec.blocks.reduce((sum, [cnt, dc]) => sum + cnt * dc, 0);
  const bits: number[] = [];
  const push = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  push(0b0100, 4);
  push(bytes.length, v >= 10 ? 16 : 8);
  for (const b of bytes) push(b, 8);
  const capBits = totalData * 8;
  for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  let padIdx = 0;
  while (bits.length < capBits) {
    push(padIdx++ % 2 === 0 ? 0xec : 0x11, 8);
  }
  const dataCW = new Uint8Array(totalData);
  for (let i = 0; i < totalData; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b];
    dataCW[i] = byte;
  }

  // Split into RS blocks & interleave
  const dBlocks: Uint8Array[] = [];
  const eBlocks: Uint8Array[] = [];
  let off = 0;
  for (const [cnt, dc, ec] of spec.blocks) {
    for (let i = 0; i < cnt; i++) {
      const blk = dataCW.slice(off, off + dc);
      off += dc;
      dBlocks.push(blk);
      eBlocks.push(rsRemainder(blk, ec));
    }
  }
  const codewords: number[] = [];
  const maxD = Math.max(...dBlocks.map(b => b.length));
  for (let i = 0; i < maxD; i++) for (const b of dBlocks) if (i < b.length) codewords.push(b[i]);
  const maxE = Math.max(...eBlocks.map(b => b.length));
  for (let i = 0; i < maxE; i++) for (const b of eBlocks) if (i < b.length) codewords.push(b[i]);

  // Place function patterns
  const grid: number[][] = Array.from({ length: size }, () => Array(size).fill(-1));
  const fn: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const setFn = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      grid[r][c] = dark ? 1 : 0;
      fn[r][c] = true;
    }
  };
  const finder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dark = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 && (
          dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
        );
        setFn(r0 + dr, c0 + dc, dark);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);

  // Alignment patterns
  for (const r of spec.align) {
    for (const c of spec.align) {
      if (fn[r][c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }
  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    if (!fn[6][i]) setFn(6, i, i % 2 === 0);
    if (!fn[i][6]) setFn(i, 6, i % 2 === 0);
  }
  // Dark module + reserve format info
  setFn(size - 8, 8, true);
  for (let i = 0; i < 9; i++) {
    if (!fn[8][i]) setFn(8, i, false);
    if (!fn[i][8]) setFn(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!fn[8][size - 1 - i]) setFn(8, size - 1 - i, false);
    if (!fn[size - 1 - i][8]) setFn(size - 1 - i, 8, false);
  }
  // Version info (v >= 7)
  if (v >= 7) {
    const vi = bchVersionInfo(v);
    for (let i = 0; i < 18; i++) {
      const dark = ((vi >> i) & 1) === 1;
      const a = Math.floor(i / 3), b = i % 3;
      setFn(a, size - 11 + b, dark);
      setFn(size - 11 + b, a, dark);
    }
  }

  // Place data bits in zig-zag
  const allBits: number[] = [];
  for (const cw of codewords) for (let b = 7; b >= 0; b--) allBits.push((cw >> b) & 1);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0;
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!fn[r][c]) {
          grid[r][c] = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
        }
      }
    }
  }

  // Choose lowest-penalty mask
  const maskFns: ((r: number, c: number) => boolean)[] = [
    (r, c) => (r + c) % 2 === 0,
    r => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];
  let bestGrid = grid;
  let bestPenalty = Infinity;
  for (let m = 0; m < 8; m++) {
    const candidate = grid.map((row, r) => row.map((val, c) => (fn[r][c] ? val : val ^ (maskFns[m](r, c) ? 1 : 0))));
    const fmt = bchFormatInfo(m);
    for (let i = 0; i < 15; i++) {
      const bit = (fmt >> i) & 1;
      if (i < 6) candidate[i][8] = bit;
      else if (i === 6) candidate[7][8] = bit;
      else if (i === 7) candidate[8][8] = bit;
      else if (i === 8) candidate[8][7] = bit;
      else candidate[8][14 - i] = bit;

      if (i < 8) candidate[8][size - 1 - i] = bit;
      else candidate[size - 15 + i][8] = bit;
    }
    let pen = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (candidate[r][c] === candidate[r][c - 1]) run++;
        else { if (run >= 5) pen += run - 2; run = 1; }
      }
      if (run >= 5) pen += run - 2;
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (candidate[r][c] === candidate[r - 1][c]) run++;
        else { if (run >= 5) pen += run - 2; run = 1; }
      }
      if (run >= 5) pen += run - 2;
    }
    if (pen < bestPenalty) {
      bestPenalty = pen;
      bestGrid = candidate;
    }
  }
  return bestGrid.map(row => row.map(cell => cell === 1));
}

export function qrSvgPath(matrix: boolean[][], quiet = 2): { size: number; d: string } {
  const n = matrix.length;
  const parts: string[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  return { size: n + quiet * 2, d: parts.join("") };
}
