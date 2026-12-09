// World mode · the map is a pure function of the ledger's event log.
//   world = reduceWorld(events.slice(0, cursor))
// Nothing on the map exists unless an event put it there, which is what makes replay possible:
// set cursor to 0 and step forward to watch the market's whole history. Every event the exchange emits is
// read here (docs/GAME.md §3); what an event cannot say (names, node status, audits, owners) comes from the
// services, in world/data/feed.ts.
import type { LedgerEvent } from "../../shell/lib/ledger";

const isZeroAccount = (v?: string | null) => !v || /^al_0{40}$/i.test(v) || /^0x0{40}$/i.test(v);

export type WListing = {
  id: string; // ledger listing id
  seller: string; // provider agent id
  assetType: number;
  price: bigint;
  settleAsset: string;
  stake: bigint;
  canary: boolean;
  active: boolean;
  dailyLimit: number; // orders per UTC day, 0 = unlimited
  /** the hosting executor that may serve its orders and sign receipts (ExecutorSet), null = the seller itself */
  executor: string | null;
  open: number; // orders paid, not yet delivered
  review: number; // delivered, in the review window
  challenged: number;
  settled: number;
  slashed: number;
  accepted: number; // orders the seller took on (OrderAccepted)
  rejected: number; // orders the seller turned down (OrderRejected, refunded in full)
  createdAt: number; // block time, seconds
};
export type WSeller = { id: string; listings: string[]; sold: number; lost: number; qualityBps: number; earned: bigint };
/** One budget an owner signed for one account (the agent's session account, or an outside agent's). */
export type WMandate = { operator: string; settleAsset: string; total: bigint; perOrder: bigint; daily: bigint; validUntil: bigint; spent: bigint; revoked: boolean };
export type WBuyer = {
  id: string;
  /** every account that may spend for this agent, by address (lowercase) */
  mandates: Map<string, WMandate>;
  // the budget as one figure, over the mandates that are not revoked
  hasMandate: boolean;
  revoked: boolean; // had budgets, all revoked
  total: bigint;
  perOrder: bigint;
  validUntil: bigint;
  spent: bigint; // net of refunds, over all its orders
  orders: number;
  awaiting: number; // delivered orders waiting for review
  at: string | null; // listing id the agent is standing at (latest undelivered order), null = home
  demand: { id: string; maxPrice: bigint } | null; // its latest open demand
};
export type WOrderStatus = "open" | "review" | "challenged" | "settled" | "refunded" | "slashed";
export type WOrder = {
  id: string;
  listing: string;
  buyer: string;
  seller: string;
  /** who paid: the agent's owner directly ("owner"), or a wallet spending a budget (its address) */
  operator: string;
  amount: bigint;
  units: number;
  status: WOrderStatus;
  accepted: boolean;
  rejected: boolean;
  refunded: bigint; // back to the payer so far (a metered order's unused part, or all of it)
  createdAt: number;
};
export type WDemand = { id: string; buyer: string; maxPrice: bigint; open: boolean; at: number };
/** Everything two agents have done with each other, buyer → seller. */
export type Relation = { buyer: string; seller: string; orders: number; settled: number; refunded: number; challenged: number; slashed: number; volume: bigint; last: number };
export type World = {
  listings: Map<string, WListing>;
  sellers: Map<string, WSeller>;
  buyers: Map<string, WBuyer>;
  orders: Map<string, WOrder>;
  demands: Map<string, WDemand>;
  relations: Map<string, Relation>;
  /** money taken out of the contract: earnings, refunds, payouts */
  withdrawals: { account: string; settleAsset: string; amount: bigint; at: number }[];
  locked: bigint; // sitting in escrow right now
  fees: bigint; // platform's 5% so far
  collab: bigint; // collaborators' 5% so far
  volume: bigint;
  caught: number;
  orderCount: number;
  platform: string | null; // PlatformUpdated
  stakeRules: { minStakeMultiplier: number; slashMultiplier: number } | null; // StakeParamsUpdated
  /** every agent id the exchange has seen */
  agents: Set<string>;
};

