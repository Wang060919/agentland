import {
  CNY_ASSET,
  LEDGER_ID,
  ZERO_ACCOUNT,
  ZERO_HASH,
  hashPayload,
  isAccountId,
  sameAccount,
  sha256Hex,
} from "@ledger/crypto.mjs";
import { ASSET_TYPES, ORDER_STATUS, PRICING_MODELS } from "@ledger/types.mjs";
import { GATEWAY_URL } from "./config";
import { getLang, tr } from "./i18n";

export type Address = string;
export type Hex = `0x${string}`;

export {
  ASSET_TYPES,
  CNY_ASSET,
  ORDER_STATUS,
  PRICING_MODELS,
  ZERO_ACCOUNT,
  ZERO_HASH,
  hashPayload,
  isAccountId,
  sameAccount,
  sha256Hex,
};

export const NATIVE = CNY_ASSET;
export type OrderStatus = (typeof ORDER_STATUS)[number];

export const isZeroAccount = (v?: string | null): boolean =>
  !v || v.trim().toLowerCase() === ZERO_ACCOUNT || /^0x0{40}$/i.test(v.trim());

export const isZeroHash = (v?: string | null): boolean => !v || /^0x0{64}$/i.test(v.trim());

// ─────────────── wire serialization (BigInt over JSON) ───────────────

export function encodeWire(value: unknown): unknown {
  if (typeof value === "bigint") return { __bigint: value.toString() };
  if (Array.isArray(value)) return value.map(encodeWire);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeWire(v);
    return out;
  }
  return value;
}

export function decodeWire(value: unknown): any {
  if (Array.isArray(value)) return value.map(decodeWire);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (Object.keys(obj).length === 1 && typeof obj.__bigint === "string") return BigInt(obj.__bigint);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) out[k] = decodeWire(v);
    return out;
  }
  return value;
}

// ─────────────── gateway & ledger types ───────────────

/** What the gateway tells buyers about a model the platform hosts for its seller (never where its files are). */
export type CloudModelInfo = {
  engine: "llama" | "python";
  kind: "gguf" | "package";
  bytes: number;
  name?: string | null;
  nameEn?: string | null;
  architecture?: string;
  sizeLabel?: string | null;
  parameters?: number;
  quantization?: string | null;
  contextLength?: number | null;
  task?: string;
  metering?: "call" | "verified-rep";
  unit?: string | null;
  unitEn?: string | null;
  license?: string | null;
  example?: Record<string, unknown> | null;
  state: "cold" | "starting" | "ready";
  coldStartMs?: number | null;
};

export type CatalogItem = {
  id: string;
  name: string;
  nameEn?: string;
  description?: string;
  descriptionEn?: string;
  unit?: string;
  provider?: string;
  access?: string;
  ledgerListingId: string | null;
  /** the picture the gateway made for a seller's skill (exchange/gateway/listing-art.mjs): a path on the gateway */
  art?: string;
  assetType?: (typeof ASSET_TYPES)[number];
  pricingModel?: (typeof PRICING_MODELS)[number];
  price?: string;
  settleAsset?: Address;
  stake?: string;
  fingerprint?: Hex;
  providerAgentId?: string;
  active?: boolean;
  alipay?: { priceFen: number; stakeFen?: number };
  disclosure?: { lines: { label: { zh: string; en: string }; value: { zh: string; en: string } }[] } | null;
  reputation?: { totalSold: string; challengesLost: string; qualityScoreBps: number } | null;
  /** set for listings hosted by the gateway: a data pack, or a skill pack run by a hosted agent (a task, not a call) */
  custom?: {
    kind: "text" | "weights" | "agent" | "endpoint" | "node" | "cloud";
    references?: number;
    scripts?: number;
    defaultUnits?: number;
    protocol?: "openai" | "json";
    /** a computer sold by the minute: a bare environment (the buyer's code) or one with coding agents in it (the buyer's task) */
    env?: "bare" | "agent";
    /** a model the seller uploaded to the model cloud: its id is the upload's SHA-256, which is also the registered fingerprint */
    modelId?: string;
    model?: CloudModelInfo;
    /** a compute node on the seller's own machine */
    nodeId?: string;
    online?: boolean;
    /** the jobs this listing takes (a model listing only takes chat calls, a compute listing only scripts and agents) */
    jobs?: string[];
    node?: {
      runtime: string;
      isolation: string;
      platform: string;
      cpus: number | null;
      memoryMb: number | null;
      jobKinds: string[];
      harnesses: Record<string, { label: string; protocol: string; verified: boolean }>;
      sellerModel: string | null;
    } | null;
  };
};

