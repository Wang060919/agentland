// Pure-Node deterministic Alipay Escrow & Office Ledger State Machine.
//
// Fast (<10ms), tamper-evident RMB escrow & office ledger:
//   · Every state mutation is atomic, validated against business rules, and appended to a
//     SHA-256 hash-chained audit log (prevHash → entryHash).
//   · Delivery receipts are cryptographically verified via RFC 8032 Ed25519 + SHA-256
//     (signer must be the seller or their appointed hosting executor).
//   · Canary mystery-shopper disputes are verified via SHA-256 sorted-pair Merkle proofs.
//   · Mandate enforcement caps per-order, daily (UTC rolling window), total budget, expiry,
//     and allowed capability categories for autonomous AI agents.
//   · Includes AgentLand's Pixel Office plot registry (claim, build, ask, buy, transfer).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CNY_ASSET,
  LAND_ID,
  LEDGER_ID,
  ZERO_ACCOUNT,
  ZERO_HASH,
  canaryLeafHash,
  canonicalJson,
  canonicalValue,
  isAccountId,
  isHexHash,
  normalizeAccountId,
  receiptDigest,
  recoverReceiptSigner,
  sha256Hex,
  verifyMerkleProof,
} from "./crypto.mjs";
import {
  ASSET_TYPES,
  DELIVERY_MODES,
  LAND_RULES,
  LedgerError,
  ORDER_STATUS,
  PLOT_KIND,
  PRICING_MODELS,
  plotKey,
  ringOf,
  ringPrice,
} from "./types.mjs";

const ENGINE_SCHEMA = "agentland-alipay-escrow-ledger/v1";
const BPS = 10_000n;
const COLLABORATOR_BPS = 500n;
const PLATFORM_BPS = 500n;
const SLASH_MULTIPLIER = 2n;

const STATUS = {
  Funded: 0,
  Accepted: 1,
  Rejected: 2,
  Delivered: 3,
  Settled: 4,
  Refunded: 5,
  Challenged: 6,
  Slashed: 7,
};

function requireActor(actor) {
  if (!isAccountId(actor)) throw new LedgerError("InvalidAddress", `Invalid actor accountId: ${actor}`);
  const id = normalizeAccountId(actor);
  if (id === ZERO_ACCOUNT) throw new LedgerError("InvalidAddress", "Zero account not allowed");
  return id;
}

function toBig(v, name = "amount") {
  try {
    const n = BigInt(v);
    if (n < 0n) throw new RangeError("negative");
    return n;
  } catch {
    throw new LedgerError("InvalidAmount", `Invalid ${name}: ${v}`);
  }
}

function toAsset(v) {
  if (v === undefined || v === null || v === "") return CNY_ASSET;
  const norm = String(v).trim().toUpperCase();
  if (norm === CNY_ASSET || norm === "RMB") return CNY_ASSET;
  throw new LedgerError("UnsupportedAsset", `Unsupported settleAsset: ${v}`);
}

function fmtRmb(micro) {
  const n = BigInt(micro);
  const sign = n < 0n ? "-" : "";
  const abs = n < 0n ? -n : n;
  const yuan = abs / 1_000_000n;
  const frac = abs % 1_000_000n;
  const fen = String(frac / 10_000n).padStart(2, "0");
  const sub = String(frac % 10_000n).replace(/0+$/, "");
  return `${sign}¥${yuan}.${fen}${sub}`;
}

/**
 * Create the pure-Node Alipay Escrow & Office Ledger engine.
 * @param {object} [opts]
 * @param {string} opts.platform         Platform arbiter accountId (`al_...`)
 * @param {string} [opts.ledgerId]       Unique ledger identifier (default: `agentland-alipay-v1`)
 * @param {string} [opts.landId]         Office plot registry identifier
 * @param {bigint} [opts.minStake]       Minimum provider stake in micro-yuan (default: 0n; set to 1_000_000n if desired)
 * @param {object} [opts.landRules]      Office plot pricing/ring rules
 * @param {string|null} [opts.stateFile] Optional JSON file path for atomic crash-safe persistence
 * @param {() => number} [opts.nowSec]   Unix timestamp in seconds
 */