const S = (v: unknown) => String(v);
/** An amount from an event. A missing older field reads as zero instead of stopping the town. */
const B = (v: unknown) => (v === undefined || v === null ? 0n : BigInt(v as any));
const key = (buyer: string, seller: string) => `${buyer}>${seller}`;

function buyerOf(w: World, id: string): WBuyer {
  let b = w.buyers.get(id);
  if (!b) {
    b = { id, mandates: new Map(), hasMandate: false, revoked: false, total: 0n, perOrder: 0n, validUntil: 0n, spent: 0n, orders: 0, awaiting: 0, at: null, demand: null };
    w.buyers.set(id, b);
    w.agents.add(id);
  }
  return b;
}
function sellerOf(w: World, id: string): WSeller {
  let s = w.sellers.get(id);
  if (!s) { s = { id, listings: [], sold: 0, lost: 0, qualityBps: 0, earned: 0n }; w.sellers.set(id, s); w.agents.add(id); }
  return s;
}
function relationOf(w: World, buyer: string, seller: string, at: number): Relation {
  let r = w.relations.get(key(buyer, seller));
  if (!r) { r = { buyer, seller, orders: 0, settled: 0, refunded: 0, challenged: 0, slashed: 0, volume: 0n, last: at }; w.relations.set(key(buyer, seller), r); }
  r.last = Math.max(r.last, at);
  return r;
}
/** Where a buyer's agent stands: at the shop of its latest undelivered order, otherwise home. */
function relocate(w: World, buyerId: string) {
  const b = w.buyers.get(buyerId);
  if (!b) return;
  let at: string | null = null;
  for (const o of w.orders.values()) if (o.buyer === buyerId && o.status === "open") at = o.listing;
  b.at = at;
}
/** The budget as one figure: the mandates that are not revoked, added up. */
function sumUp(b: WBuyer) {
  const live = [...b.mandates.values()].filter(m => !m.revoked);
  b.hasMandate = live.length > 0;
  b.revoked = b.mandates.size > 0 && !live.length;
  b.total = live.reduce((t, m) => t + m.total, 0n);
  b.perOrder = live.reduce((t, m) => (m.perOrder > t ? m.perOrder : t), 0n);
  b.validUntil = live.reduce((t, m) => (m.validUntil > t ? m.validUntil : t), 0n);
}
function demandOf(w: World, b: WBuyer) {
  const open = [...w.demands.values()].filter(d => d.buyer === b.id && d.open);
  const last = open.at(-1);
  b.demand = last ? { id: last.id, maxPrice: last.maxPrice } : null;
}