export type HealthStatus = {
  ok?: boolean;
  exchange: string;
  ledgerId?: string;
  rail?: "alipay";
  currency?: "CNY";
  hostingExecutor?: string | null;
  intake?: { ai: boolean } | null;
  art?: boolean;
  cloud?: { url: string } | null;
  alipay?: {
    mode: "mock" | "sandbox" | "aipay" | "dual";
    sandboxConfigured: boolean;
    aipayConfigured: boolean;
  };
};

export type Order = {
  listingId: bigint;
  buyerAgentId: bigint;
  providerAgentId: bigint;
  demandId: bigint;
  payer: Address;
  operator: Address;
  settleAsset: string;
  amount: bigint;
  units: number;
  unitsUsed: number;
  requestHash: Hex;
  outputHash: Hex;
  receiptDigest: Hex;
  createdAt: bigint;
  acceptBy: bigint;
  fulfillBy: bigint;
  reviewSeconds: bigint;
  reviewBy: bigint;
  status: number;
  orderId?: bigint;
};

export type LedgerEvent = {
  name: string;
  args: Record<string, any>;
  recordSeq: bigint;
  txHash: Hex;
  logIndex: number;
  timestamp?: number;
};

// ─────────────── HTTP ledger reads ───────────────

async function parseLedgerResponse<T = any>(res: Response): Promise<T> {
  const text = await res.text();
  let parsed: any = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
  if (!res.ok) {
    const code = parsed.code || parsed.error || `HTTP_${res.status}`;
    const msg = parsed.message || parsed.error || tr(`台账请求失败（${res.status}）`, `Ledger request failed (${res.status})`);
    const err: any = new Error(msg);
    err.code = code;
    err.errorName = code;
    err.status = res.status;
    throw err;
  }
  return decodeWire(parsed) as T;
}

export async function fetchHealth(): Promise<HealthStatus> {
  const res = await fetch(`${GATEWAY_URL}/health`);
  if (!res.ok) throw new Error(tr(`网关不可用（${res.status}）`, `Gateway unavailable (${res.status})`));
  return res.json();
}

export async function fetchCatalog(): Promise<{ exchange: string; ledgerId?: string; listings: CatalogItem[] }> {
  const res = await fetch(`${GATEWAY_URL}/listings`);
  if (!res.ok) throw new Error(tr(`网关不可用（${res.status}）`, `Gateway unavailable (${res.status})`));
  return res.json();
}

let cachedExchange: string | null = null;
export async function getExchange(): Promise<string> {
  if (cachedExchange) return cachedExchange;
  try {
    const h = await fetchHealth();
    cachedExchange = h.ledgerId || h.exchange || LEDGER_ID;
    return cachedExchange;
  } catch {
    return LEDGER_ID;
  }
}

export async function read<T = any>(functionName: string, args: unknown[] = []): Promise<T> {
  const res = await fetch(`${GATEWAY_URL}/ledger/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fn: functionName, args: encodeWire(args) }),
  });
  return (await parseLedgerResponse<{ result: T }>(res)).result;
}

export async function landRead<T = any>(functionName: string, args: unknown[] = []): Promise<T> {
  const res = await fetch(`${GATEWAY_URL}/ledger/land/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ fn: functionName, args: encodeWire(args) }),
  });
  return (await parseLedgerResponse<{ result: T }>(res)).result;
}

export async function balanceOf(address: string): Promise<bigint> {
  if (!isAccountId(address)) return 0n;
  const res = await fetch(`${GATEWAY_URL}/ledger/balance/${encodeURIComponent(address)}`);
  const data = await parseLedgerResponse<{ balance: bigint }>(res);
  return BigInt(data?.balance ?? 0);
}

