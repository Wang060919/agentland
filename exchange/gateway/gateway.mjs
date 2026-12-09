// AgentLand capability gateway · Alipay Escrow & Office Ledger.
//
//   POST /invoke/:listingId   { buyerAgentId, input, units?, nonce? }
//     ├─ no payment header → 402 Payment Required + CNY quote (with Alipay HTTP 402 / checkout details)
//     └─ Payment-Proof / X-Alipay-Trade / X-Payment-Order
//          → order must be Funded/Accepted for THIS listing, buyer, request and units
//          → run the provider once per order (idempotent)
//          → sign an Ed25519 receipt (exchange/trust/receipt.mjs) and record delivery in the ledger
//          → provider failure ⇒ rejectOrder + automatic Alipay refund, budget restored
//   GET  /listings            catalog merged with ledger price / stake / reputation
//   GET  /listings/:id/art    the picture made for a skill a seller listed (exchange/gateway/listing-art.mjs)
//   POST /listings/:id/ask    ask the shop's reception agent before buying (free; exchange/gateway/reception.mjs)
//   GET|POST /listings/:id/reception   what that reception knows; its seller signs the notes
//   POST /listings/register   add a listing its owner just published in the ledger
//                             (hosted agent · data pack · the seller's own server: a model, compute or physical-AI endpoint ·
//                              a model the seller uploaded to the model cloud, which runs it for them)
//   /ledger/*                 tamper-evident Ed25519 + SHA-256 Alipay Escrow & Office Ledger HTTP API
//
// Hosted agents (a seller's skill pack run by an agent on this side) are tasks, not calls:
//   POST /invoke/:listingId + payment → 202 { task }    the agent starts working
//   GET  /tasks/:orderId                        public status and step log (no content)
//   POST /tasks/:orderId/result { signature }   the buyer collects result + receipt
//   POST /tasks/:orderId/cancel { signature }   stop it; the order is rejected and refunded
// `units` is the step budget the buyer escrows; only the steps used are charged.
//   GET  /health
//
// Agents that live somewhere else connect in one sentence, "read <gateway>/skill.md and follow it" (exchange/gateway/connect.mjs):
//   GET  /connect             Alipay rail, ledgerId, gateway and site, for the zero-dep client
//   GET  /skill.md            instructions written for an agent (?lang=zh)
//   GET  /sdk/<file>          the client: command line + MCP server (agent/sdk/agentland.mjs)
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import { isNoSuchListing } from "./ledger-adapter.mjs";
import { baseUrl, connectInfo, sdkFile, skillDoc } from "./connect.mjs";
import { createNodeHub, isNodeId } from "./nodes.mjs";
import { receptionMessage } from "./reception.mjs";
import { ENVIRONMENTS, findOffer, listingJobs, offersFor, parseWeightsLicense } from "./offers.mjs";
import { listingDescriptions } from "./listing-text.mjs";
import { createLedgerRouteHandler } from "../ledger/client.mjs";
import { CNY_ASSET, LEDGER_ID, ZERO_ACCOUNT, isAccountId, normalizeAccountId, sameAccount, sha256Hex, verifyMessage } from "../ledger/crypto.mjs";
import { ASSET_TYPES, ORDER_STATUS, PRICING_MODELS } from "../ledger/types.mjs";
import { LIMITS as HOSTED_LIMITS, packFingerprint, validatePack } from "../providers/hosted-agent.mjs";
import { prepareJobFiles } from "../providers/documents.mjs";
import { SANDBOX_LIMITS } from "../compute/sandbox.mjs";
import { alipayAccountAuthMessage, budgetCreditAuthMessage, buildReceipt, endpointAuthMessage, nodeAuthMessage, payoutAuthMessage, receiptDomain, requestHashFor, serializeReceipt, signReceipt, taskAuthMessage } from "../trust/receipt.mjs";

export const FULFILLMENT_SECONDS = 600;
export const REVIEW_SECONDS = 120;

/** requestHash binds the paid order to exactly this call. `nonce` lets an agent repeat a question. */
export { requestHashFor };

/**
 * @param {object} deps
 * @param {Array}  deps.listings   catalog entries (exchange/listings.seed.json) with `ledgerListingId` and `provider`
 * @param {object} deps.chain      adapter from exchange/gateway/ledger-adapter.mjs
 * @param {Record<string, (input, ctx) => Promise<{result:any, unitsUsed?:number}>>} deps.providers
 * @param {Record<string, object>} deps.signers  Ed25519 accounts keyed by lowercase provider accountId
 * @param {{run: Function, available?: boolean}} [deps.runner]  hosted-agent runner (exchange/providers/hosted-agent.mjs)
 * @param {{start: Function, get: Function}} [deps.intake]  skill intake (exchange/providers/skill-intake.mjs): upload → pack + listing draft
 * @param {object} [deps.hosting]  Ed25519 account of this gateway's hosting executor: it serves and signs for any listing
 *                                  whose seller appointed it in the ledger (executorOf)
 * @param {string} [deps.stateFile] where seller-registered listings are kept across restarts
 * @param {object} [deps.connect]  what /connect and /skill.md tell other agents: siteUrl, publicUrl, sdkDir
 * @param {object} [deps.ledgerEngine] optional LedgerEngine to expose under /ledger/*
 * @param {boolean} [deps.allowDemoCredit] allow POST /ledger/demo-credit demo RMB top-up (local/mock mode only)
 * @param {object} [deps.art]      pictures for sellers' skills (exchange/gateway/listing-art.mjs createListingArt): made after
 *                                 registration, and for any older one still without a picture when /listings is read
 * @param {object} [deps.reception] the shops' reception agent (exchange/gateway/reception.mjs createReception)
 * @param {object} [deps.cloud]    the model cloud's client (cloud/client.mjs, handed in by stack/): models sellers upload,
 *                                 served by the platform. { publicUrl, model(id), claim(id, …), invoke(id, …) }
 * @param {object} [deps.alipay]   optional Alipay settlement rail from exchange/alipay/index.mjs (when omitted, gateway uses local settlement fallback)
 * @param {object} [deps.internalBuyer] optional internal escrow buyer for mirroring Payment-Proof / X-Alipay-Trade orders in the ledger
 */
/** A seller's endpoint must be a plain http(s) URL; private addresses only where the operator allows them (local dev). */
const PRIVATE_HOST = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.0\.0\.0|\[?::1\]?|\[?f[cd][0-9a-f]{2}:)/i;
export function checkEndpointUrl(raw, allowPrivate = false) {
  let url;
  try { url = new URL(String(raw ?? "")); } catch { return "not a URL"; }
  if (!/^https?:$/.test(url.protocol)) return "must be http or https";
  if (url.username || url.password) return "must not carry credentials";
  if (String(raw).length > 300) return "too long";
  if (!allowPrivate && (PRIVATE_HOST.test(url.hostname) || !url.hostname.includes("."))) return "private addresses are not allowed";
  return null;
}
const ENDPOINT_PROTOCOLS = ["openai", "json"];
/** The JSON a seller stored in the ledger next to a listing (name, description, and for a weights licence the hash of the deliverable). */
const metadataOf = ledgerListing => { try { const uri = String(ledgerListing.metadataURI ?? ""); return uri.startsWith("data:application/json,") ? JSON.parse(decodeURIComponent(uri.slice(22))) : {}; } catch { return {}; } };
const LISTING_SCHEMA = "agentland-gateway-listings/v1";

/** Seller-registered listings (skill packs, data, endpoints) outlive a gateway restart. Seed listings stay in the catalog argument. */
export function loadCustomListings(listings, stateFile) {
  const byId = new Map(listings.map(listing => [String(listing.id), listing]));
  const seedIds = new Set(byId.keys());
  if (stateFile && existsSync(stateFile)) {
    try {
      const saved = JSON.parse(readFileSync(stateFile, "utf8"));
      if (saved?.schema === LISTING_SCHEMA) {
        for (const entry of saved.listings ?? []) {
          if (!entry?.id || byId.has(String(entry.id))) continue;
          listings.push(entry);
          byId.set(String(entry.id), entry);
        }
      }
    } catch { /* a corrupt file is ignored; the seller can register again */ }
  }
  return { byId, seedIds };
}