export function applyEvent(w: World, e: LedgerEvent) {
  const a = e.args ?? {};
  const at = e.timestamp ?? 0;
  switch (e.name) {
    case "ListingPublished": {
      const id = S(a.listingId), seller = S(a.providerAgentId);
      w.listings.set(id, { id, seller, assetType: Number(a.assetType), price: B(a.price), settleAsset: S(a.settleAsset), stake: 0n, canary: false, active: true, dailyLimit: 0, executor: null, open: 0, review: 0, challenged: 0, settled: 0, slashed: 0, accepted: 0, rejected: 0, createdAt: at });
      sellerOf(w, seller).listings.push(id);
      break;
    }
    case "ListingUpdated": { const l = w.listings.get(S(a.listingId)); if (l) { l.price = B(a.price); l.dailyLimit = Number(a.dailyLimit); l.active = Boolean(a.active); } break; }
    case "StakeChanged": { const l = w.listings.get(S(a.listingId)); if (l) l.stake = B(a.stake); break; }
    case "ExecutorSet": { const l = w.listings.get(S(a.listingId)); if (l) l.executor = a.executor == null || isZeroAccount(S(a.executor)) ? null : S(a.executor); break; }
    case "CanarySetCommitted": { const l = w.listings.get(S(a.listingId)); if (l) l.canary = true; break; }
    case "ReputationUpdated": { const s = sellerOf(w, S(a.providerAgentId)); s.sold = Number(a.totalSold); s.lost = Number(a.challengesLost); s.qualityBps = Number(a.qualityScoreBps); break; }
    case "MandateSet": {
      const b = buyerOf(w, S(a.buyerAgentId)), operator = S(a.operator).toLowerCase();
      const before = b.mandates.get(operator);
      // signing again changes the limits; what was already spent stays spent
      b.mandates.set(operator, { operator, settleAsset: S(a.settleAsset), total: B(a.totalLimit), perOrder: B(a.perOrderLimit), daily: B(a.dailyLimit), validUntil: B(a.validUntil), spent: before?.spent ?? 0n, revoked: false });
      sumUp(b);
      break;
    }
    case "MandateRevoked": {
      const b = buyerOf(w, S(a.buyerAgentId)), m = b.mandates.get(S(a.operator).toLowerCase());
      if (m) m.revoked = true;
      sumUp(b);
      break;
    }
    case "DemandPosted": {
      const b = buyerOf(w, S(a.buyerAgentId));
      w.demands.set(S(a.demandId), { id: S(a.demandId), buyer: b.id, maxPrice: B(a.maxPrice), open: true, at });
      demandOf(w, b);
      break;
    }
    case "DemandClosed": {
      const d = w.demands.get(S(a.demandId));
      if (d) { d.open = false; const b = w.buyers.get(d.buyer); if (b) demandOf(w, b); }
      break;
    }
    case "OrderCreated": {
      const id = S(a.orderId), listing = S(a.listingId), buyer = S(a.buyerAgentId), amount = B(a.amount);
      const l = w.listings.get(listing);
      const seller = l?.seller ?? "";
      const operator = a.operator == null || isZeroAccount(S(a.operator)) ? "owner" : S(a.operator).toLowerCase();
      w.orders.set(id, { id, listing, buyer, seller, operator, amount, units: Number(a.units ?? 1), status: "open", accepted: false, rejected: false, refunded: 0n, createdAt: at });
      const b = buyerOf(w, buyer); b.spent += amount; b.orders += 1;
      const m = b.mandates.get(operator); if (m) m.spent += amount;
      if (l) l.open += 1;
      if (seller) { const r = relationOf(w, buyer, seller, at); r.orders += 1; }
      w.locked += amount; w.orderCount += 1;
      relocate(w, buyer);
      break;
    }
    case "OrderAccepted": {
      const o = w.orders.get(S(a.orderId)); if (!o) break;
      o.accepted = true;
      const l = w.listings.get(o.listing); if (l) l.accepted += 1;
      break;
    }
    case "OrderRejected": {
      // the refund came just before (OrderRefunded), so the order is already closed
      const o = w.orders.get(S(a.orderId)); if (!o) break;
      o.rejected = true;
      const l = w.listings.get(o.listing); if (l) l.rejected += 1;
      break;
    }
    case "OrderDelivered": {
      const o = w.orders.get(S(a.orderId)); if (!o || o.status !== "open") break;
      o.status = "review";
      const l = w.listings.get(o.listing); if (l) { l.open -= 1; l.review += 1; }
      buyerOf(w, o.buyer).awaiting += 1;
      relocate(w, o.buyer);
      break;
    }
    case "OrderChallenged": {
      const o = w.orders.get(S(a.orderId)); if (!o || o.status !== "review") break;
      o.status = "challenged";
      const l = w.listings.get(o.listing); if (l) { l.review -= 1; l.challenged += 1; }
      buyerOf(w, o.buyer).awaiting -= 1;
      if (o.seller) relationOf(w, o.buyer, o.seller, at).challenged += 1;
      break;
    }
    case "OrderRefunded": {
      // Emitted for: full refund (reject / expiry / slash) and the unused part of a metered order.
      const o = w.orders.get(S(a.orderId)); if (!o) break;
      const amount = B(a.amount);
      o.refunded += amount;
      buyerOf(w, o.buyer).spent -= amount;
      if (o.status === "open" && amount === o.amount) {
        o.status = "refunded"; w.locked -= o.amount;
        const l = w.listings.get(o.listing); if (l) l.open -= 1;
        if (o.seller) relationOf(w, o.buyer, o.seller, at).refunded += 1;
        relocate(w, o.buyer);
      }
      break;
    }
    case "OrderSettled": {
      const o = w.orders.get(S(a.orderId)); if (!o) break;
      const l = w.listings.get(o.listing);
      if (o.status === "review") { if (l) l.review -= 1; buyerOf(w, o.buyer).awaiting -= 1; }
      if (o.status === "challenged" && l) l.challenged -= 1;
      o.status = "settled"; w.locked -= o.amount;
      const paid = B(a.providerAmount) + B(a.collaboratorAmount) + B(a.platformAmount);
      if (l) { l.settled += 1; sellerOf(w, l.seller).earned += B(a.providerAmount); }
      if (o.seller) { const r = relationOf(w, o.buyer, o.seller, at); r.settled += 1; r.volume += paid; }
      w.fees += B(a.platformAmount);
      w.collab += B(a.collaboratorAmount);
      w.volume += paid;
      break;
    }
    case "ChallengeResolved": {
      if (!a.upheld) break; // rejected challenge → OrderSettled follows
      const o = w.orders.get(S(a.orderId)); if (!o) break;
      const l = w.listings.get(o.listing);
      if (o.status === "challenged" && l) l.challenged -= 1;
      o.status = "slashed"; w.locked -= o.amount; w.caught += 1;
      if (l) l.slashed += 1;
      if (o.seller) relationOf(w, o.buyer, o.seller, at).slashed += 1;
      break;
    }
    case "Withdrawal": { w.withdrawals.push({ account: S(a.account).toLowerCase(), settleAsset: S(a.settleAsset), amount: B(a.amount), at }); break; }
    case "PlatformUpdated": { w.platform = S(a.next); break; }
    case "StakeParamsUpdated": { w.stakeRules = { minStakeMultiplier: Number(a.minStakeMultiplier), slashMultiplier: Number(a.slashMultiplier) }; break; }
  }
}