/** What an account holds in CNY micro-yuan (`token`; `reserve` is always 0n on the native ledger). */
export async function balancesOf(address: string, _token?: string | null): Promise<{ reserve: bigint; token: bigint }> {
  return { reserve: 0n, token: await balanceOf(address) };
}

export async function ownerOfAgent(agentId: bigint | string | number): Promise<string | null> {
  const id = String(agentId);
  if (!/^\d+$/.test(id)) return null;
  const res = await fetch(`${GATEWAY_URL}/ledger/owner/${encodeURIComponent(id)}`);
  const data = await parseLedgerResponse<{ owner: string | null }>(res);
  return isZeroAccount(data?.owner) ? null : data.owner;
}

const BIGINT_EVENT_ARGS = new Set([
  "orderId",
  "listingId",
  "buyerAgentId",
  "providerAgentId",
  "demandId",
  "amount",
  "price",
  "stake",
  "totalLimit",
  "perOrderLimit",
  "dailyLimit",
  "validUntil",
  "providerAmount",
  "collaboratorAmount",
  "platformAmount",
  "slashedStake",
  "refund",
  "maxPrice",
  "paid",
  "ask",
  "ref",
  "fee",
]);

function normalizeEventArgs(raw: Record<string, any> | undefined): Record<string, any> {
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (BIGINT_EVENT_ARGS.has(k) && v !== undefined && v !== null && typeof v !== "bigint" && /^-?\d+$/.test(String(v))) {
      out[k] = BigInt(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export async function getEvents(fromSeq: bigint | number = 0, scope?: "exchange" | "land"): Promise<LedgerEvent[]> {
  const q = new URLSearchParams({ fromSeq: String(fromSeq ?? 0) });
  if (scope) q.set("scope", scope);
  const res = await fetch(`${GATEWAY_URL}/ledger/events?${q}`);
  const data = await parseLedgerResponse<{ events?: any[] }>(res);
  const list = Array.isArray(data?.events) ? data.events : [];
  return list.map((e: any) => ({
    name: String(e.eventName ?? e.name ?? ""),
    args: normalizeEventArgs(e.args),
    recordSeq: BigInt(e.seq ?? e.recordSeq ?? 0),
    txHash: (e.txHash || ZERO_HASH) as Hex,
    logIndex: Number(e.seq ?? e.logIndex ?? 0),
    timestamp: e.timestamp !== undefined ? Number(e.timestamp) : undefined,
  }));
}

// ─────────────── formatting ───────────────

export const FEN_SCALE = 10_000n;
export const fenToUnits = (fen: number | bigint) => BigInt(fen) * FEN_SCALE;
export const unitsToFen = (units: bigint | string | number) => Math.round(Number(BigInt(units)) / Number(FEN_SCALE));
export const formatCnyFen = (fen: number | bigint) => `¥${(Number(fen) / 100).toFixed(2)}`;

export function assetMeta(_settleAsset?: string) {
  return { symbol: "RMB", decimals: 6 };
}

export function formatUnits(value: bigint | string | number | undefined, decimals = 6, minFrac = 0) {
  if (value === undefined || value === null) return "—";
  const v = BigInt(value);
  const sign = v < 0n ? "-" : "";
  const abs = v < 0n ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  let frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  if (minFrac > 0 && frac.length < minFrac) frac = frac.padEnd(minFrac, "0");
  if (frac.length > 6) frac = frac.slice(0, 6);
  return `${sign}${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

export function formatAmount(value: bigint | string | number | undefined, _settleAsset?: string, withSymbol = true) {
  if (value === undefined || value === null) return "—";
  const text = formatUnits(value, 6, 2);
  return withSymbol ? `¥${text}` : text;
}

export function parseAmount(text: string, settleAsset?: string): bigint {
  const { decimals } = assetMeta(settleAsset);
  const clean = text.trim().replace(/^[¥￥\s]+/, "").replace(/,/g, "");
  const [w, f = ""] = clean.split(".");
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

const UNIT: Record<string, [string, string]> = {
  PerCall: ["次", "call"],
  License: ["买断", "license"],
  PerMinute: ["分钟", "min"],
  Escrow: ["单", "task"],
  call: ["次", "call"],
  minute: ["分钟", "min"],
  license: ["买断", "license"],
  step: ["步", "step"],
  query: ["次查询", "query"],
  quote: ["份报价", "quote"],
  "verified-rep": ["有效动作", "verified action"],
};
const ASSET: Record<string, [string, string]> = {
  Skill: ["技能", "Skill"],
  Model: ["模型", "Model"],
  Compute: ["算力", "Compute"],
  Data: ["数据", "Data"],
  Physical: ["物理AI", "Physical AI"],
};
const STATUS: Record<OrderStatus, [string, string]> = {
  Funded: ["已付款", "Funded"],
  Accepted: ["已接单", "Accepted"],
  Rejected: ["已拒单·退款", "Rejected · refunded"],
  Delivered: ["已交付·待验收", "Delivered · in review"],
  Settled: ["已结算", "Settled"],
  Refunded: ["已退款", "Refunded"],
  Challenged: ["挑战中", "Challenged"],
  Slashed: ["作假·已罚没", "Fraud · slashed"],
};
const PRICING: Record<string, [string, string]> = {
  PerCall: ["按次", "Per call"],
  License: ["买断", "One-time license"],
  PerMinute: ["按分钟（用多少付多少）", "Per minute (pay for what you use)"],
  Escrow: ["托管任务", "Escrowed task"],
};
const lab = (m: Record<string, [string, string]>, k?: string) => (k && m[k] ? tr(m[k][0], m[k][1]) : k ?? "");
export const unitLabel = (k?: string) => lab(UNIT, k) || tr("次", "call");
/** The unit a listing is sold in: the catalog's own unit when it has one (hosted agents sell steps), else the registered pricing model. */
export const unitOf = (c?: { unit?: string; pricingModel?: string } | null) => unitLabel(c?.unit && UNIT[c.unit] ? c.unit : c?.pricingModel);
export const assetLabel = (k?: string) => lab(ASSET, k);
export const statusLabel = (k: OrderStatus) => lab(STATUS, k);
export const pricingLabel = (k?: string) => lab(PRICING, k);
const BILLING: Record<string, [string, string]> = {
  step: ["按步（用多少付多少）", "Per step (pay for what you use)"],
  query: ["按次查询", "Per query"],
  "verified-rep": ["按有效动作", "Per verified action"],
};
/** How a listing is billed. Steps, queries and actions all settle per unit in the ledger; buyers should see the real unit. */
export const billingLabel = (c?: { unit?: string; pricingModel?: string } | null) =>
  lab(BILLING, c?.unit && BILLING[c.unit] ? c.unit : undefined) || pricingLabel(c?.pricingModel);
/** Listing name / description in the current language. */
export const lname = (l?: { name?: string; nameEn?: string } | null) => (l ? (getLang() === "en" ? l.nameEn || l.name : l.name) ?? "" : "");
export const ldesc = (l?: { description?: string; descriptionEn?: string } | null) => (l ? (getLang() === "en" ? l.descriptionEn || l.description : l.description) ?? "" : "");

export const short = (hex?: string, head = 6, tail = 4) => (hex ? `${hex.slice(0, head)}…${hex.slice(-tail)}` : "—");

export function timeAgo(ts?: number) {
  if (!ts) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  if (s < 60) return tr(`${s} 秒前`, `${s}s ago`);
  if (s < 3600) return tr(`${Math.floor(s / 60)} 分钟前`, `${Math.floor(s / 60)}m ago`);
  if (s < 86400) return tr(`${Math.floor(s / 3600)} 小时前`, `${Math.floor(s / 3600)}h ago`);
  return tr(`${Math.floor(s / 86400)} 天前`, `${Math.floor(s / 86400)}d ago`);
}
export const clock = (ms: number) => new Date(ms).toLocaleTimeString(getLang() === "en" ? "en-GB" : "zh-CN", { hour12: false });
export const dateTime = (ms: number) => new Date(ms).toLocaleString(getLang() === "en" ? "en-GB" : "zh-CN", { hour12: false });