export function saveCustomListings(listings, seedIds, stateFile) {
  if (!stateFile) return;
  const custom = listings.filter(listing => listing?.id && !seedIds.has(String(listing.id)));
  mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ schema: LISTING_SCHEMA, listings: custom })}\n`, { mode: 0o600 }); // may hold a seller's server token
  renameSync(tmp, stateFile);
}

const PUBLIC_REFUND_REASONS = new Set(["buyer_request", "cancel", "manual"]);

function tokenMatches(expected, provided) {
  if (typeof expected !== "string" || typeof provided !== "string" || !expected || !provided) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(provided, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

const hashTaskToken = token => createHash("sha256").update(String(token), "utf8").digest("hex");

function sanitizePaymentView(payment) {
  if (!payment || typeof payment !== "object") return payment;
  const { taskToken: _omitTok, taskTokenHash: _omitHash, extra, ...rest } = payment;
  if (!extra || typeof extra !== "object") return rest;
  const { taskToken: _eTok, taskTokenHash: _eHash, ...safeExtra } = extra;
  return { ...rest, extra: safeExtra };
}

export function createGateway({ listings, chain, ledgerEngine = null, allowDemoCredit = false, providers, signers, hosting = null, intake = null, runner = null, cloud = null, art = null, reception = null, alipay = null, internalBuyer = null, rateLimitPerMin = 60, allowPrivateEndpoints = false, stateFile = null, connect = {}, now = () => Date.now(), log = () => {} }) {
  const { byId, seedIds } = loadCustomListings(listings, stateFile);
  const completed = new Map();
  const completedHeaders = new Map();
  const paidHash = new Map(); // orderId → requestHash it was fulfilled for (a replay must present the same request)
  const tasks = new Map(); // orderId → hosted-agent task
  const startingTasks = new Map(); // orderId → Promise<void> serializing task startup against concurrent requests
  const mirroredOrders = new Map(); // synthetic orderId → order struct when internalBuyer is omitted
  let nextMirroredId = 900_001n;
  const tradeToOrder = new Map(); // outTradeNo → orderId
  const tradeLocks = new Map(); // outTradeNo → Promise<{ orderId } | { error }>
  const budgetCreditLocks = new Map(); // outTradeNo → Promise<[number, object]>
  const refundInFlight = new Set(); // orderId or trade:outTradeNo → in-progress refund mutex
  const scheduledSettlements = new Set(); // orderId → active releaseAfterReview schedule
  const orderAlipay = new Map(); // orderId → Alipay binding and buyer metadata
  const orderTokens = new Map(); // orderId → 48-hex secret token (never exposed on GET /tasks or GET /payments/alipay/orders)
  const issuedOrderTokens = new Set(); // orderId → whether initial POST /invoke/:id already returned taskToken
  const engine = ledgerEngine ?? chain?.engine ?? null;
  const ledgerRoutes = engine ? createLedgerRouteHandler(engine, { allowDemoCredit }) : null;
  const ledgerId = chain?.ledgerId ?? chain?.exchangeAddress ?? engine?.ledgerId ?? LEDGER_ID;
  const hostingAccountId = hosting?.accountId ?? hosting?.address ?? null;
  const isZeroAccount = addr => !addr || sameAccount(addr, ZERO_ACCOUNT);
  const buyerSigners = (...accounts) => [...new Set(accounts
    .filter(account => isAccountId(account) && !isZeroAccount(account))
    .map(normalizeAccountId))];
  const isSoloSellerListing = ledgerListing => Boolean(
    ledgerListing && (isZeroAccount(ledgerListing.collaborator) || sameAccount(ledgerListing.collaborator, ledgerListing.provider)),
  );
  const computeOrderSplitFen = (chargedFen, soloSeller = false) => {
    const total = Math.max(0, Number(chargedFen || 0));
    const platformFen = Math.floor((total * 500) / 10_000);
    const collaboratorFen = soloSeller ? 0 : Math.floor((total * 500) / 10_000);
    const providerFen = total - collaboratorFen - platformFen;
    return { providerFen, collaboratorFen, platformFen };
  };
  const safeCall = async (fn, fallback = null) => {
    try { return await fn(); }
    catch (error) { return typeof fallback === "function" ? fallback(error) : fallback; }
  };
  async function agentOwnerOf(agentId) {
    if (agentId === undefined || agentId === null || !/^\d+$/.test(String(agentId))) return null;
    const id = BigInt(agentId);
    if (typeof chain.getAgentOwner === "function") return safeCall(() => chain.getAgentOwner(id), null);
    if (typeof chain.ownerOf === "function") return safeCall(() => chain.ownerOf(id), null);
    return null;
  }
  function claimOrderToken(orderId) {
    const key = String(orderId);
    const token = orderTokens.get(key);
    if (!token || issuedOrderTokens.has(key)) return null;
    issuedOrderTokens.add(key);
    return token;
  }
  const toFen = unitsBig => {
    const n = BigInt(unitsBig);
    return n <= 0n ? 0 : Number((n + 9_999n) / 10_000n);
  };
  const isAgent = listing => listing.custom?.kind === "agent";
  const isNode = listing => listing.custom?.kind === "node";
  const isCloud = listing => listing.custom?.kind === "cloud";
  /** A model on the cloud may be billed per verified action it counts (a rep…); otherwise one unit per call. */
  const perAction = listing => listing.unit === "verified-rep";
  // orders that are worked on in the background (202 → poll → collect): hosted agents and the seller's own nodes
  const isTask = listing => isAgent(listing) || isNode(listing);
  const DEFAULT_STEPS = 8;
  const inFlight = new Map();
  const hits = new Map();
  const domain = receiptDomain({ ledgerId });
  // sellers' own machines (compute nodes) connect out to this hub and pull the orders of their listings
  const nodeHub = createNodeHub({ chain: { ...chain, ledgerId }, now, log });

  /**
   * The ledger record behind a catalog entry. The ledger is the authority: a seller's entry is only good
   * while its ledger listing points back at it. `gone` means it does not — there is no such listing in
   * this ledger, or the number belongs to somebody else's (the entry was saved while the gateway was on
   * another ledger). Serving it would take a buyer's money for one listing and deliver another.
   */
  async function ledgerRecord(listing) {
    if (!listing.ledgerListingId) return { ledgerListing: null, gone: false };
    const own = !seedIds.has(String(listing.id));
    try {
      const ledgerListing = await chain.getListing(BigInt(listing.ledgerListingId));
      const gone = own && ledgerListing.callbackURI !== `custom://${listing.id}`;
      return { ledgerListing: gone ? null : ledgerListing, gone };
    } catch (error) {
      return { ledgerListing: null, gone: own && isNoSuchListing(error), error };
    }
  }
  /** Why a node-backed order cannot run, or null. */
  function nodeProblem(listing, ledgerListing, input) {
    const { nodeId } = listing.custom, jobs = listingJobs(listing, ASSET_TYPES[Number(ledgerListing.assetType)]);
    if (!nodeHub.online(nodeId)) return { code: "node_offline", message: "the seller's node is offline" };
    if (!nodeHub.serves(nodeId, ledgerListing.provider)) return { code: "node_offline", message: "the node no longer works for this seller" };
    if (!jobs.includes(input?.kind)) return { code: "job_not_offered", message: `this listing takes ${jobs.join(" or ")} jobs (input.kind), not ${JSON.stringify(input?.kind ?? null)}` };
    return null;
  }

  /**
   * Who serves this listing here: the seller's own key when this gateway holds it (the demo sellers),
   * otherwise the hosting executor — but only if the seller appointed it in the ledger for this listing.
   */
  async function signerFor(ledgerListingId, ledgerListing) {
    const own = signers[ledgerListing.provider.toLowerCase()];
    if (own) return own;
    if (!hosting || !hostingAccountId || !chain.getExecutor) return null;
    const executor = await chain.getExecutor(BigInt(ledgerListingId)).catch(() => null);
    return executor && sameAccount(executor, hostingAccountId) ? hosting : null;
  }

  const isAlipayFulfillmentReady = payment => {
    if (!payment) return true;
    if (payment.fulfillStatus === "PENDING_CONFIRM") return false;
    if (payment.channel === "aipay" && payment.fulfillStatus !== "FULFILLED") return false;
    return true;
  };

  const isSettlementComplete = receipt => Boolean(receipt && !receipt.error && receipt.ok !== false && receipt.finalized !== false);

  async function finalizePendingSettlement(orderId, settleOpts) {
    const settlement = await safeCall(() => settleAlipayOrder(orderId, { ...settleOpts, finalize: true }), null);
    if (!alipay || isSettlementComplete(settlement)) {
      await safeCall(() => alipay?.clearPendingSettlement?.(String(orderId)), null);
    }
    return settlement;
  }

  /** The buyer already has the delivery. Release the escrow when the review window closes, so their wallet is not asked to sign again. */
  function releaseAfterReview(orderId, signer, settleOpts = null, initialDelayMs = null) {
    if (!chain.settleAfterReview || !signer) return;
    const key = String(orderId);
    if (scheduledSettlements.has(key)) return;
    scheduledSettlements.add(key);
    alipay?.savePendingSettlement?.(key, { orderId: key, ...(settleOpts ?? {}), scheduledAt: now() })?.catch?.(() => {});
    const finalizeIfReady = async () => {
      try {
        const payment = alipay?.getOrderPayment ? await safeCall(() => alipay.getOrderPayment(key), null) : null;
        if (isAlipayFulfillmentReady(payment)) await finalizePendingSettlement(orderId, settleOpts);
      } finally {
        scheduledSettlements.delete(key);
      }
    };
    const attempt = (left) => {
      const delayMs = left === 3
        ? (initialDelayMs !== null ? Math.max(0, initialDelayMs) : (REVIEW_SECONDS + 8) * 1000)
        : 15_000;
      const timer = setTimeout(async () => {
        try {
          await chain.settleAfterReview(BigInt(orderId), signer);
          await finalizeIfReady();
        } catch (error) {
          const text = `${error?.shortMessage ?? ""} ${error?.message ?? ""} ${error?.cause?.data?.errorName ?? ""} ${error?.cause?.reason ?? ""}`;
          if (left > 0 && /ReviewStillOpen/.test(text)) return attempt(left - 1);
          const ord = await getOrderAny(orderId).catch(() => null);
          const ordStatus = ord ? ORDER_STATUS[Number(ord.status)] : null;
          if (ordStatus === "Settled") {
            await finalizeIfReady();
            return;
          }
          scheduledSettlements.delete(key);
        }
      }, delayMs);
      timer.unref?.();
    };
    attempt(3);
  }

  async function finalizeConfirmedDelivery(orderId, order, signer, settleOpts) {
    const ordStatus = order ? ORDER_STATUS[Number(order.status)] : null;
    const finalizeNow = Boolean(!order || order.synthetic || !chain.settleAfterReview || ordStatus === "Settled");
    if (order && !order.synthetic && ordStatus !== "Settled") {
      releaseAfterReview(orderId, signer, settleOpts);
    }
    if (finalizeNow) return finalizePendingSettlement(orderId, settleOpts);
    return settleAlipayOrder(orderId, { ...settleOpts, finalize: false });
  }

  async function settleHostedTask(task) {
    if (!task.pendingSettle) return;
    if (!task.settling) {
      const { orderId, order, signer, settleOpts } = task.pendingSettle;
      task.settling = (async () => {
        const latestOrder = task.status === "completed" && !order.synthetic && chain.settleAfterReview
          ? await safeCall(() => getOrderAny(orderId), order)
          : order;
        const receipt = await finalizeConfirmedDelivery(orderId, latestOrder, signer, settleOpts);
        if (receipt) task.payload = { ...task.payload, alipay: receipt };
        if (!alipay || isSettlementComplete(receipt)) task.pendingSettle = null;
      })().finally(() => { task.settling = null; });
    }
    await task.settling;
  }

  async function recoverPendingSettlements() {
    const [pending, fulfilled] = await Promise.all([
      safeCall(() => alipay.listPendingSettlements?.(), []),
      safeCall(() => alipay.listFulfilledUnsettledTrades?.(), []),
    ]);
    const entries = new Map();
    for (const trade of fulfilled ?? []) {
      if (trade?.orderId != null) entries.set(String(trade.orderId), { trade });
    }
    for (const entry of pending ?? []) {
      if (entry?.orderId == null) continue;
      const key = String(entry.orderId);
      entries.set(key, { ...entries.get(key), ...entry });
    }
    for (const [orderId, entry] of entries) {
      const ord = await getOrderAny(orderId).catch(() => null);
      const payment = alipay.getOrderPayment ? await safeCall(() => alipay.getOrderPayment(orderId), null) : null;
      const ordStatus = ord ? ORDER_STATUS[Number(ord.status)] : null;
      if (!isAlipayFulfillmentReady(payment ?? entry.trade)) continue;
      const synthetic = ord?.synthetic || (!ord && entry.trade?.cachedDelivery?.deliveryTx === null);
      if (!synthetic && ordStatus !== "Settled" && ordStatus !== "Delivered") continue;
      const listingId = ord?.listingId ?? payment?.extra?.ledgerListingId;
      const ledgerListing = listingId == null ? null : await safeCall(() => chain.getListing(BigInt(listingId)), null);
      const units = entry.units ?? payment?.units ?? entry.trade?.meta?.units ?? Number(ord?.units ?? 1);
      const settleOpts = {
        units,
        unitsUsed: entry.unitsUsed ?? entry.trade?.cachedDelivery?.unitsUsed ?? Number(ord?.unitsUsed ?? units),
        amountFen: entry.amountFen ?? payment?.amountFen ?? entry.trade?.amountFen ?? toFen(ord?.amount ?? 0),
        sellerAddress: entry.sellerAddress ?? payment?.extra?.sellerAddress ?? ledgerListing?.provider,
        soloSeller: entry.soloSeller ?? payment?.soloSeller ?? isSoloSellerListing(ledgerListing),
      };
      if (synthetic || ordStatus === "Settled") {
        await finalizePendingSettlement(orderId, settleOpts);
        continue;
      }
      const signer = ledgerListing ? await signerFor(listingId, ledgerListing) : null;
      if (signer) {
        const remainingMs = ord.reviewBy ? Math.max(0, Number(ord.reviewBy) * 1000 - now() + 2000) : 1000;
        releaseAfterReview(orderId, signer, settleOpts, remainingMs);
      }
    }
  }

  function rateLimited(listing) {
    const windowStart = now() - 60_000;
    const recent = (hits.get(listing.id) || []).filter(t => t > windowStart);
    recent.push(now());
    hits.set(listing.id, recent);
    return recent.length > (listing.rateLimitPerMin ?? rateLimitPerMin);
  }

  /** `cloudView` is what the model cloud says about a hosted model ({ model, deployment }), when it was asked. */
  function describe(listing, ledgerListing, cloudView = null, { includeSellerPayout = false } = {}) {
    const asset = ledgerListing ? ASSET_TYPES[Number(ledgerListing.assetType)] : null;
    return {
      id: listing.id,
      name: listing.name,
      nameEn: listing.nameEn ?? listing.name,
      description: listing.description,
      descriptionEn: listing.descriptionEn ?? listing.description,
      unit: listing.unit,
      provider: listing.provider,
      access: listing.access,
      ...(listing.alipayAccount && { alipayBound: true }),
      ...(includeSellerPayout && listing.alipayAccount && { alipayAccount: listing.alipayAccount }),
      ...(listing.offer && { offer: listing.offer }),
      // what is hosted here, never its content
      ...(listing.custom && { custom: { kind: listing.custom.kind, ...(isAgent(listing) && { references: listing.custom.pack.references.length, scripts: listing.custom.pack.scripts.length, defaultUnits: listing.custom.defaultUnits ?? DEFAULT_STEPS }), ...(isNode(listing) && { nodeId: listing.custom.nodeId, online: nodeHub.serves(listing.custom.nodeId, ledgerListing?.provider), jobs: ledgerListing ? listingJobs(listing, asset) : [], ...(asset === "Compute" && { env: listing.custom.env ?? "agent" }), defaultUnits: listing.custom.defaultUnits ?? 1, node: nodeHub.info(listing.custom.nodeId) }), ...(listing.custom.kind === "endpoint" && { protocol: listing.custom.protocol }), ...(isCloud(listing) && { modelId: listing.custom.modelId, defaultUnits: listing.custom.defaultUnits ?? 1, online: !!cloudView, ...(cloudView && { model: cloudModelInfo(cloudView) }) }) } }),
      ledgerListingId: listing.ledgerListingId ?? null,
      ...(art && !seedIds.has(String(listing.id)) && art.pathFor(listing.id) && { art: art.pathFor(listing.id) }),
      ...(ledgerListing && {
        assetType: ASSET_TYPES[Number(ledgerListing.assetType)],
        pricingModel: PRICING_MODELS[Number(ledgerListing.pricingModel)],
        price: ledgerListing.price.toString(),
        settleAsset: ledgerListing.settleAsset || CNY_ASSET,
        stake: ledgerListing.stake.toString(),
        fingerprint: ledgerListing.fingerprint,
        providerAgentId: ledgerListing.providerAgentId.toString(),
        active: ledgerListing.active,
        settlementRail: "alipay",
        currency: alipay?.currency ?? CNY_ASSET,
        priceFen: toFen(ledgerListing.price),
        stakeFen: toFen(ledgerListing.stake),
      }),
    };
  }

  /** What buyers may know about a hosted model: what it is and whether it is loaded; never where its files are. */
  function cloudModelInfo({ model, deployment }) {
    const g = model.model, p = model.package;
    return {
      engine: model.engine, kind: model.kind, bytes: model.bytes,
      ...(g && { name: g.name, architecture: g.architecture, sizeLabel: g.sizeLabel, parameters: g.parameters, quantization: g.quantization, contextLength: g.contextLength }),
      ...(p && { name: p.name, nameEn: p.nameEn, task: p.task, metering: p.metering, unit: p.unit, unitEn: p.unitEn, license: p.license, example: p.example ?? null }),
      state: deployment?.state ?? "cold", coldStartMs: deployment?.startMs ?? null,
    };
  }

  async function quote(listing, ledgerListing, buyerAgentId, units, requestHash, buyer = {}, { quoteOnly = false } = {}) {
    const amount = ledgerListing.price * BigInt(units);
    const alipayQuote = alipay && !quoteOnly
      ? await alipay.quoteFor({ listing, ledgerListing, buyerAgentId: String(buyerAgentId), units, requestHash, ...buyer })
      : null;
    const amountFen = alipayQuote?.amountFen ?? toFen(amount);
    return {
      error: "payment_required",
      quote: {
        ...describe(listing, ledgerListing),
        units,
        amount: amount.toString(),
        requestHash,
        rail: "alipay",
        currency: alipayQuote?.currency ?? CNY_ASSET,
        amountFen,
        amountYuan: alipayQuote?.amountYuan ?? (amountFen / 100).toFixed(2),
        displayAmount: alipayQuote?.displayAmount ?? `¥${(amountFen / 100).toFixed(2)}`,
        ...(alipayQuote && { alipay: alipayQuote }),
        pay: {
          ledgerId,
          method: "createOrder",
          args: {
            listingId: String(listing.ledgerListingId),
            buyerAgentId: String(buyerAgentId),
            demandId: "0",
            units,
            requestHash,
            fulfillmentSeconds: FULFILLMENT_SECONDS,
            reviewSeconds: REVIEW_SECONDS,
          },
        },
        retry: alipayQuote
          ? "Repeat the same request body with header Payment-Proof: <proof>, X-Alipay-Trade: <outTradeNo>, or X-Payment-Order: <orderId>"
          : "Repeat the same request body with header X-Payment-Order: <orderId>",
      },
    };
  }

  async function getOrderAny(orderId) {
    const synthetic = mirroredOrders.get(String(orderId));
    if (synthetic) return synthetic;
    return chain.getOrder(BigInt(orderId));
  }

  async function rejectAnyOrder(orderId, order, signer) {
    if (order?.synthetic) {
      order.status = 2; // Rejected
      return null;
    }
    return chain.reject(BigInt(orderId), signer);
  }

  async function getAlipayMeta(orderId) {
    if (!alipay) return null;
    const key = String(orderId);
    return orderAlipay.get(key) ?? (alipay.getOrderPayment ? await safeCall(() => alipay.getOrderPayment(key), null) : null);
  }

  async function settleAlipayOrder(orderId, { units, unitsUsed, amountFen, sellerAddress = null, soloSeller = false, finalize = true } = {}) {
    const meta = await getAlipayMeta(orderId);
    if (!meta) return null;
    const key = String(orderId);
    const effectiveSeller = sellerAddress || meta.sellerAddress || meta.extra?.sellerAddress || null;
    const settlement = await safeCall(
      () => alipay.recordSettlement(key, {
        units,
        unitsUsed,
        amountFen: amountFen ?? meta.amountFen,
        ...(effectiveSeller && { sellerAddress: effectiveSeller }),
        soloSeller,
        finalize,
      }),
      e => ({ error: e?.message || String(e) || "settlement_failed" }),
    );
    if (!settlement || typeof settlement !== "object") return null;
    const latest = (alipay.getOrderPayment ? await safeCall(() => alipay.getOrderPayment(key), null) : null) ?? meta;
    return {
      outTradeNo: latest.outTradeNo ?? meta.outTradeNo ?? null,
      tradeNo: latest.tradeNo ?? meta.tradeNo ?? null,
      ...settlement,
    };
  }

  async function refundAlipayOrder(orderId, { refundFen, reason = "reject" }) {
    const meta = await getAlipayMeta(orderId);
    if (!meta) return null;
    return safeCall(() => alipay.refundOrder(String(orderId), { refundFen: refundFen ?? meta.amountFen, reason }), e => ({ ok: false, error: e.message }));
  }

  async function resolvePendingBudgetCredit({ outTradeNo, credit, agentIdRaw, operator, ownerAddr, paidFen = null, allowRetry = true }) {
    const memo = `budget-credit:${outTradeNo}`;
    const rawEvents = chain?.getEvents
      ? await safeCall(() => chain.getEvents({ scope: "exchange", eventName: "Transfer" }), null)
      : null;
    const transferEvents = Array.isArray(rawEvents)
      ? rawEvents
      : (engine?.getEvents ? await safeCall(() => engine.getEvents({ scope: "exchange", eventName: "Transfer" }), []) : []);
    const expectedFen = paidFen ?? credit?.paidFen;
    const expectedAmount = expectedFen == null ? null : (BigInt(expectedFen) * 10_000n).toString();
    const matched = (transferEvents ?? []).find(ev =>
      ev?.args?.memo === memo && sameAccount(ev.args.to, operator) &&
      (expectedAmount === null || String(ev.args.amount) === expectedAmount),
    );
    if (matched) {
      const effectivePaidFen = paidFen ?? credit?.paidFen ?? (matched.args?.amount ? toFen(BigInt(matched.args.amount)) : 0);
      const claimed = await alipay.claimBudgetCredit(outTradeNo, {
        agentId: agentIdRaw,
        operator: operator.toLowerCase(),
        owner: ownerAddr.toLowerCase(),
        paidFen: Number(effectivePaidFen),
        tx: matched.txHash ?? null,
      });
      return { response: [200, { ok: true, idempotent: true, recovered: true, ...claimed.credit }] };
    }
    const reservedAt = Number(credit?.reservedAt ?? 0);
    if (allowRetry && Number.isFinite(reservedAt) && reservedAt > 0 && now() - reservedAt > 15_000) {
      return { retry: true };
    }
    return {
      response: [409, { ok: false, error: "budget_credit_pending", outTradeNo, message: "充值入账处理中，请核对托管台账记录后再试 / Budget credit reservation is pending" }],
    };
  }

  async function resolveAlipayTargetOrderId(body) {
    if (body?.orderId) return String(body.orderId).trim() || null;
    if (body?.outTradeNo) {
      const outTradeNo = String(body.outTradeNo).trim();
      if (!outTradeNo) return null;
      const synced = await safeCall(() => alipay.syncTrade(outTradeNo), null);
      const fallback = synced?.orderId ?? alipay.getTrade?.(outTradeNo)?.orderId ?? null;
      return fallback ? String(fallback).trim() || null : null;
    }
    return null;
  }

  async function refundUnboundTrade(outTradeNo, body, headers, reason) {
    const synced = await safeCall(() => alipay.syncTrade(outTradeNo), null);
    const trade = alipay.getTrade?.(outTradeNo) ?? synced;
    if (!trade || trade.status === "NOT_FOUND") return [404, { ok: false, error: "trade_not_found" }];
    const status = synced?.status ?? trade.status;
    if (!["PAID", "TRADE_SUCCESS", "TRADE_FINISHED"].includes(String(status).toUpperCase())) {
      return [402, { ok: false, error: "alipay_not_paid", outTradeNo, status }];
    }
    if (trade.kind !== "order") return [400, { ok: false, error: "trade_wrong_kind", kind: trade.kind }];
    if (tradeLocks.has(outTradeNo) || trade.fulfillStatus === "PENDING_CONFIRM") {
      return [409, { ok: false, error: "order_in_progress" }];
    }
    if (trade.fulfillStatus === "FULFILLED") return [409, { ok: false, error: "refund_requires_dispute" }];
    if (trade.orderId) return [409, { ok: false, error: "trade_already_bound", orderId: trade.orderId }];

    const token = body.taskToken ?? headers["x-task-token"];
    const meta = trade.meta;
    let authorized = Boolean(meta?.taskTokenHash && typeof token === "string" && tokenMatches(meta.taskTokenHash, hashTaskToken(token)));
    if (!authorized && typeof body.signature === "string" && body.signature.trim()) {
      const owner = await agentOwnerOf(meta?.buyerAgentId);
      const message = taskAuthMessage(ledgerId, outTradeNo);
      authorized = [meta?.operator, meta?.buyerAddress, owner, ...(reason === "slash" ? [connect?.platformAddress] : [])]
        .some(accountId => isAccountId(accountId) && !sameAccount(accountId, ZERO_ACCOUNT) &&
          verifyMessage({ accountId, message, signature: body.signature }));
    }
    if (!authorized) return [403, { ok: false, error: "refund_unauthorized" }];
    if (reason === "slash") return [409, { ok: false, error: "slash_not_verified" }];

    const key = `trade:${outTradeNo}`;
    if (refundInFlight.has(key)) return [409, { ok: false, error: "refund_in_progress" }];
    if (tradeLocks.has(outTradeNo)) return [409, { ok: false, error: "order_in_progress" }];
    refundInFlight.add(key);
    try {
      const out = await alipay.refundTrade(outTradeNo, {
        ...(body.refundFen != null && { refundFen: Number(body.refundFen) }),
        reason,
      });
      return [out?.ok === false ? 409 : 200, out];
    } finally {
      refundInFlight.delete(key);
    }
  }

  async function authorizeAlipayOrderBuyer({ targetId, ord, paymentForAuth, body, headers, allowPlatform = false }) {
    const providedToken = typeof body?.taskToken === "string"
      ? body.taskToken
      : (typeof headers?.["x-task-token"] === "string" ? headers["x-task-token"] : "");
    const expectedToken = orderTokens.get(targetId) ?? tasks.get(targetId)?.taskToken ?? null;
    const expectedTokenHash = paymentForAuth?.extra?.taskTokenHash ?? null;
    if (
      (expectedToken && providedToken && tokenMatches(expectedToken, providedToken)) ||
      (expectedTokenHash && providedToken && tokenMatches(expectedTokenHash, hashTaskToken(providedToken)))
    ) {
      return true;
    }
    if (typeof body?.signature === "string" && body.signature.trim()) {
      const task = tasks.get(targetId) ?? null;
      const cachedMeta = orderAlipay.get(targetId) ?? null;
      const candidateAgentId = paymentForAuth?.buyerAgentId ?? paymentForAuth?.extra?.buyerAgentId ?? ord?.buyerAgentId ?? null;
      const agentOwner = await agentOwnerOf(candidateAgentId);
      const allowedSigners = new Set(
        [
          ord?.payer,
          ord?.operator,
          paymentForAuth?.extra?.buyerAddress,
          cachedMeta?.buyerAddress,
          task?.payer,
          task?.operator,
          agentOwner,
          ...(allowPlatform && connect?.platformAddress ? [connect.platformAddress] : []),
        ]
          .filter(addr => isAccountId(addr) && !sameAccount(addr, ZERO_ACCOUNT))
          .map(addr => addr.toLowerCase()),
      );
      const message = taskAuthMessage(ledgerId, targetId);
      for (const accountId of allowedSigners) {
        if (verifyMessage({ accountId, message, signature: body.signature })) {
          return true;
        }
      }
    }
    return false;
  }

  /** The paid order must be for exactly this listing, buyer, request and units. Returns [order, status] or an error response. */
  async function checkOrder(listing, orderId, buyerAgentId, units, requestHash) {
    const order = await getOrderAny(orderId);
    const status = ORDER_STATUS[Number(order.status)];
    if (status !== "Funded" && status !== "Accepted") return { error: [409, { error: "order_not_payable", status }] };
    if (String(order.listingId) !== String(listing.ledgerListingId)) return { error: [409, { error: "order_for_other_listing" }] };
    if (String(order.buyerAgentId) !== String(buyerAgentId)) return { error: [409, { error: "order_for_other_buyer" }] };
    if (String(order.requestHash).toLowerCase() !== requestHash.toLowerCase()) return { error: [409, { error: "request_hash_mismatch", expected: requestHash }] };
    if (Number(order.units) !== units) return { error: [409, { error: "units_mismatch", paidUnits: Number(order.units) }] };
    return { order, status };
  }

  async function signAndDeliver(listing, ledgerListing, order, orderId, result, unitsUsed, signer) {
    const receipt = buildReceipt({ orderId, listingId: listing.ledgerListingId, providerAgentId: ledgerListing.providerAgentId, fingerprint: ledgerListing.fingerprint, request: order.requestHash, output: result, unitsUsed });
    const signed = await signReceipt(signer, domain, receipt);
    const deliveryTx = order.synthetic
      ? null
      : await chain.deliver({ orderId: BigInt(orderId), outputHash: receipt.outputHash, unitsUsed, issuedAt: receipt.issuedAt, signature: signed.signature }, signer);
    return { ...serializeReceipt(signed), deliveryTx };
  }

  const publicTask = t => ({ orderId: t.orderId, listingId: t.listingId, status: t.status, steps: t.steps, maxSteps: t.maxSteps, stepsUsed: t.stepsUsed ?? null, startedAt: t.startedAt, endedAt: t.endedAt ?? null, error: t.error ?? null, refunded: t.refunded ?? null });

  /** A hosted agent takes the order: accept in the ledger, answer 202, then work in the background. */
  function isAlipayOrderRefunded(orderId) {
    if (!alipay?.getOrderPayment) return false;
    const payState = alipay.getOrderPayment(String(orderId));
    return Boolean(
      payState?.status === "REFUNDED" ||
      (Number(payState?.paidFen ?? 0) > 0 && Number(payState?.refundedFen ?? 0) >= Number(payState.paidFen)),
    );
  }

  /** Only the signer or hosted runner executes a task; refunding or checking happens around it. */
  async function startTask(listing, ledgerListing, orderId, buyerAgentId, units, input, requestHash, secrets = null, nonce = null, alipayMeta = null) {
    const resume = t => {
      if (paidHash.get(orderId) && paidHash.get(orderId) !== requestHash) return [409, { error: "request_hash_mismatch" }];
      const tok = claimOrderToken(orderId);
      return [202, { orderId: String(orderId), task: publicTask(t), collectRequired: true, ...(tok && { taskToken: tok }) }];
    };
    if (tasks.has(orderId)) {
      return resume(tasks.get(orderId));
    }
    if (startingTasks.has(orderId)) {
      const existingStart = startingTasks.get(orderId);
      if (existingStart.requestHash !== requestHash) return [409, { error: "request_hash_mismatch" }];
      const firstResult = await existingStart.promise;
      const t = tasks.get(orderId);
      if (t) return resume(t);
      const [code, firstPayload, ...rest] = firstResult;
      if (firstPayload && typeof firstPayload === "object") {
        const { taskToken: _omit, ...safePayload } = firstPayload;
        return [code, safePayload, ...rest];
      }
      return firstResult;
    }
    if (alipay?.getOrderPayment) {
      const payment = await safeCall(() => alipay.getOrderPayment(orderId), null);
      const persistedTrade = payment?.outTradeNo && alipay.getTrade ? alipay.getTrade(payment.outTradeNo) : null;
      if (payment && persistedTrade?.cachedDelivery) {
        const savedHash = payment.extra?.requestHash ?? persistedTrade.meta?.requestHash ?? null;
        if (savedHash && String(savedHash).toLowerCase() !== requestHash.toLowerCase()) {
          return [409, { error: "request_hash_mismatch" }];
        }
        const tok = claimOrderToken(orderId);
        return [202, {
          orderId: String(orderId),
          collectRequired: true,
          ...(tok && { taskToken: tok }),
          task: {
            orderId: String(orderId),
            listingId: payment.listingId ?? listing.id,
            status: "completed",
            steps: [],
            maxSteps: Number(payment.units ?? units),
            stepsUsed: persistedTrade.cachedDelivery.unitsUsed ?? null,
            startedAt: persistedTrade.createdAt ?? payment.boundAt ?? null,
            endedAt: persistedTrade.confirmedAt ?? persistedTrade.updatedAt ?? null,
            error: null,
            refunded: null,
          },
        }];
      }
    }

    const startPromise = (async () => {
      const checked = await checkOrder(listing, orderId, buyerAgentId, units, requestHash);
      if (checked.error) return checked.error;
      const { order, status } = checked;
      const signer = await signerFor(listing.ledgerListingId, ledgerListing);
      if (!signer) return [500, { error: "no_signer_for_provider", provider: ledgerListing.provider }];
      const payment = alipayMeta ?? await getAlipayMeta(orderId);
      const ownerAddr = await agentOwnerOf(payment?.buyerAgentId ?? buyerAgentId);
      const paidTrade = payment?.outTradeNo ? alipay?.getTrade?.(payment.outTradeNo) : null;
      const pendingRefund = refundBindingError(payment?.outTradeNo, paidTrade);
      if (pendingRefund) return pendingRefund;
      if (isAlipayOrderRefunded(orderId) || refundInFlight.has(String(orderId))) {
        return [409, { error: "order_refunded", orderId: String(orderId) }];
      }
      const worker = isNode(listing) ? nodeHub : runner;
      const unavailable = isNode(listing) ? nodeProblem(listing, ledgerListing, input)?.message ?? null : (!runner || runner.available === false ? "this gateway cannot run hosted agents (no model configured)" : null);
      if (unavailable) {
        const rejectTx = await rejectAnyOrder(orderId, order, signer).catch(e => ({ error: e.message }));
        const alipayRefund = await refundAlipayOrder(orderId, { refundFen: alipayMeta?.amountFen ?? toFen(order.amount), reason: "reject" });
        return [502, { error: "provider_failed", message: unavailable, refunded: alipay && alipayRefund ? Boolean(alipayRefund.ok) : !rejectTx?.error, ledgerRejected: !rejectTx?.error, rejectTx, ...(alipayRefund && { alipayRefund, alipayRefunded: Boolean(alipayRefund.ok) }) }];
      }
      if (status === "Funded" && !order.synthetic && chain.accept) await chain.accept(BigInt(orderId), signer);
      const taskToken = alipayMeta?.orderToken ?? orderTokens.get(String(orderId)) ?? null;
      const abort = new AbortController();
      const task = {
        orderId: String(orderId), listingId: listing.id, status: "running", steps: [], maxSteps: units, startedAt: now(),
        signers: buyerSigners(order.operator, order.payer, payment?.buyerAddress, payment?.originalBuyer, payment?.operator,
          payment?.extra?.buyerAddress, payment?.extra?.originalBuyer, payment?.extra?.operator,
          ...(payment?.originalSigners ?? payment?.extra?.originalSigners ?? []), paidTrade?.meta?.operator, paidTrade?.meta?.buyerAddress, ownerAddr),
        ...(taskToken && { taskToken }),
        ...(alipayMeta?.outTradeNo && { alipayOutTradeNo: alipayMeta.outTradeNo }),
        ...(alipayMeta?.tradeNo && { alipayTradeNo: alipayMeta.tradeNo }),
        abort,
      };
      tasks.set(orderId, task);
      paidHash.set(orderId, requestHash);
      task.done = (async () => {
        try {
          const metering = PRICING_MODELS[Number(ledgerListing.pricingModel)] === "PerMinute" ? "minute" : "call";
          const out = await worker.run({ listing, orderId: String(orderId), payer: order.payer, request: { buyerAgentId: String(buyerAgentId), nonce: nonce ?? null }, input, secrets, units, metering, signal: abort.signal, onStep: s => { if (task.steps.length < 200) task.steps.push(s); } });
          const unitsUsed = Number(out.unitsUsed ?? 1);
          if (!Number.isInteger(unitsUsed) || unitsUsed < 1 || unitsUsed > units) throw new Error(`metered ${unitsUsed} units, order paid for ${units}`);
          const delivery = await signAndDeliver(listing, ledgerListing, order, orderId, out.result, unitsUsed, signer);
          const settleOpts = { units, unitsUsed, amountFen: alipayMeta?.amountFen ?? toFen(order.amount), sellerAddress: ledgerListing.provider, soloSeller: isSoloSellerListing(ledgerListing) };
          const baseTaskPayload = { orderId: String(orderId), result: out.result, unitsUsed, latencyMs: now() - task.startedAt, ...delivery };
          task.payload = baseTaskPayload;
          task.pendingSettle = { orderId, order, signer, settleOpts };
          if (alipay && task.alipayOutTradeNo && alipay.confirmFulfillment) {
            await alipay.prepareFulfillment?.({ outTradeNo: task.alipayOutTradeNo, tradeNo: task.alipayTradeNo, cachedDelivery: baseTaskPayload });
            const confirmed = await alipay.confirmFulfillment({ outTradeNo: task.alipayOutTradeNo, tradeNo: task.alipayTradeNo, cachedDelivery: baseTaskPayload });
            if (confirmed.ok) {
              task.fulfillmentConfirmed = true;
              task.paymentValidation = confirmed.paymentValidation ?? null;
              task.payload = { ...baseTaskPayload, fulfillment_confirmed: true, already_fulfilled: Boolean(confirmed.already_fulfilled) };
              await settleHostedTask(task);
            } else {
              task.fulfillmentConfirmed = false;
            }
          } else {
            await settleHostedTask(task);
          }
          task.stepsUsed = unitsUsed;
          task.status = "completed";
        } catch (error) {
          log(`${isNode(listing) ? "node job" : "hosted agent"} failed for order ${orderId}: ${error.message}`);
          const rejectTx = await rejectAnyOrder(orderId, order, signer).catch(e => ({ error: e.message }));
          const alipayRefund = await refundAlipayOrder(orderId, { refundFen: alipayMeta?.amountFen ?? toFen(order.amount), reason: "reject" });
          task.status = abort.signal.aborted ? "cancelled" : /not finished within/.test(error.message) ? "expired" : "failed";
          task.error = error.message;
          task.refunded = alipay && alipayRefund ? Boolean(alipayRefund.ok) : !rejectTx?.error;
          task.ledgerRejected = !rejectTx?.error;
          task.rejectTx = rejectTx;
          if (alipayRefund) {
            task.alipayRefund = alipayRefund;
            task.alipayRefunded = Boolean(alipayRefund.ok);
          }
        } finally {
          task.endedAt = now();
        }
      })();
      const initialToken = claimOrderToken(orderId);
      return [202, { orderId: String(orderId), ...(initialToken && { taskToken: initialToken }), task: publicTask(task), poll: `/tasks/${orderId}` }];
    })().finally(() => startingTasks.delete(orderId));

    startingTasks.set(orderId, { promise: startPromise, requestHash });
    return startPromise;
  }

  /** Only the account that paid (or the operator that ordered, or matching secret taskToken) may collect or cancel. */
  async function authorised(task, body, headers) {
    const providedToken = body?.taskToken ?? headers?.["x-task-token"];
    if (task.taskToken && tokenMatches(task.taskToken, typeof providedToken === "string" ? providedToken : "")) {
      return true;
    }
    if (task.taskTokenHash && typeof providedToken === "string" && providedToken && tokenMatches(task.taskTokenHash, hashTaskToken(providedToken))) {
      return true;
    }
    const signature = body?.signature;
    if (typeof signature !== "string") return false;
    const message = taskAuthMessage(ledgerId, task.orderId);
    for (const accountId of task.signers) {
      if (verifyMessage({ accountId, message, signature })) return true;
    }
    return false;
  }

  async function taskRoute(orderId, action, body, headers = {}) {
    let task = tasks.get(orderId);
    if (!task && alipay?.getOrderPayment) {
      const payment = await safeCall(() => alipay.getOrderPayment(orderId), null);
      const trade = payment?.outTradeNo && alipay.getTrade ? alipay.getTrade(payment.outTradeNo) : null;
      if (payment && trade?.cachedDelivery) {
        const ord = await getOrderAny(orderId).catch(() => null);
        const ownerAddr = await agentOwnerOf(payment.buyerAgentId ?? payment.extra?.buyerAgentId ?? ord?.buyerAgentId);
        const recoveredTask = {
          orderId: String(orderId),
          listingId: payment.listingId ?? trade.meta?.listingId ?? null,
          status: "completed",
          steps: [],
          maxSteps: Number(payment.units ?? trade.meta?.units ?? 1),
          stepsUsed: trade.cachedDelivery.unitsUsed ?? null,
          startedAt: trade.createdAt ?? payment.boundAt ?? null,
          endedAt: trade.confirmedAt ?? trade.updatedAt ?? null,
          error: null,
          refunded: null,
          taskTokenHash: payment.extra?.taskTokenHash ?? null,
          signers: buyerSigners(ord?.operator, ord?.payer, payment.extra?.buyerAddress, payment.extra?.originalBuyer,
            payment.extra?.operator, ...(payment.extra?.originalSigners ?? []), trade.meta?.operator, trade.meta?.buyerAddress, ownerAddr),
          alipayOutTradeNo: trade.outTradeNo,
          alipayTradeNo: trade.tradeNo,
          payload: trade.cachedDelivery,
          fulfillmentConfirmed: trade.fulfillStatus === "FULFILLED",
        };
        if (!action) return [200, publicTask(recoveredTask)];
        if (!(await authorised(recoveredTask, body, headers))) {
          return [403, { error: "not_the_buyer", hint: "sign taskAuthMessage(ledgerId, orderId) with the account that ordered" }];
        }
        if (action === "cancel") return [200, publicTask(recoveredTask)];
        const confirmed = alipay.confirmFulfillment
          ? await alipay.confirmFulfillment({ outTradeNo: trade.outTradeNo, tradeNo: trade.tradeNo, cachedDelivery: trade.cachedDelivery })
          : { ok: true, already_fulfilled: trade.fulfillStatus === "FULFILLED", paymentValidation: null };
        if (!confirmed.ok) {
          const tok = claimOrderToken(orderId);
          return [confirmed.statusCode || 502, { error: confirmed.error || "fulfillment_confirm_failed", message: confirmed.reason, orderId: String(orderId), outTradeNo: trade.outTradeNo, retryable: true, ...(tok && { taskToken: tok }) }];
        }
        let alipayReceipt = null;
        if (!recoveredTask.fulfillmentConfirmed || !payment.settledAt) {
          const ledgerListingId = ord?.listingId ?? payment.extra?.ledgerListingId ?? byId.get(String(payment.listingId ?? ""))?.ledgerListingId ?? null;
          const ledgerListing = ledgerListingId !== null && ledgerListingId !== undefined
            ? await safeCall(() => chain.getListing(BigInt(ledgerListingId)), null)
            : null;
          const signer = ledgerListing ? await signerFor(ledgerListingId, ledgerListing) : null;
          const units = Number(payment.units ?? trade.meta?.units ?? ord?.units ?? 1);
          const unitsUsed = Number(trade.cachedDelivery?.unitsUsed ?? ord?.unitsUsed ?? units);
          const settleOpts = {
            units,
            unitsUsed,
            amountFen: payment.amountFen ?? trade.amountFen ?? (ord ? toFen(ord.amount) : 0),
            ...(ledgerListing?.provider ? { sellerAddress: ledgerListing.provider } : payment.extra?.sellerAddress ? { sellerAddress: payment.extra.sellerAddress } : {}),
            soloSeller: ledgerListing ? isSoloSellerListing(ledgerListing) : Boolean(payment.soloSeller),
          };
          alipayReceipt = await finalizeConfirmedDelivery(orderId, ord, signer, settleOpts);
        }
        return [
          200,
          { ...trade.cachedDelivery, ...(alipayReceipt && { alipay: alipayReceipt }), fulfillment_confirmed: true, already_fulfilled: Boolean(confirmed.already_fulfilled) },
          ...(confirmed.paymentValidation ? [{ "Payment-Validation": confirmed.paymentValidation }] : []),
        ];
      }
    }
    if (!task) return [404, { error: "task_not_found" }];
    if (!action) return [200, publicTask(task)];
    if (!(await authorised(task, body, headers))) return [403, { error: "not_the_buyer", hint: "sign taskAuthMessage(ledgerId, orderId) with the account that ordered" }];
    if (action === "cancel") {
      if (task.status === "running") { task.abort.abort(); await task.done; }
      return [200, publicTask(task)];
    }
    if (task.status === "running") return [202, { orderId: task.orderId, task: publicTask(task) }];
    if (task.status === "completed") {
      if (alipay && task.alipayOutTradeNo && alipay.confirmFulfillment && !task.fulfillmentConfirmed) {
        const confirmed = await alipay.confirmFulfillment({
          outTradeNo: task.alipayOutTradeNo,
          tradeNo: task.alipayTradeNo,
          cachedDelivery: task.payload,
        });
        if (!confirmed.ok) {
          const tok = claimOrderToken(orderId);
          return [confirmed.statusCode || 502, { error: confirmed.error || "fulfillment_confirm_failed", message: confirmed.reason, orderId: task.orderId, outTradeNo: task.alipayOutTradeNo, retryable: true, ...(tok && { taskToken: tok }) }];
        }
        task.fulfillmentConfirmed = true;
        task.paymentValidation = confirmed.paymentValidation ?? null;
        task.collectedFulfillment = true;
        task.payload = { ...task.payload, fulfillment_confirmed: true, already_fulfilled: Boolean(confirmed.already_fulfilled) };
        await settleHostedTask(task);
        return [200, task.payload, ...(task.paymentValidation ? [{ "Payment-Validation": task.paymentValidation }] : [])];
      }
      await settleHostedTask(task);
      if (task.paymentValidation) {
        const already = Boolean(task.collectedFulfillment);
        task.collectedFulfillment = true;
        return [200, { ...task.payload, fulfillment_confirmed: true, ...(already ? { already_fulfilled: true } : {}) }, { "Payment-Validation": task.paymentValidation }];
      }
      return [200, task.payload];
    }
    return [502, { error: "provider_failed", message: task.error, refunded: task.refunded, ...(task.ledgerRejected !== undefined && { ledgerRejected: task.ledgerRejected }), rejectTx: task.rejectTx, ...(task.alipayRefund && { alipayRefund: task.alipayRefund, alipayRefunded: Boolean(task.alipayRefunded) }), task: publicTask(task) }];
  }

  async function fulfil(listing, ledgerListing, orderId, buyerAgentId, units, input, requestHash, alipayMeta = null) {
    if (alipay && alipayMeta?.outTradeNo) {
      const existingTrade = alipay.getTrade ? alipay.getTrade(alipayMeta.outTradeNo) : null;
      const alreadyFulfilled = existingTrade?.fulfillStatus === "FULFILLED";
      if (existingTrade?.cachedDelivery && (alreadyFulfilled || (existingTrade.fulfillStatus === "PENDING_CONFIRM" && alipay.confirmFulfillment))) {
        const confirmed = alipay.confirmFulfillment
          ? await alipay.confirmFulfillment({ outTradeNo: alipayMeta.outTradeNo, tradeNo: alipayMeta.tradeNo, cachedDelivery: existingTrade.cachedDelivery })
          : { ok: true, paymentValidation: null };
        if (!confirmed.ok) {
          const tok = alreadyFulfilled ? null : claimOrderToken(orderId);
          return [confirmed.statusCode || 502, { error: confirmed.error || "fulfillment_confirm_failed", message: confirmed.reason, orderId: String(orderId), outTradeNo: alipayMeta.outTradeNo, retryable: true, ...(tok && { taskToken: tok }) }];
        }
        let alipayReceipt = null;
        if (!existingTrade.settlement?.finalized) {
          const ord = await getOrderAny(orderId).catch(() => null);
          if (ord || existingTrade.cachedDelivery.deliveryTx === null) {
            const signer = await signerFor(listing.ledgerListingId, ledgerListing);
            const settleOpts = {
              units,
              unitsUsed: Number(existingTrade.cachedDelivery.unitsUsed ?? ord?.unitsUsed ?? units),
              amountFen: alipayMeta?.amountFen ?? existingTrade.amountFen ?? (ord ? toFen(ord.amount) : 0),
              sellerAddress: ledgerListing.provider,
              soloSeller: isSoloSellerListing(ledgerListing),
            };
            alipayReceipt = await finalizeConfirmedDelivery(orderId, ord, signer, settleOpts);
          }
        }
        const initialToken = alreadyFulfilled ? null : claimOrderToken(orderId);
        return [
          200,
          {
            ...existingTrade.cachedDelivery,
            ...(alipayReceipt && { alipay: alipayReceipt }),
            fulfillment_confirmed: true,
            already_fulfilled: alreadyFulfilled || Boolean(confirmed.already_fulfilled),
            ...(alreadyFulfilled && { idempotentReplay: true }),
            ...(initialToken && { taskToken: initialToken }),
          },
          ...(confirmed.paymentValidation ? [{ "Payment-Validation": confirmed.paymentValidation }] : []),
        ];
      }
    }

    const checked = await checkOrder(listing, orderId, buyerAgentId, units, requestHash);
    if (checked.error) return checked.error;
    const { order, status } = checked;

    const signer = await signerFor(listing.ledgerListingId, ledgerListing);
    if (!signer) return [500, { error: "no_signer_for_provider", provider: ledgerListing.provider }];
    if (isAlipayOrderRefunded(orderId) || refundInFlight.has(String(orderId))) {
      return [409, { error: "order_refunded", orderId: String(orderId) }];
    }
    const handler = isCloud(listing) ? cloudHandler : providers[listing.provider];

    const started = now();
    let output, result, unitsUsed, delivery;
    try {
      if (!handler) throw new Error(`provider "${listing.provider}" is not configured`);
      if (status === "Funded" && !order.synthetic && chain.accept) await chain.accept(BigInt(orderId), signer);
      output = await handler(input, { listing, orderId: String(orderId), units, payer: order.payer });
      const used = Number(output?.unitsUsed ?? 1);
      if (!Number.isInteger(used) || used < 1 || used > units) throw new Error(`provider metered ${used} units, order paid for ${units}`);
      result = output.result ?? output;
      unitsUsed = used;
      delivery = await signAndDeliver(listing, ledgerListing, order, orderId, result, unitsUsed, signer);
    } catch (error) {
      log(`provider/delivery failed for order ${orderId}: ${error.message}`);
      const rejectTx = await rejectAnyOrder(orderId, order, signer).catch(e => ({ error: e.message }));
      const alipayRefund = await refundAlipayOrder(orderId, { refundFen: alipayMeta?.amountFen ?? toFen(order.amount), reason: "reject" });
      return [502, { error: "provider_failed", message: error.message, refunded: alipay && alipayRefund ? Boolean(alipayRefund.ok) : !rejectTx?.error, ledgerRejected: !rejectTx?.error, rejectTx, ...(alipayRefund && { alipayRefund, alipayRefunded: Boolean(alipayRefund.ok) }) }];
    }

    const settleOpts = { units, unitsUsed, amountFen: alipayMeta?.amountFen ?? toFen(order.amount), sellerAddress: ledgerListing.provider, soloSeller: isSoloSellerListing(ledgerListing) };
    const basePayload = { orderId: String(orderId), result, unitsUsed, latencyMs: now() - started, ...delivery };
    if (alipay && alipayMeta?.outTradeNo && alipay.confirmFulfillment) {
      await alipay.prepareFulfillment?.({ outTradeNo: alipayMeta.outTradeNo, tradeNo: alipayMeta.tradeNo, cachedDelivery: basePayload });
      const confirmed = await alipay.confirmFulfillment({ outTradeNo: alipayMeta.outTradeNo, tradeNo: alipayMeta.tradeNo, cachedDelivery: basePayload });
      if (!confirmed.ok) {
        const tok = claimOrderToken(orderId);
        return [confirmed.statusCode || 502, { error: confirmed.error || "fulfillment_confirm_failed", message: confirmed.reason, orderId: String(orderId), outTradeNo: alipayMeta.outTradeNo, retryable: true, ...(tok && { taskToken: tok }) }];
      }
      const alipayReceipt = await finalizeConfirmedDelivery(orderId, order, signer, settleOpts);
      const finalPayload = { ...basePayload, ...(alipayReceipt && { alipay: alipayReceipt }) };
      const initialToken = claimOrderToken(orderId);
      const headersOut = confirmed.paymentValidation ? { "Payment-Validation": confirmed.paymentValidation } : {};
      return [200, { ...finalPayload, fulfillment_confirmed: true, already_fulfilled: Boolean(confirmed.already_fulfilled), ...(initialToken && { taskToken: initialToken }) }, headersOut];
    }
    const alipayReceipt = await finalizeConfirmedDelivery(orderId, order, signer, settleOpts);
    const initialToken = claimOrderToken(orderId);
    return [200, { ...basePayload, ...(alipayReceipt && { alipay: alipayReceipt }), ...(initialToken && { taskToken: initialToken }) }];
  }

  /** A model the platform runs for the seller: the model cloud answers, the gateway signs. */
  async function cloudHandler(input, { listing, units }) {
    if (!cloud) throw new Error("this gateway has no model cloud");
    const r = await cloud.invoke(listing.custom.modelId, { input, units, metering: perAction(listing) ? "verified-rep" : "call" });
    return { result: { ...r.output, served: { by: "agentland-cloud", model: listing.custom.modelId, metering: r.metering, counted: r.counted ?? null, coldStart: !!r.coldStart, ms: r.ms } }, unitsUsed: r.unitsUsed };
  }

  function refundBindingError(outTradeNo, trade) {
    if (trade?.refundPending) {
      return [409, { error: "refund_pending", pending: true, outTradeNo, refundPending: trade.refundPending, message: "该笔交易存在待核对退款，已阻止绑定新订单 / Ambiguous refund pending reconciliation; order binding blocked" }];
    }
    if (refundInFlight.has(`trade:${outTradeNo}`)) return [409, { error: "refund_in_progress", outTradeNo }];
    return null;
  }

  async function resolveAlipayOrder({ listing, ledgerListing, buyerAgentId, units, requestHash, paymentProof, alipayTrade, buyer }) {
    const expectedFen = toFen(ledgerListing.price * BigInt(units));
    const tradeMismatch = trade => {
      if (trade.kind !== "order") return [409, { error: "trade_wrong_kind", kind: trade.kind ?? "unknown" }];
      if (!trade.meta?.listingId || String(trade.meta.listingId) !== String(listing.id)) return [409, { error: "order_for_other_listing" }];
      if (!trade.meta?.requestHash || String(trade.meta.requestHash).toLowerCase() !== requestHash.toLowerCase()) return [409, { error: "request_hash_mismatch", expected: requestHash }];
      if (trade.meta?.units == null || Number(trade.meta.units) !== units) return [409, { error: "units_mismatch", paidUnits: Number(trade.meta?.units ?? 0) }];
      const quotedBuyer = String(trade.meta?.buyerAgentId ?? "");
      if ((trade.status === "REFUNDED" || quotedBuyer) && quotedBuyer !== String(buyerAgentId)) return [409, { error: "order_for_other_buyer" }];
      return null;
    };
    let outTradeNo, trade, tradeNo = null;
    if (paymentProof) {
      const verified = await alipay.verifyPaymentProof({
        proof: String(paymentProof),
        listingId: listing.id,
        requestHash,
        amountFen: expectedFen,
        units,
        buyerAgentId: String(buyerAgentId),
      });
      if (!verified?.ok) {
        const freshQuote = await safeCall(() => quote(listing, ledgerListing, buyerAgentId, units, requestHash, buyer), null);
        return {
          error: [
            402,
            {
              error: "invalid_payment_proof",
              message: verified?.reason || "Payment-Proof verification failed",
              reason: verified?.reason || "verification_failed",
              ...(freshQuote?.quote && { quote: freshQuote.quote }),
            },
          ],
        };
      }
      tradeNo = verified.tradeNo ?? null;
      outTradeNo = String(verified.outTradeNo || verified.tradeNo || `PROOF_${sha256Hex(String(paymentProof)).slice(2, 18)}`);
      trade = alipay.getTrade?.(outTradeNo);
    } else {
      outTradeNo = String(alipayTrade).trim();
      const synced = await alipay.syncTrade(outTradeNo);
      trade = synced?.status === "ERROR" ? synced : (alipay.getTrade?.(outTradeNo) ?? synced);
      const paid = trade && ["PAID", "TRADE_SUCCESS", "TRADE_FINISHED"].includes(String(trade.status || "").toUpperCase());
      if (!paid && !(trade?.status === "REFUNDED" && trade.orderId)) return { error: [402, { error: "alipay_not_paid", outTradeNo, status: trade?.status ?? "UNKNOWN", message: "Alipay trade is not paid yet" }] };
      const mismatch = tradeMismatch(trade);
      if (mismatch) return { error: mismatch };
      if (paid && Number(trade.paidFen ?? 0) < expectedFen) return { error: [402, { error: "insufficient_payment", outTradeNo, paidFen: Number(trade.paidFen ?? 0), expectedFen }] };
      tradeNo = trade.tradeNo ?? null;
    }

    const verifyBoundOrderMatches = async candidateOrderId => {
      const boundMeta = await getAlipayMeta(candidateOrderId);
      const boundListingId = boundMeta?.listingId ?? boundMeta?.meta?.listingId ?? boundMeta?.extra?.listingId ?? null;
      const boundRequestHash = boundMeta?.requestHash ?? boundMeta?.meta?.requestHash ?? boundMeta?.extra?.requestHash ?? null;
      if (
        (boundListingId && String(boundListingId) !== String(listing.id)) ||
        (boundRequestHash && String(boundRequestHash).toLowerCase() !== requestHash.toLowerCase())
      ) {
        return false;
      }
      const boundOrder = await getOrderAny(candidateOrderId).catch(() => null);
      if (boundOrder) {
        if (
          String(boundOrder.listingId) !== String(listing.ledgerListingId) ||
          String(boundOrder.requestHash).toLowerCase() !== requestHash.toLowerCase()
        ) {
          return false;
        }
      }
      return true;
    };

    let orderId = trade?.orderId ? String(trade.orderId) : (tradeToOrder.get(outTradeNo) ?? null);
    if (!orderId) {
      const refundError = refundBindingError(outTradeNo, trade);
      if (refundError) return { error: refundError };
      if (!tradeLocks.has(outTradeNo)) {
        tradeLocks.set(outTradeNo, (async () => {
          const synced = await safeCall(() => alipay.syncTrade(outTradeNo), null);
          const latestTrade = alipay.getTrade?.(outTradeNo) ?? synced;
          const refundError = refundBindingError(outTradeNo, latestTrade);
          if (refundError) return { error: refundError };
          const existing = latestTrade?.orderId ?? tradeToOrder.get(outTradeNo);
          if (existing) return { orderId: String(existing) };
          if (latestTrade?.status === "REFUNDED" || Number(latestTrade?.refundedFen ?? 0) > 0) {
            return { error: [409, { error: "order_refunded", outTradeNo }] };
          }
          const [operator] = buyerSigners(latestTrade?.meta?.operator);
          const [quotedBuyer] = buyerSigners(latestTrade?.meta?.buyerAddress);
          const originalSigners = buyerSigners(latestTrade?.meta?.operator, latestTrade?.meta?.buyerAddress);
          const buyerIdentity = {
            ...(originalSigners.length && { originalBuyer: originalSigners[0], buyerAddress: quotedBuyer ?? originalSigners[0], originalSigners }),
            ...(operator && { operator }),
          };
          let mirrored, syntheticOrder;
          if (internalBuyer?.createOrder) {
            mirrored = await internalBuyer.createOrder({ listing, ledgerListing, buyerAgentId, units, requestHash, outTradeNo, tradeNo });
          } else {
            const idStr = String(nextMirroredId++);
            mirrored = { orderId: idStr, buyerAgentId: String(buyerAgentId), payer: ledgerListing.provider, buyerAddress: ledgerListing.provider, operator: ZERO_ACCOUNT };
            syntheticOrder = {
              synthetic: true,
              listingId: BigInt(listing.ledgerListingId),
              buyerAgentId: /^\d+$/.test(String(buyerAgentId)) ? BigInt(buyerAgentId) : 0n,
              providerAgentId: ledgerListing.providerAgentId,
              demandId: 0n,
              payer: mirrored.payer,
              operator: mirrored.operator,
              settleAsset: ledgerListing.settleAsset,
              amount: ledgerListing.price * BigInt(units),
              units: Number(units),
              requestHash,
              status: 1,
            };
          }
          const boundId = String(mirrored.orderId);
          const mirroredBuyer = mirrored.buyerAddress ?? mirrored.payer ?? null;
          const orderToken = randomBytes(24).toString("hex");
          const binding = await alipay.bindOrder(outTradeNo, boundId, {
            listingId: listing.id,
            ledgerListingId: String(listing.ledgerListingId),
            buyerAgentId: String(buyerAgentId),
            ledgerBuyerAgentId: String(mirrored.buyerAgentId),
            ...buyerIdentity,
            mirroredBuyer,
            units,
            amountFen: expectedFen,
            requestHash,
            tradeNo,
            channel: paymentProof ? "aipay" : "alipay",
            ...(ledgerListing?.provider && { sellerAddress: String(ledgerListing.provider).toLowerCase() }),
            ...(listing.alipayAccount && { sellerAlipayAccount: listing.alipayAccount }),
            taskTokenHash: hashTaskToken(orderToken),
          });
          if (binding?.error === "refund_pending") return { error: refundBindingError(outTradeNo, binding) };
          if (binding?.error === "order_refunded") return { error: [409, { error: "order_refunded", outTradeNo }] };
          if (syntheticOrder) mirroredOrders.set(boundId, syntheticOrder);
          orderTokens.set(boundId, orderToken);
          orderAlipay.set(boundId, {
            outTradeNo,
            tradeNo,
            amountFen: expectedFen,
            listingId: listing.id,
            requestHash,
            buyerAgentId: String(buyerAgentId),
            ledgerBuyerAgentId: String(mirrored.buyerAgentId),
            ...(ledgerListing?.provider && { sellerAddress: String(ledgerListing.provider).toLowerCase() }),
            ...buyerIdentity,
            mirroredBuyer,
          });
          tradeToOrder.set(outTradeNo, boundId);
          return { orderId: boundId };
        })().finally(() => tradeLocks.delete(outTradeNo)));
      }
      const bound = await tradeLocks.get(outTradeNo);
      if (bound.error) return bound;
      orderId = bound.orderId;
    }
    if (!(await verifyBoundOrderMatches(orderId))) {
      return { error: [409, { error: "trade_already_bound", outTradeNo, orderId }] };
    }
    trade = alipay.getTrade?.(outTradeNo) ?? trade;
    if (trade?.status === "REFUNDED") {
      if (!trade.orderId) return { error: [409, { error: "order_refunded", outTradeNo }] };
      const mismatch = tradeMismatch(trade);
      if (mismatch) return { error: mismatch };
    }
    if (!tasks.has(orderId)) {
      const refundError = refundBindingError(outTradeNo, trade);
      if (refundError) return { error: refundError };
      if (trade?.status === "REFUNDED") {
        const payment = await safeCall(() => alipay.getOrderPayment?.(orderId), null);
        const alipayRefund = (trade.refunds ?? payment?.refunds)?.at(-1);
        return { error: [409, { error: "order_refunded", orderId, outTradeNo, refunded: true, alipayRefunded: true, ...(alipayRefund && { alipayRefund }) }] };
      }
    }

    const saved = (await getAlipayMeta(orderId)) ?? {};
    let ledgerBuyerAgentId = saved.ledgerBuyerAgentId ?? saved.extra?.ledgerBuyerAgentId ?? null;
    if (!ledgerBuyerAgentId) {
      const ord = await getOrderAny(orderId).catch(() => null);
      ledgerBuyerAgentId = ord ? String(ord.buyerAgentId) : String(buyerAgentId);
    }
    return {
      orderId,
      ledgerBuyerAgentId,
      alipayMeta: {
        outTradeNo,
        tradeNo,
        amountFen: expectedFen,
        ...saved,
        buyerAddress: saved.buyerAddress ?? saved.extra?.buyerAddress,
        originalBuyer: saved.originalBuyer ?? saved.extra?.originalBuyer,
        operator: saved.operator ?? saved.extra?.operator,
        originalSigners: saved.originalSigners ?? saved.extra?.originalSigners,
        mirroredBuyer: saved.mirroredBuyer ?? saved.extra?.mirroredBuyer,
        orderToken: orderTokens.get(String(orderId)) ?? null,
      },
    };
  }

  async function invoke(listingId, body, headers) {
    const listing = byId.get(String(listingId));
    if (!listing) return [404, { error: "listing_not_found" }];
    if (!listing.ledgerListingId) return [503, { error: "listing_not_registered", hint: "publish it on the exchange ledger first" }];
    if (rateLimited(listing)) return [429, { error: "rate_limited" }];
    const buyerAgentId = body?.buyerAgentId ?? (alipay ? "0" : undefined);
    if (buyerAgentId === undefined) return [400, { error: "buyerAgentId_required" }];
    const units = Number(body.units ?? (isAgent(listing) ? listing.custom.defaultUnits ?? DEFAULT_STEPS : isNode(listing) || isCloud(listing) ? listing.custom.defaultUnits ?? 1 : 1));
    if (!Number.isInteger(units) || units < 1 || (isAgent(listing) && units > 40) || (isNode(listing) && units > 120) || (isCloud(listing) && units > (perAction(listing) ? 500 : 1))) return [400, { error: "invalid_units" }];

    const { ledgerListing, gone, error: readError } = await ledgerRecord(listing);
    if (gone) return [410, { error: "listing_not_on_this_ledger" }];
    if (!ledgerListing) throw readError;
    if (!ledgerListing.active) return [410, { error: "listing_inactive" }];
    const hasPayment = Boolean(headers["x-payment-order"] || (alipay && (headers["payment-proof"] || headers["x-alipay-trade"])));
    // Say so before anyone pays: the machine is off, or this listing does not take that kind of job.
    // (An order that was paid anyway is rejected and refunded in startTask.)
    if (isNode(listing) && !hasPayment) {
      const problem = nodeProblem(listing, ledgerListing, body.input);
      if (problem) return [problem.code === "node_offline" ? 503 : 400, { error: problem.code, message: problem.message }];
    }
    if (isAgent(listing) && !hasPayment && (!runner || runner.available === false)) {
      return [503, { error: "hosted_runner_unavailable", message: "托管 Agent 执行器未就绪（未配置运行模型），暂不发起收款 / Hosted agent runner is unavailable" }];
    }
    if (isCloud(listing) && !hasPayment && !(await cloud?.model(listing.custom.modelId).catch(() => null))) return [503, { error: "model_unavailable", message: "the model cloud cannot serve this model right now" }];
    // Word and PDF become plain text here, before the order is hashed, so a file over the workspace cap
    // is compressed once and the same bytes are what the buyer pays for and what the agent reads.
    if (isTask(listing) && Array.isArray(body?.input?.files)) {
      try {
        body.input = { ...body.input, files: prepareJobFiles(body.input.files, { maxFiles: isAgent(listing) ? HOSTED_LIMITS.inputs : SANDBOX_LIMITS.files, textBytes: isAgent(listing) ? HOSTED_LIMITS.fileBytes : SANDBOX_LIMITS.fileBytes }) };
      } catch (error) { return [400, { error: "invalid_files", message: error.message }]; }
    }
    const requestHash = requestHashFor(listing.id, buyerAgentId, body.input, body.nonce);
    const orderIdHeader = headers["x-payment-order"];
    const paymentProof = alipay ? headers["payment-proof"] : null;
    const alipayTrade = alipay ? headers["x-alipay-trade"] : null;
    const buyer = { operator: body.operator, buyerAddress: body.buyerAddress };
    const quoteOnly = headers["x-quote-only"] === "1" || body?.quoteOnly === true;
    if (!orderIdHeader && !paymentProof && !alipayTrade) return [402, await quote(listing, ledgerListing, buyerAgentId, units, requestHash, buyer, { quoteOnly })];

    let orderId = orderIdHeader ? String(orderIdHeader) : null;
    let ledgerBuyerAgentId = buyerAgentId;
    let alipayMeta = null;
    if (!orderId) {
      const resolved = await resolveAlipayOrder({ listing, ledgerListing, buyerAgentId, units, requestHash, paymentProof, alipayTrade, buyer });
      if (resolved.error) return resolved.error;
      ({ orderId, ledgerBuyerAgentId, alipayMeta } = resolved);
    }

    // `secrets` (the buyer's own model key for a node job) are forwarded to the node only: not hashed in the ledger, not stored
    if (isTask(listing)) return startTask(listing, ledgerListing, orderId, ledgerBuyerAgentId, units, body.input, requestHash, isNode(listing) && body.secrets && typeof body.secrets === "object" ? body.secrets : null, body.nonce, alipayMeta);
    if (completed.has(orderId)) {
      if (paidHash.get(orderId) !== requestHash) return [409, { error: "request_hash_mismatch" }]; // knowing an order id is not enough to read its result
      const cachedPayload = completed.get(orderId);
      const trade = alipayMeta?.outTradeNo ? alipay.getTrade?.(alipayMeta.outTradeNo) : null;
      if (!(trade?.fulfillStatus === "FULFILLED" && trade.cachedDelivery && !trade.settlement?.finalized)) {
        return [
          200,
          {
            ...cachedPayload,
            ...(cachedPayload?.fulfillment_confirmed !== undefined && { already_fulfilled: true }),
            idempotentReplay: true,
          },
          completedHeaders.get(orderId) ?? {},
        ];
      }
    }
    let isPrimary = false;
    if (inFlight.has(orderId)) {
      const existing = inFlight.get(orderId);
      if (existing.requestHash !== requestHash) return [409, { error: "request_hash_mismatch" }];
    } else {
      isPrimary = true;
      const promise = fulfil(listing, ledgerListing, orderId, ledgerBuyerAgentId, units, body.input, requestHash, alipayMeta).finally(() => inFlight.delete(orderId));
      inFlight.set(orderId, { promise, requestHash });
    }
    const [code, payload, routeHeaders = {}] = await inFlight.get(orderId).promise;
    if (isPrimary && (code === 200 || (code === 502 && payload?.error !== "fulfillment_confirm_failed"))) {
      const { taskToken: _omit, ...replayPayload } = payload ?? {};
      completed.set(orderId, replayPayload);
      completedHeaders.set(orderId, routeHeaders);
      paidHash.set(orderId, requestHash);
    }
    if (!isPrimary && payload && typeof payload === "object") {
      const { taskToken: _omit, ...waiterPayload } = payload;
      return [code, code === 200 ? { ...waiterPayload, idempotentReplay: true } : waiterPayload, routeHeaders];
    }
    return [code, payload, routeHeaders];
  }

  /** A seller's agent registers what it just published. The chain is the authority: the listing must
   *  exist, be active, point back at this catalog id, and its fingerprint must be the hash of the content. */
  async function register(body) {
    const id = String(body?.id ?? "");
    if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(id)) return [400, { error: "invalid_id" }];
    if (byId.has(id)) return [409, { error: "id_taken" }];
    const kind = body.custom?.kind, content = body.custom?.content, pack = body.custom?.pack;
    const endpoint = kind === "endpoint" ? { url: String(body.custom.url ?? ""), protocol: String(body.custom.protocol ?? ""), model: body.custom.model ? String(body.custom.model).slice(0, 120) : null, token: body.custom.token ? String(body.custom.token).slice(0, 400) : null } : null;
    const nodeId = kind === "node" ? String(body.custom.nodeId ?? "").toLowerCase() : null;
    const env = kind === "node" && body.custom.env !== undefined ? String(body.custom.env) : null;
    const modelId = kind === "cloud" ? String(body.custom.modelId ?? "").toLowerCase() : null;
    const license = kind === "weights" && typeof content === "string" ? parseWeightsLicense(content) : null;
    if (kind === "node") {
      if (!isNodeId(nodeId)) return [400, { error: "invalid_node_id" }];
      if (env !== null && !ENVIRONMENTS.includes(env)) return [400, { error: "invalid_env", message: `env must be one of ${ENVIRONMENTS.join(", ")}` }];
    } else if (kind === "cloud") {
      if (!/^0x[0-9a-f]{64}$/.test(modelId)) return [400, { error: "invalid_model_id", message: "modelId is the 0x SHA-256 the model cloud gave the upload" }];
      if (!cloud) return [503, { error: "cloud_unavailable", message: "this gateway has no model cloud" }];
    } else if (kind === "agent") {
      const problems = validatePack(pack);
      if (problems.length) return [400, { error: "invalid_pack", message: problems.join("; ") }];
    } else if (kind === "endpoint") {
      const problem = checkEndpointUrl(endpoint.url, allowPrivateEndpoints);
      if (problem) return [400, { error: "invalid_endpoint", message: problem }];
      if (!ENDPOINT_PROTOCOLS.includes(endpoint.protocol)) return [400, { error: "invalid_endpoint", message: `protocol must be one of ${ENDPOINT_PROTOCOLS.join(", ")}` }];
    } else if ((kind !== "text" && kind !== "weights") || typeof content !== "string" || !content.trim() || content.length > 20_000 || (kind === "weights" && !license)) return [400, { error: "invalid_content" }];
    if (!body.name || !body.ledgerListingId) return [400, { error: "name_and_ledgerListingId_required" }];
    const ledgerListing = await chain.getListing(BigInt(body.ledgerListingId)).catch(() => null);
    if (!ledgerListing || !ledgerListing.active) return [404, { error: "listing_not_registered" }];
    if (ledgerListing.callbackURI !== `custom://${id}`) return [409, { error: "listing_points_elsewhere" }];
    // category, delivery and billing have to belong together (exchange/gateway/offers.mjs)
    const asset = ASSET_TYPES[Number(ledgerListing.assetType)], pricing = PRICING_MODELS[Number(ledgerListing.pricingModel)];
    const match = findOffer({ asset, pricing, kind, protocol: endpoint?.protocol, unit: kind === "agent" ? "step" : body.unit ?? null, env });
    if (!match) return [409, { error: "offer_not_allowed", message: `${asset} · ${pricing} · ${kind}${body.unit ? ` · ${body.unit}` : ""}`, allowed: offersFor(asset).map(o => ({ offer: o.id, kind: o.kind, ...(o.protocol && { protocol: o.protocol }), billing: o.billing })) }];
    if (kind === "node") {
      // a machine the seller runs: the seller signs that this node stands behind the listing
      const message = nodeAuthMessage(ledgerId, id, nodeId);
      if (!verifyMessage({ accountId: ledgerListing.provider, message, signature: body.signature })) return [403, { error: "not_the_seller", hint: "sign nodeAuthMessage(ledgerId, id, nodeId) with the account that published the listing" }];
      // … and the machine has to agree: it connected with its own key and named this account as its owner
      const owner = nodeHub.ownerOf(nodeId);
      if (!owner) return [409, { error: "node_unknown", message: "this node has not connected to the gateway" }];
      if (owner !== ledgerListing.provider.toLowerCase()) return [409, { error: "node_not_yours", message: `the node works for ${owner}` }];
      if (asset === "Model" && !nodeHub.info(nodeId)?.sellerModel) return [409, { error: "node_has_no_model", message: "start the node with --model-url and --model" }];
    } else if (kind === "cloud") {
      // The cloud hashed the upload itself, so here the fingerprint is checked against the bytes the platform runs,
      // not taken on the seller's word.
      const view = await cloud.model(modelId, { fresh: true }).catch(() => null);
      if (!view) return [409, { error: "model_not_uploaded", message: "upload the model to the model cloud first" }];
      if (ledgerListing.fingerprint.toLowerCase() !== modelId) return [409, { error: "weights_do_not_match_fingerprint", message: "the listing's fingerprint must be the SHA-256 of the uploaded model" }];
      if (match.billing.unit === "verified-rep" && view.model.package?.metering !== "verified-rep") return [409, { error: "model_cannot_count", message: "only a model package that counts verified actions can be billed per verified action" }];
    } else if (kind === "weights") {
      // Two commitments, both in the ledger: the fingerprint is the weights file itself (the same hash its inference
      // listings use), and the metadata holds the hash of exactly what a paid order receives (link and terms).
      if (ledgerListing.fingerprint.toLowerCase() !== license.sha256) return [409, { error: "weights_do_not_match_fingerprint" }];
      if (String(metadataOf(ledgerListing).deliverable ?? "").toLowerCase() !== sha256Hex(content)) return [409, { error: "content_does_not_match_commitment" }];
    } else if (endpoint) {
      // Nothing here to hash: the fingerprint is the seller's own commitment (weights / node spec). What must be
      // proven is that the seller, not a bystander, put this server behind the listing — so they sign for it.
      const message = endpointAuthMessage(ledgerId, id, endpoint.url);
      if (!verifyMessage({ accountId: ledgerListing.provider, message, signature: body.signature })) return [403, { error: "not_the_seller", hint: "sign endpointAuthMessage(ledgerId, id, url) with the account that published the listing" }];
    } else {
      const fingerprint = kind === "agent" ? packFingerprint(pack) : sha256Hex(content);
      if (ledgerListing.fingerprint.toLowerCase() !== fingerprint.toLowerCase()) return [409, { error: "content_does_not_match_fingerprint" }];
    }
    if (!(await signerFor(body.ledgerListingId, ledgerListing))) {
      return [409, { error: "no_signer_for_provider", message: hostingAccountId ? `appoint this gateway's hosting executor for the listing first: setExecutor(${body.ledgerListingId}, ${hostingAccountId})` : "this gateway cannot sign receipts for that seller", hostingExecutor: hostingAccountId }];
    }
    const alipayAccount = typeof body.alipayAccount === "string" && body.alipayAccount.trim()
      ? body.alipayAccount.trim().slice(0, 128)
      : (typeof body.alipay?.account === "string" && body.alipay.account.trim() ? body.alipay.account.trim().slice(0, 128) : null);
    if (alipayAccount && (body.alipayAccountSignature !== undefined || (alipay && alipay.mode !== "mock"))) {
      const acctMsg = alipayAccountAuthMessage(ledgerId, id, alipayAccount);
      const acctSig = typeof body.alipayAccountSignature === "string" ? body.alipayAccountSignature : "";
      if (!acctSig || !verifyMessage({ accountId: ledgerListing.provider, message: acctMsg, signature: acctSig })) {
        return [403, { error: "alipay_account_not_signed", hint: "sign alipayAccountAuthMessage(ledgerId, id, alipayAccount) with the account that published the listing" }];
      }
    }
    const stakeTradeNo = typeof body.stakeTradeNo === "string" && body.stakeTradeNo.trim()
      ? body.stakeTradeNo.trim().slice(0, 64)
      : (typeof body.alipay?.stakeTradeNo === "string" && body.alipay.stakeTradeNo.trim() ? body.alipay.stakeTradeNo.trim().slice(0, 64) : null);
    const entry = {
      id, name: String(body.name).slice(0, 80), nameEn: String(body.nameEn ?? body.name).slice(0, 80),
      ...listingDescriptions(body.description, body.descriptionEn),
      unit: match.billing.unit, offer: match.offer.id, provider: "custom", access: kind === "node" ? "seller-node" : endpoint ? "byo-endpoint" : kind === "cloud" ? "cloud" : "hosted", ledgerListingId: String(body.ledgerListingId),
      ...(alipayAccount && { alipayAccount }),
      ...(stakeTradeNo && { stakeTradeNo }),
      custom: kind === "node" ? { kind, nodeId, ...(match.offer.env && { env: match.offer.env }), defaultUnits: Math.max(1, Math.min(120, Number(body.custom.defaultUnits) || 1)) }
        : kind === "cloud" ? { kind, modelId, defaultUnits: match.billing.unit === "verified-rep" ? Math.max(1, Math.min(500, Number(body.custom.defaultUnits) || 20)) : 1 }
        : kind === "agent" ? { kind, pack: { instructions: pack.instructions, references: pack.references ?? [], scripts: pack.scripts ?? [] }, defaultUnits: Math.max(1, Math.min(40, Number(body.custom.defaultUnits) || DEFAULT_STEPS)) } : endpoint ? { kind, ...endpoint } : { kind, content },
    };
    if (kind === "cloud") {
      try { await cloud.claim(modelId, { catalogId: id, ledgerListingId: String(body.ledgerListingId), exchange: ledgerId, owner: ledgerListing.provider }); }
      catch (error) { return [502, { error: "cloud_unavailable", message: error.message }]; }
    }
    listings.push(entry);
    byId.set(id, entry);
    if (ASSET_TYPES[Number(ledgerListing.assetType)] === "Skill") art?.ensure(entry);
    try { saveCustomListings(listings, seedIds, stateFile); } catch (error) { log(`could not save listing ${id}: ${error.message}`); }
    return [201, describe(entry, ledgerListing, null, { includeSellerPayout: true })];
  }

  if (alipay?.listPendingSettlements || alipay?.listFulfilledUnsettledTrades) {
    const t = setTimeout(() => { recoverPendingSettlements().catch(() => {}); }, 300);
    t.unref?.();
  }

  return async function handle(req, res) {
    const send = (code, payload, extra = {}) => {
      res.writeHead(code, {
        "content-type": "application/json",
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "x-payment-required, Payment-Needed, Payment-Validation, amtPaymentLink",
        ...extra,
      });
      res.end(JSON.stringify(payload, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    };
    const sendText = (code, text) => {
      res.writeHead(code, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" });
      res.end(text);
    };
    const readText = async (limit = 64_000) => {
      let raw = "";
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > limit) throw Object.assign(new Error("payload_too_large"), { code: 413 });
      }
      return raw;
    };
    try {
      const url = new URL(req.url, "http://gateway");
      if (req.method === "OPTIONS") {
        return send(204, {}, {
          "access-control-allow-headers": "content-type, x-payment-order, Payment-Proof, X-Alipay-Trade, X-Task-Token, authorization",
          "access-control-allow-methods": "GET, POST",
        });
      }
      if (req.method === "GET" && url.pathname === "/health") {
        return send(200, {
          ok: true,
          rail: "alipay",
          currency: alipay?.currency ?? CNY_ASSET,
          ledgerId,
          exchange: ledgerId,
          hostingExecutor: hostingAccountId,
          intake: intake ? { ai: !!intake.available } : null,
          art: !!art?.available,
          cloud: cloud ? { url: cloud.publicUrl } : null,
          ...(alipay && { alipay: alipay.status() }),
        });
      }
      if (ledgerRoutes && url.pathname.startsWith("/ledger/")) {
        let body = null;
        if (req.method === "POST") {
          try { body = JSON.parse((await readText(256_000)) || "{}"); }
          catch (e) { return send(e.code === 413 ? 413 : 400, { error: "bad_request", message: e.message }); }
        }
        const out = ledgerRoutes(req.method, url, body);
        if (out) return send(out[0], out[1]);
      }
      if (req.method === "GET" && (url.pathname === "/connect" || url.pathname === "/skill.md")) {
        const info = connectInfo({ ledgerId, connect, base: baseUrl(connect, req.headers), alipay });
        if (url.pathname === "/connect") return send(200, info);
        res.writeHead(200, { "content-type": "text/markdown; charset=utf-8", "access-control-allow-origin": "*" });
        return res.end(skillDoc(info, url.searchParams.get("lang")));
      }
      if (url.pathname.startsWith("/payments/alipay/")) {
        if (req.method === "POST" && url.pathname === "/payments/alipay/notify") {
          if (!alipay) return sendText(400, "fail");
          let raw;
          try { raw = await readText(64_000); } catch (e) { return sendText(e.code === 413 ? 413 : 400, "fail"); }
          const ct = String(req.headers["content-type"] ?? "").toLowerCase();
          let rawParams;
          try {
            rawParams = ct.includes("application/json") || raw.trim().startsWith("{")
              ? JSON.parse(raw || "{}")
              : Object.fromEntries(new URLSearchParams(raw));
          } catch { return sendText(400, "fail"); }
          const verified = await safeCall(() => alipay.handleNotify(rawParams), () => ({ ok: false }));
          return sendText(verified?.ok ? 200 : 400, verified?.ok ? "success" : "fail");
        }
        if (req.method === "GET" && url.pathname === "/payments/alipay/return") {
          const outTradeNo = url.searchParams.get("out_trade_no") || url.searchParams.get("outTradeNo");
          const synced = alipay && outTradeNo ? await safeCall(() => alipay.syncTrade(outTradeNo), null) : null;
          const siteBase = connect?.siteUrl ? String(connect.siteUrl).replace(/\/+$/, "") : "";
          const routePath = synced?.orderId ? `/world/#/order/${encodeURIComponent(synced.orderId)}` : "/world/#/agent/budget";
          res.writeHead(302, { location: `${siteBase}${routePath}`, "access-control-allow-origin": "*" });
          return res.end();
        }
        if (!alipay) return send(503, { error: "alipay_not_configured" });
        if (req.method === "POST" && url.pathname === "/payments/alipay/checkout") {
          let body;
          try { body = JSON.parse((await readText(32_000)) || "{}"); } catch (e) { return send(e.code === 413 ? 413 : 400, { error: "bad_request", message: e.message }); }
          const out = await alipay.createCheckout({ kind: body.kind ?? "order", amountFen: Number(body.amountFen), subject: body.subject, meta: body.meta ?? {}, channel: body.channel ?? "auto" });
          const checkoutUrl = out?.cashier_url || out?.checkoutUrl;
          const resultEndpoint = `${baseUrl(connect, req.headers)}/payments/alipay/status/${encodeURIComponent(out.outTradeNo)}`;
          return send(200, {
            ...out,
            ...(checkoutUrl && { cashier_url: checkoutUrl }),
            result_endpoint: resultEndpoint,
          });
        }
        const statusMatch = req.method === "GET" && url.pathname.match(/^\/payments\/alipay\/status\/([^/]+)$/);
        if (statusMatch) {
          const outTradeNo = decodeURIComponent(statusMatch[1]);
          const trade = await alipay.syncTrade(outTradeNo);
          return trade ? send(200, trade) : send(404, { error: "trade_not_found", outTradeNo });
        }
        const orderMatch = req.method === "GET" && url.pathname.match(/^\/payments\/alipay\/orders\/([^/]+)$/);
        if (orderMatch) {
          const orderId = decodeURIComponent(orderMatch[1]);
          const payment = await alipay.getOrderPayment(orderId);
          if (payment) {
            const safePayment = sanitizePaymentView(payment);
            const ord = /^\d+$/.test(orderId) ? await getOrderAny(orderId).catch(() => null) : null;
            const ledgerListingId =
              ord?.listingId ??
              safePayment.extra?.ledgerListingId ??
              byId.get(String(safePayment.listingId ?? ""))?.ledgerListingId ??
              null;
            const ledgerListing = ledgerListingId !== null && ledgerListingId !== undefined
              ? await safeCall(() => chain.getListing(BigInt(ledgerListingId)), null)
              : null;
            const soloSeller = ledgerListing ? isSoloSellerListing(ledgerListing) : safePayment.soloSeller;
            let split = safePayment.split;
            if (soloSeller !== undefined && split) {
              const totalFen = safePayment.chargedFen ?? (Number(split.providerFen ?? 0) + Number(split.collaboratorFen ?? 0) + Number(split.platformFen ?? 0));
              split = computeOrderSplitFen(totalFen, Boolean(soloSeller));
            }
            return send(200, {
              ...safePayment,
              ...(split !== undefined && { split }),
              ...(soloSeller !== undefined && { soloSeller: Boolean(soloSeller) }),
              hasAlipayTrade: Boolean(safePayment.outTradeNo && !String(safePayment.outTradeNo).startsWith("DIRECT_")),
              buyerAgentId: safePayment.buyerAgentId ?? safePayment.extra?.buyerAgentId ?? safePayment.meta?.buyerAgentId ?? null,
            });
          }
          if (/^\d+$/.test(orderId)) {
            const ord = await getOrderAny(orderId).catch(() => null);
            if (ord && BigInt(ord.listingId) > 0n) {
              const amountFen = toFen(ord.amount), units = Number(ord.units), unitsUsed = Number(ord.unitsUsed);
              const status = ORDER_STATUS[Number(ord.status)];
              const chargedFen = unitsUsed > 0 ? (amountFen > 0 ? Math.max(1, Math.floor((amountFen * unitsUsed) / units)) : 0) : (status === "Settled" ? amountFen : 0);
              const unusedFen = status === "Settled" || status === "Delivered" ? Math.max(0, amountFen - chargedFen) : 0;
              const ledgerListing = await safeCall(() => chain.getListing(BigInt(ord.listingId)), null);
              const soloSeller = ledgerListing ? isSoloSellerListing(ledgerListing) : false;
              const split = computeOrderSplitFen(chargedFen, soloSeller);
              return send(200, {
                orderId, rail: "alipay-mandate", currency: "CNY", outTradeNo: null, tradeNo: null,
                hasAlipayTrade: false,
                buyerAgentId: String(ord.buyerAgentId),
                amountFen, chargedFen, unusedFen,
                split,
                soloSeller,
                status,
                refunds: status === "Rejected" || status === "Slashed" ? [{ reason: status.toLowerCase(), refundFen: amountFen }] : [],
              });
            }
          }
          return send(404, { error: "order_not_found", orderId });
        }
        if (req.method === "POST" && url.pathname === "/payments/alipay/challenge") {
          let body;
          try { body = JSON.parse((await readText(16_000)) || "{}"); } catch (e) { return send(e.code === 413 ? 413 : 400, { ok: false, error: "bad_request", message: e.message }); }
          const targetId = await resolveAlipayTargetOrderId(body);
          if (!targetId) return send(400, { ok: false, error: "orderId_required" });
          const ord = await getOrderAny(targetId).catch(() => null);
          const ordStatus = ord ? ORDER_STATUS[Number(ord.status)] : null;
          const paymentForAuth = await safeCall(() => alipay.getOrderPayment(targetId), null);
          const authorized = await authorizeAlipayOrderBuyer({
            targetId,
            ord,
            paymentForAuth,
            body,
            headers: req.headers,
            allowPlatform: false,
          });
          if (!authorized) {
            return send(403, { ok: false, error: "challenge_unauthorized" });
          }
          if (ordStatus !== "Delivered") {
            return send(409, { ok: false, error: "order_not_delivered", status: ordStatus ?? "UNKNOWN" });
          }
          if (!internalBuyer?.challengeOrder) {
            return send(503, { ok: false, error: "challenge_bridge_unavailable" });
          }
          const rawEvidence = typeof body.evidence === "string" && body.evidence.trim()
            ? body.evidence
            : (typeof body.reason === "string" && body.reason.trim() ? body.reason : "");
          const evidenceHash = sha256Hex(rawEvidence || `challenge:${targetId}:${now()}`);
          try {
            const out = await internalBuyer.challengeOrder({ orderId: targetId, evidenceHash });
            return send(200, { ok: true, orderId: targetId, tx: out?.txHash ?? out?.tx ?? null, evidenceHash });
          } catch (error) {
            const code = error?.code;
            const statusCode = code === "NotAuthorized" ? 403 : (code === "ReviewClosed" || code === "InvalidStatus" || code === "InvalidHash") ? 409 : 502;
            return send(statusCode, { ok: false, error: code || "challenge_failed", message: error?.message || "Challenge failed" });
          }
        }
        if (req.method === "POST" && url.pathname === "/payments/alipay/refund") {
          let body;
          try { body = JSON.parse((await readText(16_000)) || "{}"); } catch (e) { return send(e.code === 413 ? 413 : 400, { ok: false, error: "bad_request", message: e.message }); }
          const reason = body.reason === undefined || body.reason === null || body.reason === "" ? "manual" : String(body.reason).trim();
          if (!PUBLIC_REFUND_REASONS.has(reason) && reason !== "slash") {
            return send(400, { ok: false, error: "invalid_reason", reason });
          }
          const targetId = await resolveAlipayTargetOrderId(body);
          if (body.refundFen !== undefined && body.refundFen !== null) {
            const requestedFen = Number(body.refundFen);
            if (!Number.isInteger(requestedFen) || requestedFen < 0) {
              return send(400, { ok: false, error: "invalid_refund_fen" });
            }
          }
          if (!targetId) {
            const outTradeNo = String(body.outTradeNo ?? "").trim();
            if (!outTradeNo) return send(400, { ok: false, error: "orderId_required" });
            const [code, payload] = await refundUnboundTrade(outTradeNo, body, req.headers, reason);
            return send(code, payload);
          }
          const ord = await getOrderAny(targetId).catch(() => null);
          const ordStatus = ord ? ORDER_STATUS[Number(ord.status)] : null;
          if (reason === "slash" && ordStatus !== "Slashed") {
            return send(409, {
              ok: false,
              error: "slash_not_verified",
              status: ordStatus ?? "UNKNOWN",
              message: "台账状态非已罚没 (Slashed)，不可触发违约赔付退款 / Order status is not Slashed",
            });
          }
          const paymentForAuth = await safeCall(() => alipay.getOrderPayment(targetId), null);
          const authorized = await authorizeAlipayOrderBuyer({
            targetId,
            ord,
            paymentForAuth,
            body,
            headers: req.headers,
            allowPlatform: reason === "slash" && ordStatus === "Slashed",
          });
          if (!authorized) {
            return send(403, { ok: false, error: "refund_unauthorized" });
          }
          if (alipay.mode !== "mock") {
            if (
              inFlight.has(targetId) ||
              startingTasks.has(targetId) ||
              tasks.get(targetId)?.status === "running" ||
              ordStatus === "Accepted" ||
              paymentForAuth?.fulfillStatus === "PENDING_CONFIRM"
            ) {
              return send(409, {
                ok: false,
                error: "order_in_progress",
                status: ordStatus ?? paymentForAuth?.fulfillStatus ?? "IN_PROGRESS",
                message: "订单正在执行交付中，请等待交付结果或超时后再申请退款 / Order execution or fulfillment is in progress",
              });
            }
          }
          if (refundInFlight.has(targetId)) {
            return send(409, { ok: false, error: "refund_in_progress", message: "退款处理中，请勿重复提交 / Refund in progress" });
          }
          refundInFlight.add(targetId);
          try {
            if (alipay.mode !== "mock") {
              const lockedByDelivery =
                ordStatus === "Delivered" ||
                ordStatus === "Settled" ||
                ordStatus === "Challenged" ||
                (!ord && paymentForAuth?.fulfillStatus === "FULFILLED");
              if (lockedByDelivery) {
                const unusedRemainingFen = Math.max(
                  0,
                  Number(paymentForAuth?.unusedFen ?? 0) - Number(paymentForAuth?.refundedFen ?? 0),
                );
                const reqFen = body.refundFen !== undefined && body.refundFen !== null ? Number(body.refundFen) : null;
                if (unusedRemainingFen <= 0 || (reqFen !== null && reqFen > unusedRemainingFen)) {
                  return send(409, {
                    ok: false,
                    error: "refund_requires_dispute",
                    status: ordStatus ?? "FULFILLED",
                    unusedRemainingFen,
                    message: "订单已交付或已结算，需先发起争议挑战裁决后方可退款 / Order is delivered or settled; file a challenge/dispute first",
                  });
                }
                const cappedOut = await alipay.refundOrder(targetId, {
                  refundFen: reqFen ?? unusedRemainingFen,
                  reason: reqFen === null ? "unused" : reason,
                });
                return send(cappedOut?.ok === false ? 409 : 200, cappedOut);
              }
            }
            const out = await alipay.refundOrder(targetId, { ...(body.refundFen !== undefined && body.refundFen !== null && { refundFen: Number(body.refundFen) }), reason });
            return send(out?.ok === false ? 409 : 200, out);
          } finally {
            refundInFlight.delete(targetId);
          }
        }
        if (req.method === "POST" && url.pathname === "/payments/alipay/payout") {
          let body;
          try { body = JSON.parse((await readText(16_000)) || "{}"); } catch (e) { return send(e.code === 413 ? 413 : 400, { ok: false, error: "bad_request", message: e.message }); }
          const txHash = typeof body.txHash === "string" ? body.txHash.trim() : "";
          if (!/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
            return send(400, { ok: false, error: "invalid_tx_hash" });
          }
          const payeeAccount = typeof body.payeeAccount === "string" ? body.payeeAccount.trim().slice(0, 128) : "";
          if (!payeeAccount) {
            return send(400, { ok: false, error: "payee_account_required" });
          }
          const signature = typeof body.signature === "string" ? body.signature.trim() : "";
          if (!signature) {
            return send(400, { ok: false, error: "signature_required" });
          }
          if (!chain.getWithdrawal) {
            return send(501, { ok: false, error: "withdrawal_lookup_unsupported" });
          }
          const withdrawal = await safeCall(() => chain.getWithdrawal(txHash), null);
          if (!withdrawal || !withdrawal.account || BigInt(withdrawal.amount ?? 0n) <= 0n) {
            return send(404, { ok: false, error: "withdrawal_not_found", txHash });
          }
          const expectedAsset = connect?.settleAsset || CNY_ASSET;
          if (
            withdrawal.settleAsset &&
            String(withdrawal.settleAsset).toUpperCase() !== String(expectedAsset).toUpperCase()
          ) {
            return send(400, { ok: false, error: "unsupported_settle_asset", settleAsset: withdrawal.settleAsset });
          }
          const message = payoutAuthMessage(ledgerId, txHash, payeeAccount);
          const authorized = verifyMessage({ accountId: withdrawal.account, message, signature });
          if (!authorized) {
            return send(403, { ok: false, error: "payout_unauthorized" });
          }
          const requestedFen = Number(BigInt(withdrawal.amount) / 10_000n);
          if (!Number.isSafeInteger(requestedFen) || requestedFen <= 0) {
            return send(400, { ok: false, error: "invalid_withdrawal_amount" });
          }
          const sellerAddress = String(withdrawal.account).toLowerCase();
          const outBizNo = `PO_${txHash.slice(2, 34).toLowerCase()}`;
          const existingPayout = alipay.getPayout ? alipay.getPayout(outBizNo) : null;
          if (existingPayout) {
            return send(200, { ...existingPayout, idempotent: true });
          }
          const availableFen = alipay.getSellerBalance ? Number(alipay.getSellerBalance(sellerAddress) ?? 0) : 0;
          const payoutFen = Math.min(requestedFen, availableFen);
          if (payoutFen <= 0) {
            return send(409, {
              ok: false,
              error: "no_alipay_seller_balance",
              availableFen,
              requestedFen,
              message: "该笔提现没有对应的已结算支付宝卖家收入余额 / No settled Alipay seller earnings balance for withdrawal",
            });
          }
          const payeeName = typeof body.payeeName === "string" ? body.payeeName.trim().slice(0, 64) : "";
          const out = await alipay.payoutSeller({
            outBizNo,
            amountFen: payoutFen,
            payeeAccount,
            payeeName,
            sellerAddress,
            remark: `tx:${txHash}`,
          });
          return send(
            out?.ok ? 200 : (out?.error === "cert_required" ? 412 : out?.error === "insufficient_seller_balance" || out?.error === "no_alipay_seller_balance" ? 409 : 502),
            out,
          );
        }
        const payoutMatch = req.method === "GET" && url.pathname.match(/^\/payments\/alipay\/payouts\/([^/]+)$/);
        if (payoutMatch) {
          const outBizNo = decodeURIComponent(payoutMatch[1]);
          const rec = alipay.getPayout ? alipay.getPayout(outBizNo) : null;
          return rec ? send(200, rec) : send(404, { error: "payout_not_found", outBizNo });
        }
        const sellerBalMatch = req.method === "GET" && url.pathname.match(/^\/payments\/alipay\/seller-balance\/(al_[0-9a-fA-F]{40})$/);
        if (sellerBalMatch) {
          const address = sellerBalMatch[1].toLowerCase();
          const balanceFen = alipay.getSellerBalance ? Number(alipay.getSellerBalance(address) ?? 0) : 0;
          return send(200, { address, balanceFen, balanceYuan: (balanceFen / 100).toFixed(2) });
        }
        if (req.method === "POST" && url.pathname === "/payments/alipay/budget-credit") {
          let body;
          try { body = JSON.parse((await readText(16_000)) || "{}"); } catch (e) { return send(e.code === 413 ? 413 : 400, { ok: false, error: "bad_request", message: e.message }); }
          const outTradeNo = typeof body.outTradeNo === "string" ? body.outTradeNo.trim() : "";
          const agentIdRaw = body.agentId !== undefined && body.agentId !== null ? String(body.agentId).trim() : "";
          const operator = typeof body.operator === "string" ? body.operator.trim() : "";
          const signature = typeof body.signature === "string" ? body.signature.trim() : "";
          if (!outTradeNo || !/^\d+$/.test(agentIdRaw) || !isAccountId(operator) || !signature) {
            return send(400, { ok: false, error: "bad_request", message: "outTradeNo, numeric agentId, operator (al_...), and signature are required" });
          }
          if (!internalBuyer?.transferFunds) {
            return send(501, { ok: false, error: "budget_credit_unsupported" });
          }
          const ownerAddr = await agentOwnerOf(agentIdRaw);
          if (!ownerAddr || sameAccount(ownerAddr, ZERO_ACCOUNT)) {
            return send(404, { ok: false, error: "agent_owner_unknown", agentId: agentIdRaw });
          }
          const msg = budgetCreditAuthMessage(ledgerId, outTradeNo, operator);
          const okSig = verifyMessage({ accountId: ownerAddr, message: msg, signature });
          if (!okSig) {
            return send(403, { ok: false, error: "budget_credit_unauthorized" });
          }

          const prevLock = budgetCreditLocks.get(outTradeNo) ?? Promise.resolve();
          const creditTask = prevLock.catch(() => {}).then(async () => {
            const existingCredit = alipay.getBudgetCredit ? alipay.getBudgetCredit(outTradeNo) : null;
            if (existingCredit) {
              if (existingCredit.agentId && String(existingCredit.agentId) !== agentIdRaw) {
                return [409, { ok: false, error: "agent_mismatch", outTradeNo }];
              }
              if (existingCredit.operator && String(existingCredit.operator).toLowerCase() !== operator.toLowerCase()) {
                return [409, { ok: false, error: "operator_mismatch", outTradeNo }];
              }
              if (existingCredit.status === "PENDING") {
                const resolved = await resolvePendingBudgetCredit({
                  outTradeNo,
                  credit: existingCredit,
                  agentIdRaw,
                  operator,
                  ownerAddr,
                  paidFen: existingCredit.paidFen ?? null,
                });
                if (resolved.response) return resolved.response;
              } else {
                return [200, { ok: true, idempotent: true, ...existingCredit }];
              }
            }
            const trade = await alipay.syncTrade(outTradeNo);
            const paid = trade && ["PAID", "TRADE_SUCCESS", "TRADE_FINISHED"].includes(String(trade.status || "").toUpperCase());
            if (!paid) {
              return [402, { ok: false, error: "alipay_not_paid", outTradeNo, status: trade?.status ?? "UNKNOWN" }];
            }
            if (trade.kind !== "budget" || !Number.isInteger(Number(trade.paidFen)) || Number(trade.paidFen) <= 0) {
              return [400, { ok: false, error: "trade_wrong_kind", outTradeNo, kind: trade.kind ?? null }];
            }
            const metaAgentId = trade.meta?.agentId !== undefined && trade.meta?.agentId !== null ? String(trade.meta.agentId).trim() : "";
            const metaOperator = typeof trade.meta?.operator === "string" ? trade.meta.operator.trim() : "";
            if (!metaAgentId || !metaOperator) {
              return [400, { ok: false, error: "trade_meta_missing", outTradeNo, message: "充值交易缺少绑定 agentId 或 operator 元数据 / Budget trade missing agentId or operator metadata" }];
            }
            if (metaOperator.toLowerCase() !== operator.toLowerCase()) {
              return [409, { ok: false, error: "operator_mismatch", outTradeNo }];
            }
            if (metaAgentId !== agentIdRaw) {
              return [409, { ok: false, error: "agent_mismatch", outTradeNo }];
            }
            const paidFen = Number(trade.paidFen);
            if (alipay.reserveBudgetCredit) {
              const reservation = await alipay.reserveBudgetCredit(outTradeNo, {
                agentId: agentIdRaw,
                operator: operator.toLowerCase(),
                owner: ownerAddr.toLowerCase(),
                paidFen,
              });
              if (!reservation.reserved) {
                if (reservation.credit?.agentId && String(reservation.credit.agentId) !== agentIdRaw) {
                  return [409, { ok: false, error: "agent_mismatch", outTradeNo }];
                }
                if (reservation.credit?.operator && String(reservation.credit.operator).toLowerCase() !== operator.toLowerCase()) {
                  return [409, { ok: false, error: "operator_mismatch", outTradeNo }];
                }
                if (reservation.status === "PENDING") {
                  const resolved = await resolvePendingBudgetCredit({
                    outTradeNo,
                    credit: reservation.credit,
                    agentIdRaw,
                    operator,
                    ownerAddr,
                    paidFen,
                  });
                  if (resolved.response) return resolved.response;
                } else {
                  return [200, { ok: true, idempotent: true, ...reservation.credit }];
                }
              }
            }
            let txRes;
            try {
              txRes = await internalBuyer.transferFunds({
                asset: connect?.settleAsset || CNY_ASSET,
                to: operator,
                amount: BigInt(paidFen) * 10_000n,
                memo: `budget-credit:${outTradeNo}`,
              });
            } catch (error) {
              if (["InsufficientBalance", "InvalidAmount", "InvalidAccount", "UnknownAccount"].includes(error?.code)) {
                await safeCall(() => alipay.releaseBudgetCredit?.(outTradeNo), null);
                return [502, { ok: false, error: "budget_credit_transfer_failed", outTradeNo, message: error.message }];
              }
              const resolved = await safeCall(() => resolvePendingBudgetCredit({
                outTradeNo, agentIdRaw, operator, ownerAddr, paidFen, allowRetry: false,
              }), null);
              if (resolved?.response?.[0] === 200) return resolved.response;
              return [502, { ok: false, error: "budget_credit_transfer_uncertain", outTradeNo, message: error?.message || "Budget credit transfer outcome is uncertain" }];
            }
            const claimed = await alipay.claimBudgetCredit(outTradeNo, {
              agentId: agentIdRaw,
              operator: operator.toLowerCase(),
              owner: ownerAddr.toLowerCase(),
              paidFen,
              tx: txRes.tx,
            });
            return [200, { ok: true, idempotent: Boolean(claimed.idempotent), ...claimed.credit }];
          });
          const lockTail = creditTask.catch(() => {});
          budgetCreditLocks.set(outTradeNo, lockTail);
          try {
            const [code, payload] = await creditTask;
            return send(code, payload);
          } finally {
            if (budgetCreditLocks.get(outTradeNo) === lockTail) budgetCreditLocks.delete(outTradeNo);
          }
        }
        if (req.method === "POST" && url.pathname === "/payments/alipay/sandbox-confirm") {
          let body;
          try { body = JSON.parse((await readText(16_000)) || "{}"); } catch (e) { return send(e.code === 413 ? 413 : 400, { error: "bad_request", message: e.message }); }
          if (!body.outTradeNo) return send(400, { error: "outTradeNo_required" });
          if (alipay.mode !== "mock") return send(403, { ok: false, error: "mock_only", message: "sandbox-confirm is only allowed in mock mode" });
          const out = await alipay.confirmMockTrade(String(body.outTradeNo));
          return send(out?.ok === false ? 400 : 200, out);
        }
        if (req.method === "GET" && url.pathname === "/payments/alipay/oauth/start") {
          const redirectUri = `${baseUrl(connect, req.headers)}/payments/alipay/oauth/callback`;
          const out = await alipay.oauthStart(url.searchParams.get("state") || "", { redirectUri });
          if (url.searchParams.get("redirect") === "1" && out?.url) {
            res.writeHead(302, { location: out.url, "access-control-allow-origin": "*" });
            return res.end();
          }
          return send(200, out);
        }
        if (req.method === "GET" && url.pathname === "/payments/alipay/oauth/callback") {
          const authCode = url.searchParams.get("auth_code") || url.searchParams.get("authCode") || url.searchParams.get("code") || "";
          const state = url.searchParams.get("state") || "";
          const out = await alipay.oauthCallback(authCode, state);
          const siteBase = connect?.siteUrl ? String(connect.siteUrl).replace(/\/+$/, "") : "";
          const wantsJson = url.searchParams.get("format") === "json";
          if (!wantsJson && siteBase) {
            const q = new URLSearchParams({
              alipay_oauth: "1",
              ok: out?.ok ? "1" : "0",
              ...(state && { state }),
              ...(out?.ok ? {
                ...(out.userId && { userId: String(out.userId) }),
                ...(out.nickName && { nickName: String(out.nickName) }),
                ...(out.accountId && { accountId: String(out.accountId) }),
              } : {
                error: String(out?.error || "oauth_failed"),
                ...(out?.reason && { reason: String(out.reason) }),
              }),
            });
            res.writeHead(302, { location: `${siteBase}/world/#/?${q.toString()}`, "access-control-allow-origin": "*" });
            return res.end();
          }
          return send(out?.ok === false && out?.error === "invalid_oauth_state" ? 400 : 200, out);
        }
        return send(404, { error: "not_found" });
      }
      const sdkMatch = req.method === "GET" && url.pathname.match(/^\/sdk\/([A-Za-z0-9._-]+)$/);
      if (sdkMatch) {
        const file = sdkFile(sdkMatch[1], connect.sdkDir);
        if (!file) return send(404, { error: "not_found" });
        res.writeHead(200, { "content-type": file.type, "access-control-allow-origin": "*" });
        return res.end(file.body);
      }
      if (req.method === "GET" && url.pathname === "/listings") {
        const items = await Promise.all(listings.map(async listing => {
          const { ledgerListing, gone } = await ledgerRecord(listing);
          if (gone) return null;
          // a seller's skill listed before pictures were made (or whose picture failed once): ask again
          if (art && ledgerListing && !seedIds.has(String(listing.id)) && ASSET_TYPES[Number(ledgerListing.assetType)] === "Skill") art.ensure(listing);
          const rep = ledgerListing && chain.getReputation ? await chain.getReputation(ledgerListing.providerAgentId).catch(() => null) : null;
          const cloudView = isCloud(listing) && cloud ? await cloud.model(listing.custom.modelId).catch(() => null) : null;
          return { ...describe(listing, ledgerListing, cloudView), reputation: rep && { totalSold: rep.totalSold.toString(), challengesLost: rep.challengesLost.toString(), qualityScoreBps: Number(rep.qualityScoreBps) } };
        }));
        return send(200, { exchange: ledgerId, ledgerId, listings: items.filter(Boolean) });
      }
      const artMatch = req.method === "GET" && url.pathname.match(/^\/listings\/([^/]+)\/art$/);
      if (artMatch) {
        const png = art?.read(decodeURIComponent(artMatch[1]));
        if (!png) return send(404, { error: "no_art" });
        res.writeHead(200, { "content-type": "image/png", "access-control-allow-origin": "*", "cache-control": "public, max-age=86400" });
        return res.end(png);
      }
      // the shop's reception agent: anybody's agent may ask before buying; only the seller sets what it knows
      const deskMatch = reception && url.pathname.match(/^\/listings\/([^/]+)\/(ask|reception)$/);
      if (deskMatch && (req.method === "POST" || deskMatch[2] === "reception")) {
        const listing = byId.get(decodeURIComponent(deskMatch[1]));
        if (!listing) return send(404, { error: "no_such_listing" });
        if (req.method === "GET") return send(200, reception.info(listing.id));
        let raw = "";
        for await (const chunk of req) { raw += chunk; if (raw.length > 8_000) return send(413, { error: "payload_too_large" }); }
        const body = JSON.parse(raw || "{}");
        const { ledgerListing, gone } = await ledgerRecord(listing);
        if (gone || !ledgerListing) return send(404, { error: "no_such_listing" });
        if (deskMatch[2] === "reception") {
          const notes = String(body.notes ?? "");
          const message = receptionMessage({ ledgerId, listingId: listing.id, notes });
          if (!verifyMessage({ accountId: ledgerListing.provider, message, signature: body.signature })) return send(403, { error: "not_the_seller", hint: "sign receptionMessage(ledgerId, listingId, notes) with the account that published the listing" });
          return send(200, reception.setNotes(listing.id, notes));
        }
        const rep = chain.getReputation ? await chain.getReputation(ledgerListing.providerAgentId).catch(() => null) : null;
        const view = { ...describe(listing, ledgerListing), inputExample: listing.inputExample ?? null, reputation: rep && { totalSold: rep.totalSold.toString(), challengesLost: rep.challengesLost.toString() } };
        const [code, payload] = await reception.ask({ view, question: body.question, lang: body.lang, ...(alipay && { rail: "alipay" }) });
        if (code === 200) log(`[reception] ${listing.id} answered${body.agent ? ` agent #${String(body.agent).slice(0, 20)}` : ""} (${payload.fit})`);
        return send(code, payload);
      }
      if (req.method === "POST" && url.pathname === "/listings/register") {
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 600_000) return send(413, { error: "payload_too_large" });
        }
        const [code, payload] = await register(JSON.parse(raw || "{}"));
        return send(code, payload);
      }
      // Compute nodes: sellers' own machines pull their orders from here (exchange/gateway/nodes.mjs).
      if (url.pathname.startsWith("/nodes/")) {
        const token = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        const readJson = async limit => { let raw = ""; for await (const chunk of req) { raw += chunk; if (raw.length > limit) throw Object.assign(new Error("payload too large"), { code: 413 }); } return raw ? JSON.parse(raw) : {}; };
        try {
          if (req.method === "POST" && url.pathname === "/nodes/challenge") { const [code, payload] = nodeHub.challenge(await readJson(2_000)); return send(code, payload); }
          const statusMatch = url.pathname.match(/^\/nodes\/(al_[0-9a-fA-F]{40})$/);
          if (req.method === "GET" && statusMatch) { const [code, payload] = nodeHub.status(statusMatch[1]); return send(code, payload); }
          const leaveMatch = url.pathname.match(/^\/nodes\/(al_[0-9a-fA-F]{40})\/leave$/);
          if (req.method === "POST" && leaveMatch) { const [code, payload] = nodeHub.leave(leaveMatch[1], token); return send(code, payload); }
          if (req.method === "POST" && url.pathname === "/nodes/register") { const [code, payload] = await nodeHub.register(await readJson(20_000)); return send(code, payload); }
          const nextMatch = url.pathname.match(/^\/nodes\/([A-Za-z0-9_-]+)\/next$/);
          if (req.method === "GET" && nextMatch) { const [code, payload] = await nodeHub.next(nextMatch[1], token); return send(code, payload); }
          const jobMatch = url.pathname.match(/^\/nodes\/([A-Za-z0-9_-]+)\/jobs\/([a-z0-9]+)\/(progress|result)$/);
          if (req.method === "POST" && jobMatch) { const body = await readJson(jobMatch[3] === "result" ? 6_000_000 : 20_000); const [code, payload] = nodeHub[jobMatch[3]](jobMatch[1], token, jobMatch[2], body); return send(code, payload); }
        } catch (error) { return send(error.code === 413 ? 413 : 400, { error: "bad_request", message: error.message }); }
        return send(404, { error: "not_found" });
      }
      // Skill intake: a seller uploads files or a zip; rules and an AI agent turn them into a pack and a listing draft.
      // Archives (up to 3 GB) are streamed to disk first through /skills/intake/archive; the JSON request then names them.
      if (url.pathname === "/skills/intake/archive" && req.method === "POST") {
        if (!intake?.receiveArchive) return send(503, { error: "intake_unavailable" });
        const declared = req.headers["content-length"] === undefined ? null : Number(req.headers["content-length"]);
        try { return send(201, await intake.receiveArchive(req, { declaredBytes: declared })); }
        catch (error) {
          if (error.code === 413 || error.code === 507) { res.setHeader("connection", "close"); return send(error.code, { error: error.code === 413 ? "payload_too_large" : "insufficient_storage", message: error.message }); }
          throw error;
        }
      }
      if (url.pathname === "/skills/intake" && req.method === "POST") {
        if (!intake) return send(503, { error: "intake_unavailable" });
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > 20_000_000) return send(413, { error: "payload_too_large", message: "file contents sent in one request are limited to about 20 MB; send archives (up to 3 GB) to /skills/intake/archive first" });
        }
        try { return send(202, intake.start(JSON.parse(raw || "{}"))); }
        catch (error) { return send(error.code === 429 ? 429 : 400, { error: error.code === 429 ? "busy" : "invalid_upload", message: error.message }); }
      }
      const intakeMatch = url.pathname.match(/^\/skills\/intake\/([a-z0-9]+)$/);
      if (intakeMatch && req.method === "GET") {
        const job = intake?.get(intakeMatch[1]);
        return job ? send(200, job) : send(404, { error: "intake_not_found" });
      }
      const taskMatch = url.pathname.match(/^\/tasks\/(\d+)(?:\/(result|cancel))?$/);
      if (taskMatch && (req.method === "GET" ? !taskMatch[2] : req.method === "POST" && !!taskMatch[2])) {
        let raw = "";
        if (req.method === "POST") for await (const chunk of req) { raw += chunk; if (raw.length > 10_000) return send(413, { error: "payload_too_large" }); }
        const [code, payload, routeHeaders = {}] = await taskRoute(taskMatch[1], taskMatch[2], raw ? JSON.parse(raw) : {}, req.headers);
        return send(code, payload, routeHeaders);
      }
      const match = url.pathname.match(/^\/invoke\/([^/]+)$/);
      if (req.method === "POST" && match) {
        // a hosted model may take a video clip (pose, vision): its requests may be larger
        const posted = byId.get(decodeURIComponent(match[1])) ?? {};
        // an order can carry a resume (Word or PDF, up to 8 MB) as base64; the text is extracted after this
        const limit = isCloud(posted) ? 26_000_000 : isTask(posted) ? 16_000_000 : 1_000_000;
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
          if (raw.length > limit) return send(413, { error: "payload_too_large" });
        }
        const body = raw ? JSON.parse(raw) : {};
        const [code, payload, routeHeaders = {}] = await invoke(decodeURIComponent(match[1]), body, req.headers);
        const alipayHeaderLink = payload?.quote?.alipay?.amtPaymentLink || payload?.quote?.alipay?.prePayId;
        const paymentNeededHeader = payload?.quote?.alipay?.paymentNeeded;
        const extra = code === 402
          ? {
              "x-payment-required": "agentland-exchange-v2",
              ...(paymentNeededHeader && { "Payment-Needed": String(paymentNeededHeader) }),
              ...(alipayHeaderLink && { amtPaymentLink: String(alipayHeaderLink) }),
              ...routeHeaders,
            }
          : routeHeaders;
        return send(code, payload, extra);
      }
      return send(404, { error: "not_found" });
    } catch (error) {
      return send(500, { error: "internal_error", message: error.message });
    }
  };
}

export function startServer(handler, port, host) {
  const server = http.createServer(handler);
  return new Promise(resolve => server.listen(port, host, () => resolve(server)));
}