export function emptyWorld(): World {
  return { listings: new Map(), sellers: new Map(), buyers: new Map(), orders: new Map(), demands: new Map(), relations: new Map(), withdrawals: [], locked: 0n, fees: 0n, collab: 0n, volume: 0n, caught: 0, orderCount: 0, platform: null, stakeRules: null, agents: new Set() };
}

export function reduceWorld(events: LedgerEvent[], upTo: number): World {
  const w = emptyWorld();
  for (let i = 0; i < upTo && i < events.length; i++) applyEvent(w, events[i]);
  return w;
}

// ─────────────── agents with each other ───────────────

export type Bond = "regular" | "dispute" | "new" | "none";
/** How a buyer and a seller stand with each other, from everything they have done (docs/GAME.md §4). */
export function bondOf(r: Relation | undefined): Bond {
  if (!r || !r.orders) return "none";
  if (r.challenged || r.slashed) return "dispute";
  return r.settled >= 2 ? "regular" : "new";
}
export const relation = (w: World, buyer: string, seller: string) => w.relations.get(key(buyer, seller));
/** Everything one agent has done with others, both as buyer and as seller. */
export function relationsOf(w: World, agent: string): Relation[] {
  return [...w.relations.values()].filter(r => r.buyer === agent || r.seller === agent).sort((a, b) => b.last - a.last);
}
/** The agents an event is about: whose screen it belongs on first. */
export function agentsIn(e: LedgerEvent, w: World): string[] {
  const a = e.args ?? {};
  const ids = new Set<string>();
  if (a.buyerAgentId !== undefined) ids.add(S(a.buyerAgentId));
  if (a.providerAgentId !== undefined) ids.add(S(a.providerAgentId));
  if (a.orderId !== undefined) { const o = w.orders.get(S(a.orderId)); if (o) { ids.add(o.buyer); if (o.seller) ids.add(o.seller); } }
  if (a.listingId !== undefined) { const l = w.listings.get(S(a.listingId)); if (l) ids.add(l.seller); }
  if (a.demandId !== undefined) { const d = w.demands.get(S(a.demandId)); if (d) ids.add(d.buyer); }
  return [...ids];
}

/** Which events are worth pausing on while playing. */
export const VISUAL = new Set(["MandateSet", "MandateRevoked", "DemandPosted", "DemandClosed", "OrderCreated", "OrderAccepted", "OrderRejected", "OrderDelivered", "OrderSettled", "OrderRefunded", "OrderChallenged", "ChallengeResolved", "CanarySetCommitted", "ListingPublished", "ListingUpdated", "StakeChanged", "ExecutorSet", "Withdrawal"]);