export function createLedgerEngine({
  platform,
  ledgerId = LEDGER_ID,
  landId = LAND_ID,
  minStake = 0n,
  landRules = LAND_RULES,
  stateFile = null,
  nowSec = () => Math.floor(Date.now() / 1000),
} = {}) {
  let platformAccount = requireActor(platform);
  let timeOffsetSec = 0;
  let tmpSeq = 0;
  let stagedNonceKey = null;
  const clock = () => Math.floor(Number(nowSec())) + timeOffsetSec;
  const domain = { ledgerId };

  // ── Core State ───────────────────────────────────────────────────────────
  const balances = new Map(); // accountId → bigint (CNY micro-yuan: 1_000_000n = ¥1.00)
  const agents = new Map(); // agentId (string) → accountId
  const listings = new Map(); // listingId (string) → Listing
  const executors = new Map(); // listingId (string) → accountId
  const openOrders = new Map(); // listingId (string) → number
  const listingDay = new Map(); // listingId (string) → { day: bigint, count: number }
  const canaryRoots = new Map(); // listingId (string) → bytes32 hex
  const mandates = new Map(); // `${agentId}:${operator}` → Mandate
  const demands = new Map(); // demandId (string) → Demand
  const orders = new Map(); // orderId (string) → Order
  const requestUsed = new Set(); // `${listingId}:${requestHash}`
  const challengeEvidence = new Map(); // orderId (string) → evidenceHash
  const reputations = new Map(); // providerAgentId (string) → Reputation
  const pending = new Map(); // `${accountId}:${asset}` → bigint
  const withdrawals = new Map(); // txHash → { txHash, account, settleAsset, amount, timestamp }
  const plots = new Map(); // `${x},${y}` → Plot
  const shopPlot = new Map(); // listingId (string) → `${x},${y}`
  const homePlot = new Map(); // agentId (string) → `${x},${y}`
  const seenNonces = new Map(); // `${actor}:${nonce}` → timestamp (sec)
  const events = [];

  let listingCount = 0n;
  let demandCount = 0n;
  let orderCount = 0n;
  let plotCount = 0n;

  const rules = {
    centerRadius: Number(landRules.centerRadius ?? LAND_RULES.centerRadius),
    maxRadius: Number(landRules.maxRadius ?? LAND_RULES.maxRadius),
    basePrice: BigInt(landRules.basePrice ?? LAND_RULES.basePrice),
    floorPrice: BigInt(landRules.floorPrice ?? LAND_RULES.floorPrice),
    decayBps: Number(landRules.decayBps ?? LAND_RULES.decayBps),
    resaleFeeBps: Number(landRules.resaleFeeBps ?? LAND_RULES.resaleFeeBps),
    settleAsset: CNY_ASSET,
  };

  // ── Persistence ──────────────────────────────────────────────────────────
  function serializeState() {
    return {
      schema: ENGINE_SCHEMA,
      ledgerId,
      landId,
      platform: platformAccount,
      listingCount: listingCount.toString(),
      demandCount: demandCount.toString(),
      orderCount: orderCount.toString(),
      plotCount: plotCount.toString(),
      balances: Object.fromEntries([...balances.entries()].map(([k, v]) => [k, v.toString()])),
      agents: Object.fromEntries(agents.entries()),
      listings: Object.fromEntries([...listings.entries()].map(([k, v]) => [k, canonicalValue(v)])),
      executors: Object.fromEntries(executors.entries()),
      openOrders: Object.fromEntries(openOrders.entries()),
      listingDay: Object.fromEntries([...listingDay.entries()].map(([k, v]) => [k, { day: v.day.toString(), count: v.count }])),
      canaryRoots: Object.fromEntries(canaryRoots.entries()),
      mandates: Object.fromEntries([...mandates.entries()].map(([k, v]) => [k, canonicalValue(v)])),
      demands: Object.fromEntries([...demands.entries()].map(([k, v]) => [k, canonicalValue(v)])),
      orders: Object.fromEntries([...orders.entries()].map(([k, v]) => [k, canonicalValue(v)])),
      requestUsed: [...requestUsed],
      challengeEvidence: Object.fromEntries(challengeEvidence.entries()),
      reputations: Object.fromEntries([...reputations.entries()].map(([k, v]) => [k, canonicalValue(v)])),
      pending: Object.fromEntries([...pending.entries()].map(([k, v]) => [k, v.toString()])),
      withdrawals: Object.fromEntries([...withdrawals.entries()].map(([k, v]) => [k, canonicalValue(v)])),
      plots: Object.fromEntries([...plots.entries()].map(([k, v]) => [k, canonicalValue(v)])),
      shopPlot: Object.fromEntries(shopPlot.entries()),
      homePlot: Object.fromEntries(homePlot.entries()),
      seenNonces: Object.fromEntries(seenNonces.entries()),
      events,
    };
  }

  function loadIfPresent() {
    if (!stateFile || !existsSync(stateFile)) return false;
    const raw = readFileSync(stateFile, "utf8");
    if (!raw.trim()) return false;
    const s = JSON.parse(raw);
    if (s?.schema !== ENGINE_SCHEMA) return false;
    platformAccount = s.platform || platformAccount;
    listingCount = BigInt(s.listingCount ?? 0);
    demandCount = BigInt(s.demandCount ?? 0);
    orderCount = BigInt(s.orderCount ?? 0);
    plotCount = BigInt(s.plotCount ?? 0);
    for (const [k, v] of Object.entries(s.balances ?? {})) balances.set(k, BigInt(v));
    for (const [k, v] of Object.entries(s.agents ?? {})) agents.set(k, v);
    for (const [k, v] of Object.entries(s.listings ?? {})) {
      listings.set(k, {
        ...v,
        providerAgentId: BigInt(v.providerAgentId),
        price: BigInt(v.price),
        stake: BigInt(v.stake),
        createdAt: BigInt(v.createdAt),
      });
    }
    for (const [k, v] of Object.entries(s.executors ?? {})) executors.set(k, v);
    for (const [k, v] of Object.entries(s.openOrders ?? {})) openOrders.set(k, Number(v));
    for (const [k, v] of Object.entries(s.listingDay ?? {})) listingDay.set(k, { day: BigInt(v.day), count: Number(v.count) });
    for (const [k, v] of Object.entries(s.canaryRoots ?? {})) canaryRoots.set(k, v);
    for (const [k, v] of Object.entries(s.mandates ?? {})) {
      mandates.set(k, {
        ...v,
        totalLimit: BigInt(v.totalLimit),
        perOrderLimit: BigInt(v.perOrderLimit),
        dailyLimit: BigInt(v.dailyLimit),
        spent: BigInt(v.spent),
        spentToday: BigInt(v.spentToday),
        dayStart: BigInt(v.dayStart),
        validUntil: BigInt(v.validUntil),
      });
    }
    for (const [k, v] of Object.entries(s.demands ?? {})) {
      demands.set(k, { ...v, buyerAgentId: BigInt(v.buyerAgentId), maxPrice: BigInt(v.maxPrice), expiresAt: BigInt(v.expiresAt) });
    }
    for (const [k, v] of Object.entries(s.orders ?? {})) {
      orders.set(k, {
        ...v,
        listingId: BigInt(v.listingId),
        buyerAgentId: BigInt(v.buyerAgentId),
        providerAgentId: BigInt(v.providerAgentId),
        demandId: BigInt(v.demandId),
        amount: BigInt(v.amount),
        createdAt: BigInt(v.createdAt),
        acceptBy: BigInt(v.acceptBy),
        fulfillBy: BigInt(v.fulfillBy),
        reviewSeconds: BigInt(v.reviewSeconds),
        reviewBy: BigInt(v.reviewBy),
      });
    }
    for (const k of s.requestUsed ?? []) requestUsed.add(k);
    for (const [k, v] of Object.entries(s.challengeEvidence ?? {})) challengeEvidence.set(k, v);
    for (const [k, v] of Object.entries(s.reputations ?? {})) {
      reputations.set(k, {
        totalSold: BigInt(v.totalSold),
        settled: BigInt(v.settled),
        challengesLost: BigInt(v.challengesLost),
        qualityScoreBps: Number(v.qualityScoreBps),
      });
    }
    for (const [k, v] of Object.entries(s.pending ?? {})) pending.set(k, BigInt(v));
    for (const [k, v] of Object.entries(s.withdrawals ?? {})) withdrawals.set(k, { ...v, amount: BigInt(v.amount) });
    for (const [k, v] of Object.entries(s.plots ?? {})) {
      plots.set(k, { ...v, claimedAt: BigInt(v.claimedAt), paid: BigInt(v.paid), ask: BigInt(v.ask), ref: BigInt(v.ref) });
    }
    for (const [k, v] of Object.entries(s.shopPlot ?? {})) shopPlot.set(k, v);
    for (const [k, v] of Object.entries(s.homePlot ?? {})) homePlot.set(k, v);
    for (const [k, v] of Object.entries(s.seenNonces ?? {})) seenNonces.set(k, Number(v));
    for (const e of s.events ?? []) events.push(e);
    return true;
  }

  function persist() {
    if (stagedNonceKey) {
      seenNonces.set(stagedNonceKey, clock());
      stagedNonceKey = null;
    }
    if (!stateFile) return;
    mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${++tmpSeq}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(serializeState(), null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, stateFile);
  }

  loadIfPresent();

  // ── Hash-Chained Audit Log ───────────────────────────────────────────────
  function emit(scope, eventName, args, actor, txHash = null) {
    const seq = events.length;
    const prevHash = seq === 0 ? ZERO_HASH : events[seq - 1].entryHash;
    const timestamp = clock();
    const normArgs = canonicalValue(args);
    const idSeed = { ledgerId, scope, seq, timestamp, eventName, actor: actor ?? null, args: normArgs, prevHash };
    const entryHash = sha256Hex(canonicalJson(idSeed));
    const finalTxHash = txHash || entryHash;
    const record = { seq, scope, eventName, args: normArgs, actor: actor ?? null, txHash: finalTxHash, timestamp, prevHash, entryHash };
    events.push(record);
    return record;
  }

  function verifyChain() {
    for (let i = 0; i < events.length; i++) {
      const e = events[i];
      const expectedPrev = i === 0 ? ZERO_HASH : events[i - 1].entryHash;
      if (e.seq !== i || e.prevHash !== expectedPrev) return { ok: false, brokenAt: i, reason: "prevHash_mismatch" };
      const recomputed = sha256Hex(canonicalJson({
        ledgerId, scope: e.scope, seq: e.seq, timestamp: e.timestamp, eventName: e.eventName, actor: e.actor, args: e.args, prevHash: e.prevHash,
      }));
      if (recomputed !== e.entryHash) return { ok: false, brokenAt: i, reason: "entryHash_mismatch" };
    }
    return { ok: true, length: events.length, head: events.length ? events[events.length - 1].entryHash : ZERO_HASH };
  }

  // ── Internal Balance & Helpers ───────────────────────────────────────────
  function getBal(acct) {
    return balances.get(acct) ?? 0n;
  }
  function debit(acct, amount) {
    const cur = getBal(acct);
    if (cur < amount) throw new LedgerError("InsufficientBalance", `Insufficient RMB balance: have ${fmtRmb(cur)}, need ${fmtRmb(amount)}`);
    balances.set(acct, cur - amount);
  }
  function credit(acct, amount) {
    balances.set(acct, getBal(acct) + amount);
  }
  function addPending(acct, asset, amount) {
    if (amount <= 0n) return;
    const key = `${acct}:${asset}`;
    pending.set(key, (pending.get(key) ?? 0n) + amount);
  }
  function getListingOrThrow(listingId) {
    const id = BigInt(listingId);
    const l = listings.get(id.toString());
    if (!l) throw new LedgerError("InvalidListing", `No such listing #${id}`);
    return l;
  }
  function getOrderOrThrow(orderId) {
    const id = BigInt(orderId);
    const o = orders.get(id.toString());
    if (!o) throw new LedgerError("InvalidOrder", `No such order #${id}`);
    return o;
  }
  function agentOwner(agentId) {
    return agents.get(BigInt(agentId).toString()) ?? ZERO_ACCOUNT;
  }
  function requireAgentOwner(agentId, actor) {
    const owner = agentOwner(agentId);
    if (owner === ZERO_ACCOUNT || owner !== actor) throw new LedgerError("NotAgentOwner", `Account ${actor} does not own agent #${agentId}`);
    return owner;
  }
  function getRep(agentId) {
    const key = BigInt(agentId).toString();
    let r = reputations.get(key);
    if (!r) {
      r = { totalSold: 0n, settled: 0n, challengesLost: 0n, qualityScoreBps: 10_000 };
      reputations.set(key, r);
    }
    return r;
  }
  function updateQuality(agentId, rep, actor, txHash) {
    const total = rep.settled + rep.challengesLost;
    rep.qualityScoreBps = total === 0n ? 10_000 : Number((rep.settled * 10_000n) / total);
    emit("exchange", "ReputationUpdated", {
      providerAgentId: BigInt(agentId).toString(),
      totalSold: rep.totalSold.toString(),
      challengesLost: rep.challengesLost.toString(),
      qualityScoreBps: rep.qualityScoreBps,
    }, actor, txHash);
  }
  function restoreBudget(order, amount) {
    if (order.operator === ZERO_ACCOUNT || amount <= 0n) return;
    const m = mandates.get(`${order.buyerAgentId}:${order.operator}`);
    if (!m) return;
    m.spent = m.spent > amount ? m.spent - amount : 0n;
    const today = BigInt(Math.floor(clock() / 86400));
    if (m.dayStart === today) {
      m.spentToday = m.spentToday > amount ? m.spentToday - amount : 0n;
    }
  }
  function settleOrderInternal(orderId, order, actor, txHash) {
    const listing = getListingOrThrow(order.listingId);
    const units = BigInt(order.units);
    const used = BigInt(order.unitsUsed || order.units);
    const charged = used === units ? order.amount : (order.amount * used) / units;
    const unused = order.amount - charged;

    const collaboratorAmount = listing.collaborator !== ZERO_ACCOUNT ? (charged * BigInt(listing.collaboratorBps)) / BPS : 0n;
    const platformAmount = (charged * BigInt(listing.platformBps)) / BPS;
    const providerAmount = charged - collaboratorAmount - platformAmount;

    order.status = STATUS.Settled;
    openOrders.set(order.listingId.toString(), Math.max(0, (openOrders.get(order.listingId.toString()) ?? 1) - 1));

    addPending(listing.provider, order.settleAsset, providerAmount);
    if (collaboratorAmount > 0n) addPending(listing.collaborator, order.settleAsset, collaboratorAmount);
    if (platformAmount > 0n) addPending(platformAccount, order.settleAsset, platformAmount);
    if (unused > 0n) {
      addPending(order.payer, order.settleAsset, unused);
      restoreBudget(order, unused);
      emit("exchange", "OrderRefunded", { orderId: orderId.toString(), payer: order.payer, amount: unused.toString() }, actor, txHash);
    }

    const rep = getRep(order.providerAgentId);
    rep.totalSold += 1n;
    rep.settled += 1n;
    updateQuality(order.providerAgentId, rep, actor, txHash);

    emit("exchange", "OrderSettled", {
      orderId: orderId.toString(),
      providerAmount: providerAmount.toString(),
      collaboratorAmount: collaboratorAmount.toString(),
      platformAmount: platformAmount.toString(),
    }, actor, txHash);
  }

  function cloneListing(l) {
    return l ? { ...l } : null;
  }
  function cloneOrder(o) {
    return o ? { ...o } : null;
  }
  function cloneMandate(m) {
    return m ? { ...m } : {
      operator: ZERO_ACCOUNT,
      settleAsset: CNY_ASSET,
      totalLimit: 0n,
      perOrderLimit: 0n,
      dailyLimit: 0n,
      spent: 0n,
      spentToday: 0n,
      dayStart: 0n,
      validUntil: 0n,
      allowedAssetTypes: 0,
      revoked: false,
    };
  }
  function clonePlot(p, x, y) {
    return p ? { ...p } : { x: Number(x), y: Number(y), owner: ZERO_ACCOUNT, kind: PLOT_KIND.empty, claimedAt: 0n, paid: 0n, ask: 0n, ref: 0n };
  }

  // ── Identity & RMB Balance Methods ───────────────────────────────────────
  function setAgentOwner(actor, agentId, owner) {
    const caller = requireActor(actor);
    if (caller !== platformAccount) throw new LedgerError("NotPlatform", "Only platform may assign agent IDs");
    const target = requireActor(owner);
    const id = BigInt(agentId);
    if (id <= 0n) throw new LedgerError("InvalidAgent", "agentId must be positive");
    agents.set(id.toString(), target);
    const ev = emit("exchange", "AgentRegistered", { agentId: id.toString(), owner: target }, caller);
    persist();
    return { result: id, txHash: ev.txHash };
  }

  function registerAgent(actor, preferredId = null) {
    const caller = requireActor(actor);
    let id;
    if (preferredId !== null && preferredId !== undefined) {
      try {
        id = BigInt(preferredId);
      } catch {
        throw new LedgerError("InvalidAgent", `Invalid agentId: ${preferredId}`);
      }
      if (id <= 0n || id > 1_000_000_000n) {
        throw new LedgerError("InvalidAgent", "agentId must be between 1 and 1000000000");
      }
      if (agents.has(id.toString()) && agents.get(id.toString()) !== caller) {
        throw new LedgerError("AgentAlreadyRegistered", `Agent #${id} already registered`);
      }
    } else {
      let max = 0n;
      for (const k of agents.keys()) if (BigInt(k) > max) max = BigInt(k);
      id = max + 1n;
    }
    agents.set(id.toString(), caller);
    const ev = emit("exchange", "AgentRegistered", { agentId: id.toString(), owner: caller }, caller);
    persist();
    return { result: id, txHash: ev.txHash };
  }

  function demoCredit(accountId, amount) {
    const target = requireActor(accountId);
    const amt = toBig(amount, "amount");
    if (amt <= 0n) throw new LedgerError("InvalidAmount", "demo credit amount must be positive");
    credit(target, amt);
    const ev = emit("exchange", "DemoCredited", { account: target, settleAsset: CNY_ASSET, amount: amt.toString() }, target);
    persist();
    return { result: getBal(target), txHash: ev.txHash };
  }

  function transfer(actor, to, amount, memo = "") {
    const from = requireActor(actor);
    const target = requireActor(to);
    const amt = toBig(amount, "amount");
    if (amt <= 0n) throw new LedgerError("InvalidAmount", "transfer amount must be positive");
    const amountText = amt.toString();
    const memoText = String(memo ?? "");
    if (memoText) {
      const existing = events.find(({ scope, eventName, args }) =>
        scope === "exchange" && eventName === "Transfer" &&
        args?.memo === memoText && args.from === from && args.to === target && args.amount === amountText,
      );
      if (existing) return { result: true, txHash: existing.txHash, idempotent: true };
    }

    const previousBalances = new Map([[from, balances.get(from)], [target, balances.get(target)]]);
    const eventCount = events.length; // The hash chain head is derived from the last event.
    const nonceKey = stagedNonceKey;
    try {
      debit(from, amt);
      credit(target, amt);
      const ev = emit("exchange", "Transfer", { from, to: target, settleAsset: CNY_ASSET, amount: amountText, ...(memoText && { memo: memoText }) }, from);
      persist();
      return { result: true, txHash: ev.txHash };
    } catch (error) {
      for (const [account, balance] of previousBalances) {
        if (balance === undefined) balances.delete(account);
        else balances.set(account, balance);
      }
      events.length = eventCount;
      if (nonceKey) seenNonces.delete(nonceKey);
      throw error;
    }
  }

  // ── Listings & Stake ─────────────────────────────────────────────────────
  function publishListingInternal(actor, args, executor = null) {
    const caller = requireActor(actor);
    const [
      providerAgentIdRaw,
      assetTypeRaw,
      pricingModelRaw,
      deliveryModeRaw,
      fingerprintRaw,
      settleAssetRaw,
      priceRaw,
      dailyLimitRaw,
      collaboratorRaw,
      callbackURI,
      metadataURI,
    ] = args;
    const providerAgentId = BigInt(providerAgentIdRaw);
    requireAgentOwner(providerAgentId, caller);
    const assetType = Number(assetTypeRaw);
    const pricingModel = Number(pricingModelRaw);
    const deliveryMode = Number(deliveryModeRaw);
    if (assetType < 0 || assetType >= ASSET_TYPES.length) throw new LedgerError("InvalidParams", "Invalid assetType");
    if (pricingModel < 0 || pricingModel >= PRICING_MODELS.length) throw new LedgerError("InvalidParams", "Invalid pricingModel");
    if (deliveryMode < 0 || deliveryMode >= DELIVERY_MODES.length) throw new LedgerError("InvalidParams", "Invalid deliveryMode");
    const fingerprint = String(fingerprintRaw ?? "").toLowerCase();
    if (!isHexHash(fingerprint) || fingerprint === ZERO_HASH) throw new LedgerError("InvalidHash", "Invalid fingerprint hash");
    const price = toBig(priceRaw, "price");
    if (price <= 0n) throw new LedgerError("InvalidAmount", "Listing price must be positive");
    const collaborator = collaboratorRaw && collaboratorRaw !== ZERO_ACCOUNT ? normalizeAccountId(collaboratorRaw) : ZERO_ACCOUNT;
    const settleAsset = toAsset(settleAssetRaw);
    const dailyLimit = Number(dailyLimitRaw ?? 0);
    if (!Number.isInteger(dailyLimit) || dailyLimit < 0) throw new LedgerError("InvalidAmount", "Invalid dailyLimit");
    const execId = executor && executor !== ZERO_ACCOUNT ? requireActor(executor) : ZERO_ACCOUNT;

    listingCount += 1n;
    const listingId = listingCount;
    const listing = {
      listingId,
      providerAgentId,
      provider: caller,
      collaborator,
      assetType,
      pricingModel,
      deliveryMode,
      fingerprint,
      settleAsset,
      price,
      stake: 0n,
      dailyLimit,
      collaboratorBps: Number(COLLABORATOR_BPS),
      platformBps: Number(PLATFORM_BPS),
      active: true,
      createdAt: BigInt(clock()),
      callbackURI: String(callbackURI ?? ""),
      metadataURI: String(metadataURI ?? ""),
    };
    listings.set(listingId.toString(), listing);
    const ev = emit("exchange", "ListingPublished", {
      listingId: listingId.toString(),
      providerAgentId: providerAgentId.toString(),
      assetType,
      pricingModel,
      fingerprint,
      settleAsset,
      price: price.toString(),
    }, caller);
    if (execId !== ZERO_ACCOUNT) {
      executors.set(listingId.toString(), execId);
      emit("exchange", "ExecutorSet", { listingId: listingId.toString(), executor: execId }, caller, ev.txHash);
    }
    persist();
    return { result: listingId, txHash: ev.txHash };
  }

  function publishListing(actor, ...args) {
    return publishListingInternal(actor, args, null);
  }

  function publishHostedListing(actor, ...args) {
    const executor = args[11] ?? ZERO_ACCOUNT;
    return publishListingInternal(actor, args.slice(0, 11), executor);
  }

  function setExecutor(actor, listingId, executor) {
    const caller = requireActor(actor);
    const l = getListingOrThrow(listingId);
    if (l.provider !== caller) throw new LedgerError("NotProvider", "Only listing provider may set executor");
    const execId = !executor || executor === ZERO_ACCOUNT ? ZERO_ACCOUNT : requireActor(executor);
    if (execId === ZERO_ACCOUNT) executors.delete(BigInt(listingId).toString());
    else executors.set(BigInt(listingId).toString(), execId);
    const ev = emit("exchange", "ExecutorSet", { listingId: BigInt(listingId).toString(), executor: execId }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function updateListing(actor, listingId, priceRaw, dailyLimitRaw, active) {
    const caller = requireActor(actor);
    const l = getListingOrThrow(listingId);
    if (l.provider !== caller) throw new LedgerError("NotProvider", "Only listing provider may update listing");
    const price = toBig(priceRaw, "price");
    if (price <= 0n) throw new LedgerError("InvalidAmount", "Price must be positive");
    l.price = price;
    l.dailyLimit = Number(dailyLimitRaw ?? 0);
    l.active = Boolean(active);
    const ev = emit("exchange", "ListingUpdated", {
      listingId: BigInt(listingId).toString(),
      price: l.price.toString(),
      dailyLimit: l.dailyLimit,
      active: l.active,
    }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function depositStake(actor, listingId, amountRaw) {
    const caller = requireActor(actor);
    const l = getListingOrThrow(listingId);
    if (l.provider !== caller) throw new LedgerError("NotProvider", "Only listing provider may deposit stake");
    const amount = toBig(amountRaw, "amount");
    if (amount <= 0n) throw new LedgerError("InvalidAmount", "Stake amount must be positive");
    debit(caller, amount);
    l.stake += amount;
    const ev = emit("exchange", "StakeChanged", { listingId: BigInt(listingId).toString(), stake: l.stake.toString() }, caller);
    persist();
    return { result: l.stake, txHash: ev.txHash };
  }

  function withdrawStake(actor, listingId, amountRaw) {
    const caller = requireActor(actor);
    const l = getListingOrThrow(listingId);
    if (l.provider !== caller) throw new LedgerError("NotProvider", "Only listing provider may withdraw stake");
    if ((openOrders.get(BigInt(listingId).toString()) ?? 0) > 0) throw new LedgerError("StakeLocked", "Active orders lock provider stake");
    const amount = toBig(amountRaw, "amount");
    if (amount <= 0n || amount > l.stake) throw new LedgerError("InsufficientStake", "Withdrawal exceeds available stake");
    l.stake -= amount;
    credit(caller, amount);
    const ev = emit("exchange", "StakeChanged", { listingId: BigInt(listingId).toString(), stake: l.stake.toString() }, caller);
    persist();
    return { result: l.stake, txHash: ev.txHash };
  }

  // ── Mandates (Alipay Pre-Auth Budget Cards) ──────────────────────────────
  function setMandate(actor, buyerAgentIdRaw, operatorRaw, settleAssetRaw, totalLimitRaw, perOrderLimitRaw, dailyLimitRaw, validUntilRaw, allowedAssetTypesRaw) {
    const caller = requireActor(actor);
    const buyerAgentId = BigInt(buyerAgentIdRaw);
    requireAgentOwner(buyerAgentId, caller);
    const operator = requireActor(operatorRaw);
    const settleAsset = toAsset(settleAssetRaw);
    const totalLimit = toBig(totalLimitRaw, "totalLimit");
    const perOrderLimit = toBig(perOrderLimitRaw, "perOrderLimit");
    const dailyLimit = toBig(dailyLimitRaw, "dailyLimit");
    const validUntil = toBig(validUntilRaw ?? 0, "validUntil");
    const allowedAssetTypes = Number(allowedAssetTypesRaw ?? 0) & 0xff;
    if (allowedAssetTypes === 0) throw new LedgerError("InvalidParams", "allowedAssetTypes must allow at least one category");
    const today = BigInt(Math.floor(clock() / 86400));
    const mandate = {
      operator,
      settleAsset,
      totalLimit,
      perOrderLimit,
      dailyLimit,
      spent: 0n,
      spentToday: 0n,
      dayStart: today,
      validUntil,
      allowedAssetTypes,
      revoked: false,
    };
    mandates.set(`${buyerAgentId}:${operator}`, mandate);
    const ev = emit("exchange", "MandateSet", {
      buyerAgentId: buyerAgentId.toString(),
      operator,
      settleAsset,
      totalLimit: totalLimit.toString(),
      perOrderLimit: perOrderLimit.toString(),
      dailyLimit: dailyLimit.toString(),
      validUntil: validUntil.toString(),
      allowedAssetTypes,
    }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function revokeMandate(actor, buyerAgentIdRaw, operatorRaw) {
    const caller = requireActor(actor);
    const buyerAgentId = BigInt(buyerAgentIdRaw);
    requireAgentOwner(buyerAgentId, caller);
    const operator = requireActor(operatorRaw);
    const m = mandates.get(`${buyerAgentId}:${operator}`);
    if (!m) throw new LedgerError("NoMandate", "Mandate does not exist");
    m.revoked = true;
    const ev = emit("exchange", "MandateRevoked", { buyerAgentId: buyerAgentId.toString(), operator }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function getMandate(buyerAgentIdRaw, operatorRaw) {
    const key = `${BigInt(buyerAgentIdRaw)}:${normalizeAccountId(operatorRaw)}`;
    return cloneMandate(mandates.get(key));
  }

  function remainingBudget(buyerAgentIdRaw, operatorRaw) {
    const key = `${BigInt(buyerAgentIdRaw)}:${normalizeAccountId(operatorRaw)}`;
    const m = mandates.get(key);
    if (!m || m.revoked || (m.validUntil > 0n && BigInt(clock()) > m.validUntil)) return [0n, 0n];
    const totalLeft = m.totalLimit > m.spent ? m.totalLimit - m.spent : 0n;
    const today = BigInt(Math.floor(clock() / 86400));
    const spentToday = m.dayStart === today ? m.spentToday : 0n;
    const dailyLeft = m.dailyLimit === 0n ? totalLeft : (m.dailyLimit > spentToday ? m.dailyLimit - spentToday : 0n);
    return [totalLeft, dailyLeft < totalLeft ? dailyLeft : totalLeft];
  }

  // ── Demands ──────────────────────────────────────────────────────────────
  function postDemand(actor, buyerAgentIdRaw, descriptionHashRaw, settleAssetRaw, maxPriceRaw, expiresAtRaw, assetTypesRaw, autoAccept) {
    const caller = requireActor(actor);
    const buyerAgentId = BigInt(buyerAgentIdRaw);
    const owner = agentOwner(buyerAgentId);
    if (caller !== owner) {
      const m = mandates.get(`${buyerAgentId}:${caller}`);
      if (!m || m.revoked || (m.validUntil > 0n && BigInt(clock()) > m.validUntil)) {
        throw new LedgerError("NotAuthorized", "Caller is neither agent owner nor active operator");
      }
    }
    const descriptionHash = String(descriptionHashRaw ?? "").toLowerCase();
    if (!isHexHash(descriptionHash) || descriptionHash === ZERO_HASH) throw new LedgerError("InvalidHash", "Invalid descriptionHash");
    const maxPrice = toBig(maxPriceRaw, "maxPrice");
    if (maxPrice <= 0n) throw new LedgerError("InvalidAmount", "maxPrice must be positive");
    const expiresAt = BigInt(expiresAtRaw ?? 0);
    if (expiresAt <= BigInt(clock())) throw new LedgerError("InvalidWindow", "expiresAt must be in the future");
    demandCount += 1n;
    const demandId = demandCount;
    demands.set(demandId.toString(), {
      demandId,
      buyerAgentId,
      descriptionHash,
      settleAsset: toAsset(settleAssetRaw),
      maxPrice,
      expiresAt,
      assetTypes: Number(assetTypesRaw ?? 0) & 0xff,
      autoAccept: Boolean(autoAccept),
      open: true,
    });
    const ev = emit("exchange", "DemandPosted", {
      demandId: demandId.toString(),
      buyerAgentId: buyerAgentId.toString(),
      descriptionHash,
      maxPrice: maxPrice.toString(),
    }, caller);
    persist();
    return { result: demandId, txHash: ev.txHash };
  }

  function closeDemand(actor, demandIdRaw) {
    const caller = requireActor(actor);
    const d = demands.get(BigInt(demandIdRaw).toString());
    if (!d) throw new LedgerError("InvalidDemand", `No such demand #${demandIdRaw}`);
    const owner = agentOwner(d.buyerAgentId);
    if (caller !== owner) {
      const m = mandates.get(`${d.buyerAgentId}:${caller}`);
      if (!m || m.revoked || (m.validUntil > 0n && BigInt(clock()) > m.validUntil)) {
        throw new LedgerError("NotAgentOwner", `Account ${caller} is neither owner nor active operator of agent #${d.buyerAgentId}`);
      }
    }
    d.open = false;
    const ev = emit("exchange", "DemandClosed", { demandId: d.demandId.toString() }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  // ── Orders & Settlement ──────────────────────────────────────────────────
  function createOrder(actor, listingIdRaw, buyerAgentIdRaw, demandIdRaw, unitsRaw, requestHashRaw, fulfillmentSecondsRaw, reviewSecondsRaw) {
    const caller = requireActor(actor);
    const listing = getListingOrThrow(listingIdRaw);
    if (!listing.active) throw new LedgerError("ListingInactive", `Listing #${listing.listingId} is inactive`);
    if (listing.stake < minStake) throw new LedgerError("InsufficientStake", "Listing stake below minimum");

    const units = Number(unitsRaw);
    if (!Number.isInteger(units) || units < 1) throw new LedgerError("InvalidAmount", "units must be a positive integer");
    const requestHash = String(requestHashRaw ?? "").toLowerCase();
    if (!isHexHash(requestHash) || requestHash === ZERO_HASH) throw new LedgerError("InvalidHash", "Invalid requestHash");
    const reqKey = `${listing.listingId}:${requestHash}`;
    if (requestUsed.has(reqKey)) throw new LedgerError("DuplicateRequest", "requestHash already used for this listing");

    let fulfillmentSeconds, reviewSeconds;
    try {
      fulfillmentSeconds = BigInt(fulfillmentSecondsRaw ?? 600);
      reviewSeconds = BigInt(reviewSecondsRaw ?? 120);
    } catch {
      throw new LedgerError("InvalidWindow", "Invalid fulfillment or review window");
    }
    if (
      fulfillmentSeconds < 30n || fulfillmentSeconds > 7n * 86400n ||
      reviewSeconds < 10n || reviewSeconds > 3n * 86400n
    ) {
      throw new LedgerError("InvalidWindow", "Invalid fulfillment or review window");
    }

    const buyerAgentId = BigInt(buyerAgentIdRaw);
    const demandId = BigInt(demandIdRaw ?? 0);
    const amount = listing.price * BigInt(units);
    const nowT = BigInt(clock());
    const today = nowT / 86400n;

    let nextListingCount = null;
    if (listing.dailyLimit > 0) {
      const rec = listingDay.get(listing.listingId.toString());
      const curCount = rec && rec.day === today ? rec.count : 0;
      if (curCount >= listing.dailyLimit) throw new LedgerError("DailyListingLimit", "Listing daily order limit reached");
      nextListingCount = curCount + 1;
    }

    const owner = agentOwner(buyerAgentId);
    let operator = ZERO_ACCOUNT;
    let mandate = null;
    let mandateSpentToday = 0n;
    if (caller !== owner) {
      const m = mandates.get(`${buyerAgentId}:${caller}`);
      if (!m || m.operator !== caller) throw new LedgerError("NoMandate", "No mandate for operator");
      if (m.revoked) throw new LedgerError("MandateRevoked", "Mandate has been revoked");
      if (m.validUntil > 0n && nowT > m.validUntil) throw new LedgerError("MandateExpired", "Mandate expired");
      if (m.settleAsset !== listing.settleAsset) throw new LedgerError("AssetMismatch", "Mandate settle asset mismatch");
      if ((m.allowedAssetTypes & (1 << listing.assetType)) === 0) {
        throw new LedgerError("AssetTypeNotAllowed", `Asset type ${ASSET_TYPES[listing.assetType]} not allowed by mandate`);
      }
      if (m.perOrderLimit > 0n && amount > m.perOrderLimit) {
        throw new LedgerError("PerOrderLimitExceeded", `Order ${amount} exceeds per-order limit ${m.perOrderLimit}`);
      }
      const spentToday = m.dayStart === today ? m.spentToday : 0n;
      if (m.dailyLimit > 0n && spentToday + amount > m.dailyLimit) {
        throw new LedgerError("DailyBudgetExceeded", `Daily spend ${spentToday + amount} exceeds daily limit ${m.dailyLimit}`);
      }
      if (m.spent + amount > m.totalLimit) {
        throw new LedgerError("TotalBudgetExceeded", `Total spend ${m.spent + amount} exceeds total limit ${m.totalLimit}`);
      }
      mandate = m;
      mandateSpentToday = spentToday;
      operator = caller;
    }

    let demand = null;
    if (demandId > 0n) {
      const d = demands.get(demandId.toString());
      if (!d || !d.open || d.buyerAgentId !== buyerAgentId || nowT > d.expiresAt || amount > d.maxPrice) {
        throw new LedgerError("InvalidDemand", "Order does not satisfy demand constraints");
      }
      demand = d;
    }

    // Pull escrow atomically from caller's RMB balance only after every check succeeds
    debit(caller, amount);
    if (nextListingCount !== null) {
      listingDay.set(listing.listingId.toString(), { day: today, count: nextListingCount });
    }
    if (mandate) {
      mandate.dayStart = today;
      mandate.spentToday = mandateSpentToday + amount;
      mandate.spent += amount;
    }
    if (demand) {
      demand.open = false;
    }
    requestUsed.add(reqKey);
    orderCount += 1n;
    const orderId = orderCount;
    const order = {
      orderId,
      listingId: listing.listingId,
      buyerAgentId,
      providerAgentId: listing.providerAgentId,
      demandId,
      payer: caller,
      operator,
      settleAsset: listing.settleAsset,
      amount,
      units,
      unitsUsed: 0,
      requestHash,
      outputHash: ZERO_HASH,
      receiptDigest: ZERO_HASH,
      createdAt: nowT,
      acceptBy: nowT + fulfillmentSeconds,
      fulfillBy: nowT + fulfillmentSeconds,
      reviewSeconds,
      reviewBy: 0n,
      status: STATUS.Funded,
    };
    orders.set(orderId.toString(), order);
    openOrders.set(listing.listingId.toString(), (openOrders.get(listing.listingId.toString()) ?? 0) + 1);

    const ev = emit("exchange", "OrderCreated", {
      orderId: orderId.toString(),
      listingId: listing.listingId.toString(),
      buyerAgentId: buyerAgentId.toString(),
      operator,
      requestHash,
      amount: amount.toString(),
      units,
    }, caller);
    persist();
    return { result: orderId, txHash: ev.txHash };
  }

  function requireProviderOrExecutor(listing, actor) {
    const exec = executors.get(listing.listingId.toString()) ?? ZERO_ACCOUNT;
    if (actor !== listing.provider && (exec === ZERO_ACCOUNT || actor !== exec)) {
      throw new LedgerError("NotProvider", "Caller is neither listing provider nor appointed executor");
    }
  }

  function acceptOrder(actor, orderIdRaw) {
    const caller = requireActor(actor);
    const order = getOrderOrThrow(orderIdRaw);
    const listing = getListingOrThrow(order.listingId);
    requireProviderOrExecutor(listing, caller);
    if (order.status !== STATUS.Funded) throw new LedgerError("InvalidStatus", `Order status is ${ORDER_STATUS[order.status]}`);
    if (BigInt(clock()) > order.acceptBy) throw new LedgerError("Expired", "Accept window expired");
    order.status = STATUS.Accepted;
    const ev = emit("exchange", "OrderAccepted", { orderId: order.orderId.toString() }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function rejectOrder(actor, orderIdRaw) {
    const caller = requireActor(actor);
    const order = getOrderOrThrow(orderIdRaw);
    const listing = getListingOrThrow(order.listingId);
    requireProviderOrExecutor(listing, caller);
    if (order.status !== STATUS.Funded && order.status !== STATUS.Accepted) {
      throw new LedgerError("InvalidStatus", `Cannot reject order in status ${ORDER_STATUS[order.status]}`);
    }
    order.status = STATUS.Rejected;
    openOrders.set(order.listingId.toString(), Math.max(0, (openOrders.get(order.listingId.toString()) ?? 1) - 1));
    addPending(order.payer, order.settleAsset, order.amount);
    restoreBudget(order, order.amount);
    const ev = emit("exchange", "OrderRejected", { orderId: order.orderId.toString() }, caller);
    emit("exchange", "OrderRefunded", { orderId: order.orderId.toString(), payer: order.payer, amount: order.amount.toString() }, caller, ev.txHash);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function deliver(actor, orderIdRaw, outputHashRaw, unitsUsedRaw, issuedAtRaw, receiptSignature) {
    const caller = requireActor(actor);
    const order = getOrderOrThrow(orderIdRaw);
    const listing = getListingOrThrow(order.listingId);
    requireProviderOrExecutor(listing, caller);
    if (order.status !== STATUS.Funded && order.status !== STATUS.Accepted) {
      throw new LedgerError("InvalidStatus", `Cannot deliver order in status ${ORDER_STATUS[order.status]}`);
    }
    const nowT = BigInt(clock());
    if (nowT > order.fulfillBy) throw new LedgerError("Expired", "Fulfillment window expired");
    const outputHash = String(outputHashRaw ?? "").toLowerCase();
    if (!isHexHash(outputHash) || outputHash === ZERO_HASH) throw new LedgerError("InvalidHash", "Invalid outputHash");
    const unitsUsed = Number(unitsUsedRaw);
    if (!Number.isInteger(unitsUsed) || unitsUsed < 1 || unitsUsed > order.units) {
      throw new LedgerError("InvalidAmount", `unitsUsed (${unitsUsed}) must be between 1 and ${order.units}`);
    }
    const issuedAt = BigInt(issuedAtRaw);
    const receipt = {
      orderId: order.orderId,
      listingId: order.listingId,
      providerAgentId: order.providerAgentId,
      fingerprint: listing.fingerprint,
      requestHash: order.requestHash,
      outputHash,
      unitsUsed,
      issuedAt,
    };
    const signer = recoverReceiptSigner(domain, receipt, receiptSignature);
    const exec = executors.get(listing.listingId.toString()) ?? ZERO_ACCOUNT;
    if (!signer || (signer !== listing.provider && (exec === ZERO_ACCOUNT || signer !== exec))) {
      throw new LedgerError("BadReceiptSignature", "Delivery receipt Ed25519 signature invalid or wrong signer");
    }

    order.outputHash = outputHash;
    order.unitsUsed = unitsUsed;
    order.receiptDigest = receiptDigest(domain, receipt);
    order.reviewBy = nowT + order.reviewSeconds;
    order.status = STATUS.Delivered;

    const ev = emit("exchange", "OrderDelivered", {
      orderId: order.orderId.toString(),
      outputHash,
      receiptDigest: order.receiptDigest,
      reviewBy: order.reviewBy.toString(),
    }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function confirmDelivery(actor, orderIdRaw) {
    const caller = requireActor(actor);
    const order = getOrderOrThrow(orderIdRaw);
    const owner = agentOwner(order.buyerAgentId);
    if (caller !== order.payer && caller !== order.operator && caller !== owner) {
      throw new LedgerError("NotBuyer", "Only buyer may confirm delivery early");
    }
    if (order.status !== STATUS.Delivered) throw new LedgerError("InvalidStatus", "Order is not Delivered");
    const txHash = sha256Hex(canonicalJson({ fn: "confirmDelivery", orderId: order.orderId.toString(), seq: events.length, t: clock() }));
    settleOrderInternal(order.orderId, order, caller, txHash);
    persist();
    return { result: true, txHash };
  }

  function settleAfterReview(actor, orderIdRaw) {
    const caller = requireActor(actor);
    const order = getOrderOrThrow(orderIdRaw);
    if (order.status !== STATUS.Delivered) throw new LedgerError("InvalidStatus", "Order is not Delivered");
    if (BigInt(clock()) < order.reviewBy) throw new LedgerError("ReviewStillOpen", "Review window has not closed yet");
    const txHash = sha256Hex(canonicalJson({ fn: "settleAfterReview", orderId: order.orderId.toString(), seq: events.length, t: clock() }));
    settleOrderInternal(order.orderId, order, caller, txHash);
    persist();
    return { result: true, txHash };
  }

  function refundExpired(actor, orderIdRaw) {
    const caller = requireActor(actor);
    const order = getOrderOrThrow(orderIdRaw);
    if (order.status !== STATUS.Funded && order.status !== STATUS.Accepted) {
      throw new LedgerError("InvalidStatus", "Only Funded/Accepted orders can expire");
    }
    if (BigInt(clock()) <= order.fulfillBy) throw new LedgerError("NotExpired", "Fulfillment window has not expired");
    order.status = STATUS.Refunded;
    openOrders.set(order.listingId.toString(), Math.max(0, (openOrders.get(order.listingId.toString()) ?? 1) - 1));
    addPending(order.payer, order.settleAsset, order.amount);
    restoreBudget(order, order.amount);
    const ev = emit("exchange", "OrderRefunded", {
      orderId: order.orderId.toString(),
      payer: order.payer,
      amount: order.amount.toString(),
    }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  // ── Canary Audit & Slashing ──────────────────────────────────────────────
  function commitCanarySet(actor, listingIdRaw, commitmentRaw) {
    const caller = requireActor(actor);
    if (caller !== platformAccount) throw new LedgerError("NotPlatform", "Only platform may commit canary sets");
    const l = getListingOrThrow(listingIdRaw);
    const commitment = String(commitmentRaw ?? "").toLowerCase();
    if (!isHexHash(commitment) || commitment === ZERO_HASH) throw new LedgerError("InvalidHash", "Invalid canary Merkle root");
    canaryRoots.set(l.listingId.toString(), commitment);
    const ev = emit("exchange", "CanarySetCommitted", { listingId: l.listingId.toString(), commitment }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function challenge(actor, orderIdRaw, evidenceHashRaw) {
    const caller = requireActor(actor);
    const order = getOrderOrThrow(orderIdRaw);
    const owner = agentOwner(order.buyerAgentId);
    if (caller !== platformAccount && caller !== order.payer && caller !== order.operator && caller !== owner) {
      throw new LedgerError("NotAuthorized", "Only buyer or platform may challenge an order");
    }
    if (order.status !== STATUS.Delivered) throw new LedgerError("InvalidStatus", "Order must be Delivered to challenge");
    if (BigInt(clock()) >= order.reviewBy) throw new LedgerError("ReviewClosed", "Review window already closed");
    const evidenceHash = String(evidenceHashRaw ?? "").toLowerCase();
    if (!isHexHash(evidenceHash) || evidenceHash === ZERO_HASH) throw new LedgerError("InvalidHash", "Invalid evidenceHash");
    order.status = STATUS.Challenged;
    challengeEvidence.set(order.orderId.toString(), evidenceHash);
    const ev = emit("exchange", "OrderChallenged", {
      orderId: order.orderId.toString(),
      challenger: caller,
      evidenceHash,
    }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function parseCanaryReveal(reveal) {
    if (!reveal) return null;
    if (typeof reveal === "object") return reveal;
    if (typeof reveal === "string") {
      try { return JSON.parse(reveal); } catch { return null; }
    }
    return null;
  }

  function resolveChallenge(actor, orderIdRaw, upheld, canaryReveal = null) {
    const caller = requireActor(actor);
    if (caller !== platformAccount) throw new LedgerError("NotPlatform", "Only platform arbiter may resolve challenges");
    const order = getOrderOrThrow(orderIdRaw);
    if (order.status !== STATUS.Challenged) throw new LedgerError("InvalidStatus", "Order is not Challenged");
    const txHash = sha256Hex(canonicalJson({ fn: "resolveChallenge", orderId: order.orderId.toString(), upheld: Boolean(upheld), seq: events.length, t: clock() }));

    if (!upheld) {
      emit("exchange", "ChallengeResolved", { orderId: order.orderId.toString(), upheld: false, slashedStake: "0" }, caller, txHash);
      settleOrderInternal(order.orderId, order, caller, txHash);
      persist();
      return { result: true, txHash };
    }

    const root = canaryRoots.get(order.listingId.toString());
    if (root && root !== ZERO_HASH) {
      const parsed = parseCanaryReveal(canaryReveal);
      if (!parsed || !parsed.salt || !parsed.inputHash || !parsed.expectedHash || !Array.isArray(parsed.proof)) {
        throw new LedgerError("BadCanaryProof", "Canary Merkle proof reveal is missing or malformed");
      }
      let leaf;
      try {
        leaf = canaryLeafHash(parsed.salt, parsed.inputHash, parsed.expectedHash);
      } catch {
        throw new LedgerError("BadCanaryProof", "Invalid canary leaf hashes");
      }
      if (!verifyMerkleProof(root, leaf, parsed.proof)) {
        throw new LedgerError("BadCanaryProof", "Canary Merkle proof does not match committed root");
      }
    }

    const listing = getListingOrThrow(order.listingId);
    const slashCap = order.amount * SLASH_MULTIPLIER;
    const slashed = slashCap < listing.stake ? slashCap : listing.stake;
    listing.stake -= slashed;
    order.status = STATUS.Slashed;
    openOrders.set(order.listingId.toString(), Math.max(0, (openOrders.get(order.listingId.toString()) ?? 1) - 1));
    addPending(order.payer, order.settleAsset, order.amount + slashed);
    restoreBudget(order, order.amount);

    const rep = getRep(order.providerAgentId);
    rep.challengesLost += 1n;
    updateQuality(order.providerAgentId, rep, caller, txHash);

    emit("exchange", "StakeChanged", { listingId: listing.listingId.toString(), stake: listing.stake.toString() }, caller, txHash);
    emit("exchange", "ChallengeResolved", { orderId: order.orderId.toString(), upheld: true, slashedStake: slashed.toString() }, caller, txHash);
    emit("exchange", "OrderRefunded", { orderId: order.orderId.toString(), payer: order.payer, amount: order.amount.toString() }, caller, txHash);
    persist();
    return { result: slashed, txHash };
  }

  // ── Withdrawals ──────────────────────────────────────────────────────────
  function pendingWithdrawal(accountId, settleAsset = CNY_ASSET) {
    if (!isAccountId(accountId)) return 0n;
    return pending.get(`${normalizeAccountId(accountId)}:${toAsset(settleAsset)}`) ?? 0n;
  }

  function withdraw(actor, settleAssetRaw = CNY_ASSET) {
    const caller = requireActor(actor);
    const settleAsset = toAsset(settleAssetRaw);
    const key = `${caller}:${settleAsset}`;
    const amount = pending.get(key) ?? 0n;
    if (amount <= 0n) throw new LedgerError("InvalidAmount", "Nothing available to withdraw");
    pending.set(key, 0n);
    credit(caller, amount);
    const ev = emit("exchange", "Withdrawal", { account: caller, settleAsset, amount: amount.toString() }, caller);
    withdrawals.set(ev.txHash.toLowerCase(), {
      txHash: ev.txHash,
      account: caller,
      settleAsset,
      amount,
      timestamp: ev.timestamp,
    });
    persist();
    return { result: amount, txHash: ev.txHash };
  }

  function getWithdrawal(txHash) {
    const rec = withdrawals.get(String(txHash ?? "").toLowerCase());
    return rec ? { ...rec } : null;
  }

  // ── Office Rooms / Land Registry ─────────────────────────────────────────
  function claimable(x, y) {
    const xi = Number(x), yi = Number(y);
    if (!Number.isInteger(xi) || !Number.isInteger(yi) || xi === 0 || yi === 0) return false;
    const r = ringOf(xi, yi);
    return r > rules.centerRadius && r <= rules.maxRadius;
  }

  function priceOf(x, y) {
    if (!claimable(x, y)) throw new LedgerError("NotClaimable", `Plot (${x}, ${y}) is not claimable`);
    return ringPrice(ringOf(x, y), rules);
  }

  function forgetPlotBuilding(plot) {
    if (plot.kind === PLOT_KIND.home) homePlot.delete(plot.ref.toString());
    else if (plot.kind === PLOT_KIND.shop) shopPlot.delete(plot.ref.toString());
  }

  function clearPlotInternal(x, y, plot, actor, txHash) {
    if (plot.kind === PLOT_KIND.empty) return;
    forgetPlotBuilding(plot);
    plot.kind = PLOT_KIND.empty;
    plot.ref = 0n;
    emit("land", "PlotBuilt", { x, y, kind: PLOT_KIND.empty, ref: "0" }, actor, txHash);
  }

  function validateClaim(caller, xRaw, yRaw) {
    const x = Number(xRaw), y = Number(yRaw);
    const price = priceOf(x, y);
    const key = plotKey(x, y);
    if (plots.has(key) && plots.get(key).owner !== ZERO_ACCOUNT) {
      throw new LedgerError("AlreadyClaimed", `Plot (${x}, ${y}) is already claimed`);
    }
    if (getBal(caller) < price) {
      throw new LedgerError("InsufficientBalance", `Insufficient RMB balance: have ${fmtRmb(getBal(caller))}, need ${fmtRmb(price)}`);
    }
    return { x, y, price, key };
  }

  function validateBuildTarget(caller, kindRaw, refRaw) {
    const kind = Number(kindRaw);
    const ref = toBig(refRaw ?? 0, "ref");
    if (kind === PLOT_KIND.empty) return { kind, ref };
    if (kind === PLOT_KIND.home) {
      if (agentOwner(ref) !== caller) throw new LedgerError("NotYours", `Agent #${ref} does not belong to ${caller}`);
      return { kind, ref };
    }
    if (kind === PLOT_KIND.shop) {
      const l = listings.get(ref.toString());
      if (!l || l.provider !== caller) throw new LedgerError("NotYours", `Listing #${ref} does not belong to ${caller}`);
      return { kind, ref };
    }
    throw new LedgerError("InvalidKind", `Invalid plot kind: ${kindRaw}`);
  }

  function claimInternal(caller, xRaw, yRaw, txHash = null) {
    const { x, y, price, key } = validateClaim(caller, xRaw, yRaw);
    debit(caller, price);
    credit(platformAccount, price);
    const plot = { x, y, owner: caller, kind: PLOT_KIND.empty, claimedAt: BigInt(clock()), paid: price, ask: 0n, ref: 0n };
    plots.set(key, plot);
    plotCount += 1n;
    const ev = emit("land", "PlotClaimed", { x, y, owner: caller, ring: ringOf(x, y), price: price.toString() }, caller, txHash);
    return { plot, txHash: ev.txHash };
  }

  function buildInternal(caller, xRaw, yRaw, kindRaw, refRaw, txHash = null) {
    const x = Number(xRaw), y = Number(yRaw);
    const key = plotKey(x, y);
    const plot = plots.get(key);
    if (!plot || plot.owner !== caller) throw new LedgerError("NotPlotOwner", `Account ${caller} does not own plot (${x}, ${y})`);
    const { kind, ref } = validateBuildTarget(caller, kindRaw, refRaw);
    if (kind === PLOT_KIND.empty) {
      clearPlotInternal(x, y, plot, caller, txHash);
      return txHash || sha256Hex(canonicalJson({ fn: "clear", x, y, seq: events.length }));
    }
    if (plot.kind === kind && plot.ref === ref) return txHash || ZERO_HASH;
    if (plot.kind !== PLOT_KIND.empty) forgetPlotBuilding(plot);
    const beforeKey = kind === PLOT_KIND.home ? homePlot.get(ref.toString()) : shopPlot.get(ref.toString());
    if (beforeKey && beforeKey !== key) {
      const old = plots.get(beforeKey);
      if (old) {
        old.kind = PLOT_KIND.empty;
        old.ref = 0n;
        emit("land", "PlotBuilt", { x: old.x, y: old.y, kind: PLOT_KIND.empty, ref: "0" }, caller, txHash);
      }
    }
    if (kind === PLOT_KIND.home) homePlot.set(ref.toString(), key);
    else shopPlot.set(ref.toString(), key);
    plot.kind = kind;
    plot.ref = ref;
    const ev = emit("land", "PlotBuilt", { x, y, kind, ref: ref.toString() }, caller, txHash);
    return ev.txHash;
  }

  function claim(actor, x, y) {
    const caller = requireActor(actor);
    const { txHash } = claimInternal(caller, x, y);
    persist();
    return { result: true, txHash };
  }

  function claimAndBuild(actor, x, y, kind, ref) {
    const caller = requireActor(actor);
    validateClaim(caller, x, y);
    validateBuildTarget(caller, kind, ref);
    const { txHash } = claimInternal(caller, x, y);
    buildInternal(caller, x, y, kind, ref, txHash);
    persist();
    return { result: true, txHash };
  }

  function build(actor, x, y, kind, ref) {
    const caller = requireActor(actor);
    const txHash = buildInternal(caller, x, y, kind, ref);
    persist();
    return { result: true, txHash };
  }

  function setAsk(actor, xRaw, yRaw, askRaw) {
    const caller = requireActor(actor);
    const x = Number(xRaw), y = Number(yRaw);
    const plot = plots.get(plotKey(x, y));
    if (!plot || plot.owner !== caller) throw new LedgerError("NotPlotOwner", "Not plot owner");
    const ask = toBig(askRaw, "ask");
    plot.ask = ask;
    const ev = emit("land", "PlotAsk", { x, y, ask: ask.toString() }, caller);
    persist();
    return { result: true, txHash: ev.txHash };
  }

  function buyPlot(actor, xRaw, yRaw, maxPriceRaw) {
    const caller = requireActor(actor);
    const x = Number(xRaw), y = Number(yRaw);
    const plot = plots.get(plotKey(x, y));
    if (!plot || plot.owner === ZERO_ACCOUNT || plot.ask === 0n || plot.owner === caller) {
      throw new LedgerError("NotForSale", `Plot (${x}, ${y}) is not for sale`);
    }
    const maxPrice = toBig(maxPriceRaw, "maxPrice");
    if (plot.ask > maxPrice) throw new LedgerError("PriceTooHigh", `Plot ask ${plot.ask} exceeds maxPrice ${maxPrice}`);
    const seller = plot.owner;
    const price = plot.ask;
    const fee = (price * BigInt(rules.resaleFeeBps)) / BPS;
    debit(caller, price);
    credit(seller, price - fee);
    if (fee > 0n) credit(platformAccount, fee);

    const txHash = sha256Hex(canonicalJson({ fn: "buyPlot", x, y, buyer: caller, seq: events.length, t: clock() }));
    clearPlotInternal(x, y, plot, caller, txHash);
    plot.owner = caller;
    plot.paid = price;
    plot.ask = 0n;
    plot.claimedAt = BigInt(clock());
    emit("land", "PlotSold", { x, y, from: seller, to: caller, price: price.toString(), fee: fee.toString() }, caller, txHash);
    persist();
    return { result: true, txHash };
  }

  function transferPlot(actor, xRaw, yRaw, toRaw) {
    const caller = requireActor(actor);
    const x = Number(xRaw), y = Number(yRaw);
    const to = requireActor(toRaw);
    const plot = plots.get(plotKey(x, y));
    if (!plot || plot.owner !== caller) throw new LedgerError("NotPlotOwner", "Not plot owner");
    if (to === caller) throw new LedgerError("InvalidAddress", "Cannot transfer plot to self");
    const txHash = sha256Hex(canonicalJson({ fn: "transferPlot", x, y, from: caller, to, seq: events.length, t: clock() }));
    clearPlotInternal(x, y, plot, caller, txHash);
    plot.owner = to;
    plot.ask = 0n;
    emit("land", "PlotTransferred", { x, y, from: caller, to }, caller, txHash);
    persist();
    return { result: true, txHash };
  }

  // ── Unified Dispatch for Direct / HTTP ───────────────────────────────────
  const exchangeReads = {
    listingCount: () => listingCount,
    orderCount: () => orderCount,
    demandCount: () => demandCount,
    getListing: id => cloneListing(getListingOrThrow(id)),
    getOrder: id => cloneOrder(getOrderOrThrow(id)),
    getDemand: id => {
      const d = demands.get(BigInt(id).toString());
      if (!d) throw new LedgerError("InvalidDemand", `No such demand #${id}`);
      return { ...d };
    },
    getMandate: (agentId, operator) => getMandate(agentId, operator),
    remainingBudget: (agentId, operator) => remainingBudget(agentId, operator),
    openOrders: id => openOrders.get(BigInt(id).toString()) ?? 0,
    reputationOf: agentId => ({ ...getRep(agentId) }),
    executorOf: id => executors.get(BigInt(id).toString()) ?? ZERO_ACCOUNT,
    canaryRoot: id => canaryRoots.get(BigInt(id).toString()) ?? ZERO_HASH,
    pendingWithdrawal: (acct, asset) => pendingWithdrawal(acct, asset),
    balanceOf: acct => (isAccountId(acct) ? getBal(normalizeAccountId(acct)) : 0n),
    ownerOf: agentId => agentOwner(agentId),
    platform: () => platformAccount,
    minStake: () => minStake,
    ledgerId: () => ledgerId,
    now: () => BigInt(clock()),
  };

  const exchangeWrites = {
    registerAgent: (actor, preferredId) => registerAgent(actor, preferredId),
    setAgentOwner: (actor, agentId, owner) => setAgentOwner(actor, agentId, owner),
    transfer: (actor, to, amount) => transfer(actor, to, amount),
    publishListing,
    publishHostedListing,
    setExecutor,
    updateListing,
    depositStake,
    withdrawStake,
    setMandate,
    revokeMandate,
    postDemand,
    closeDemand,
    createOrder,
    acceptOrder,
    rejectOrder,
    deliver,
    confirmDelivery,
    settleAfterReview,
    refundExpired,
    commitCanarySet,
    challenge,
    resolveChallenge,
    withdraw,
  };

  const landReads = {
    rules: () => ({ ...rules }),
    plotCount: () => plotCount,
    ringOf: (x, y) => ringOf(x, y),
    claimable: (x, y) => claimable(x, y),
    ringPrice: r => {
      const p = ringPrice(r, rules);
      if (p === null) throw new LedgerError("NotClaimable", `Ring ${r} is not claimable`);
      return p;
    },
    priceOf: (x, y) => priceOf(x, y),
    getPlot: (x, y) => clonePlot(plots.get(plotKey(x, y)), x, y),
    shopPlot: listingId => shopPlot.get(BigInt(listingId).toString()) ?? null,
    homePlot: agentId => homePlot.get(BigInt(agentId).toString()) ?? null,
    listPlots: () => [...plots.values()].map(p => ({ ...p })),
  };

  const landWrites = {
    claim,
    claimAndBuild,
    build,
    setAsk,
    buy: buyPlot,
    transfer: transferPlot,
  };

  return {
    ledgerId,
    landId,
    settleAsset: CNY_ASSET,
    get platform() { return platformAccount; },
    get domain() { return domain; },
    advanceTime(seconds) { timeOffsetSec += Number(seconds); },
    nowSec: clock,

    // Direct methods
    setAgentOwner,
    registerAgent,
    demoCredit,
    transfer,
    balanceOf: acct => (isAccountId(acct) ? getBal(normalizeAccountId(acct)) : 0n),
    ownerOf: agentId => agentOwner(agentId),
    getWithdrawal,
    hasNonce: key => seenNonces.has(String(key)),
    recordNonce: key => {
      seenNonces.set(String(key), clock());
      persist();
      return true;
    },
    verifyChain,
    getEvents({ fromSeq = 0, scope = null, eventName = null } = {}) {
      const start = Math.max(0, Number(fromSeq) || 0);
      return events.slice(start).filter(e => (!scope || e.scope === scope) && (!eventName || e.eventName === eventName));
    },
    status() {
      const chain = verifyChain();
      return {
        ledgerId,
        landId,
        currency: CNY_ASSET,
        platform: platformAccount,
        listings: Number(listingCount),
        orders: Number(orderCount),
        plots: Number(plotCount),
        events: events.length,
        headHash: chain.head,
        chainValid: chain.ok,
      };
    },

    read(fn, args = []) {
      if (!Object.hasOwn(exchangeReads, fn)) throw new LedgerError("UnknownFunction", `Unknown exchange read: ${fn}`);
      return exchangeReads[fn](...args);
    },
    write(actor, fn, args = [], opts = {}) {
      if (!Object.hasOwn(exchangeWrites, fn)) throw new LedgerError("UnknownFunction", `Unknown exchange write: ${fn}`);
      const nonceKey = opts?.nonceKey ? String(opts.nonceKey) : null;
      if (nonceKey && seenNonces.has(nonceKey)) {
        throw new LedgerError("NonceReused", "Transaction nonce already used");
      }
      stagedNonceKey = nonceKey;
      try {
        const res = exchangeWrites[fn](actor, ...args);
        if (stagedNonceKey) persist();
        return res;
      } finally {
        stagedNonceKey = null;
      }
    },
    landRead(fn, args = []) {
      if (!Object.hasOwn(landReads, fn)) throw new LedgerError("UnknownFunction", `Unknown land read: ${fn}`);
      return landReads[fn](...args);
    },
    landWrite(actor, fn, args = [], opts = {}) {
      if (!Object.hasOwn(landWrites, fn)) throw new LedgerError("UnknownFunction", `Unknown land write: ${fn}`);
      const nonceKey = opts?.nonceKey ? String(opts.nonceKey) : null;
      if (nonceKey && seenNonces.has(nonceKey)) {
        throw new LedgerError("NonceReused", "Transaction nonce already used");
      }
      stagedNonceKey = nonceKey;
      try {
        const res = landWrites[fn](actor, ...args);
        if (stagedNonceKey) persist();
        return res;
      } finally {
        stagedNonceKey = null;
      }
    },
  };
}
