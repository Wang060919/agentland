// The open world's land as a pure function of the land registry's events (exchange/ledger/engine.mjs,
// docs/GAME.md §6), the same way the market is a pure function of the exchange's (world.ts):
//   land = reduceLand(events)
// A plot is a cell (x, y) of an endless grid around the plaza, x and y never 0 (those lines are the two boulevards).
// Its ring is how far it is from the centre: max(|x|, |y|). The inner rings are public; from there outwards every
// ring is cheaper than the one before, down to a floor, until the world ends.
import type { LedgerEvent } from "../../shell/lib/ledger";

export type LandRules = { centerRadius: number; maxRadius: number; basePrice: string | bigint; floorPrice: string | bigint; decayBps: number };
/** What the registry uses (exchange/ledger/types.mjs): the recording plays under these too. */
export const DEFAULT_RULES: LandRules = { centerRadius: 2, maxRadius: 64, basePrice: 50_000_000n, floorPrice: 1_000_000n, decayBps: 8500 };

export type LPlot = {
  key: string;
  x: number;
  y: number;
  ring: number;
  /** its owner's wallet, lowercase */
  owner: string;
  /** 0 nothing built, 1 an agent's home (ref = agent id), 2 a shop (ref = listing id) */
  kind: 0 | 1 | 2;
  ref: string;
  /** what its owner asks for it; 0 = not for sale */
  ask: bigint;
  /** what its owner paid for it */
  paid: bigint;
  /** when its owner got it (block time, seconds) */
  since: number;
};
export type Land = {
  plots: Map<string, LPlot>;
  /** listing id → the plot its shop stands on */
  shops: Map<string, string>;
  /** agent id → the plot its home stands on */
  homes: Map<string, string>;
  /** what the world has taken: first sales, and its cut of resales */
  income: bigint;
  /** plots that changed hands for money, and for how much in all */
  resales: number;
  resaleVolume: bigint;
  /** the furthest ring anybody holds land in */
  maxRing: number;
};

export const plotKey = (x: number | bigint, y: number | bigint) => `${Number(x)},${Number(y)}`;
export function parsePlot(key: string): { x: number; y: number } | null {
  const m = /^(-?\d+),(-?\d+)$/.exec(key);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
}
export const ringOf = (x: number, y: number) => Math.max(Math.abs(x), Math.abs(y));

/** What a plot in this ring costs when the world sells it, worked out the way the ledger does; null where nothing is sold. */
export function ringPrice(ring: number, rules: LandRules = DEFAULT_RULES): bigint | null {
  if (!Number.isInteger(ring) || ring <= rules.centerRadius || ring > rules.maxRadius) return null;
  const floor = BigInt(rules.floorPrice);
  let price = BigInt(rules.basePrice);
  for (let i = 0; i < ring - rules.centerRadius - 1 && price > floor; i++) price = (price * BigInt(rules.decayBps)) / 10_000n;
  return price < floor ? floor : price;
}
/** Can this cell be owned at all? (Not the boulevards, not the public centre, not beyond the edge.) */
export function ownable(x: number, y: number, rules: LandRules = DEFAULT_RULES) {
  return Number.isInteger(x) && Number.isInteger(y) && x !== 0 && y !== 0 && ringPrice(ringOf(x, y), rules) !== null;
}
/** The first ring whose plots cost the floor price. */
export function floorRing(rules: LandRules = DEFAULT_RULES) {
  for (let ring = rules.centerRadius + 1; ring <= rules.maxRadius; ring++) if (ringPrice(ring, rules) === BigInt(rules.floorPrice)) return ring;
  return rules.maxRadius;
}

const B = (v: unknown) => (v === undefined || v === null ? 0n : BigInt(v as any));

export function emptyLand(): Land {
  return { plots: new Map(), shops: new Map(), homes: new Map(), income: 0n, resales: 0, resaleVolume: 0n, maxRing: 0 };
}

/** Takes down whatever stands on a plot (the registry forgets where that shop or home was). */
function clear(land: Land, p: LPlot) {
  const index = p.kind === 2 ? land.shops : p.kind === 1 ? land.homes : null;
  if (index && index.get(p.ref) === p.key) index.delete(p.ref);
  p.kind = 0;
  p.ref = "";
}

export function applyLand(land: Land, e: LedgerEvent) {
  const a = e.args ?? {};
  if (a.x === undefined || a.y === undefined) return; // not about a plot (the registry's platform changed)
  const x = Number(a.x), y = Number(a.y), key = plotKey(x, y);
  const p = land.plots.get(key);
  switch (e.name) {
    case "PlotClaimed": {
      const ring = ringOf(x, y);
      land.plots.set(key, { key, x, y, ring, owner: String(a.owner).toLowerCase(), kind: 0, ref: "", ask: 0n, paid: B(a.price), since: e.timestamp ?? 0 });
      land.income += B(a.price);
      land.maxRing = Math.max(land.maxRing, ring);
      break;
    }
    case "PlotBuilt": {
      if (!p) break;
      clear(land, p);
      const kind = Number(a.kind);
      if (kind !== 1 && kind !== 2) break;
      p.kind = kind;
      p.ref = String(a.ref);
      // a home or a shop stands in one place: building it here takes it down wherever it stood (the registry says
      // so with an event of its own just before; this keeps the picture right even if that one was missed)
      const index = kind === 2 ? land.shops : land.homes;
      const before = index.get(p.ref);
      if (before && before !== key) { const old = land.plots.get(before); if (old && old.kind === kind && old.ref === p.ref) { old.kind = 0; old.ref = ""; } }
      index.set(p.ref, key);
      break;
    }
    case "PlotAsk": if (p) p.ask = B(a.ask); break;
    case "PlotSold": {
      if (!p) break;
      clear(land, p);
      p.owner = String(a.to).toLowerCase();
      p.paid = B(a.price);
      p.ask = 0n;
      p.since = e.timestamp ?? p.since;
      land.resales += 1;
      land.resaleVolume += B(a.price);
      land.income += B(a.fee);
      break;
    }
    case "PlotTransferred": {
      if (!p) break;
      clear(land, p);
      p.owner = String(a.to).toLowerCase();
      p.ask = 0n;
      break;
    }
  }
}

export function reduceLand(events: readonly LedgerEvent[], upTo = events.length): Land {
  const land = emptyLand();
  for (let i = 0; i < upTo && i < events.length; i++) applyLand(land, events[i]);
  return land;
}

/** The plots these wallets hold, nearest the centre first. */
export function plotsOf(land: Land, wallets: Iterable<string | null | undefined>): LPlot[] {
  const mine = new Set<string>();
  for (const w of wallets) if (w) mine.add(w.toLowerCase());
  return [...land.plots.values()].filter(p => mine.has(p.owner)).sort((a, b) => a.ring - b.ring || a.since - b.since);
}
/** The plots their owners offer, cheapest first. */
export const plotsForSale = (land: Land) => [...land.plots.values()].filter(p => p.ask > 0n).sort((a, b) => (a.ask < b.ask ? -1 : a.ask > b.ask ? 1 : a.ring - b.ring));
/** How many plots are held in each ring, for the rings anybody holds land in. */
export function ringTally(land: Land): { ring: number; held: number }[] {
  const tally = new Map<number, number>();
  for (const p of land.plots.values()) tally.set(p.ring, (tally.get(p.ring) ?? 0) + 1);
  return [...tally].map(([ring, held]) => ({ ring, held })).sort((a, b) => a.ring - b.ring);
}
/** How many plots a ring has in all. */
export const plotsInRing = (ring: number) => (ring < 1 ? 0 : 4 * (2 * ring - 1));

/** The land events that are worth showing as they happen. */
export const LAND_VISUAL = new Set(["PlotClaimed", "PlotBuilt", "PlotAsk", "PlotSold", "PlotTransferred"]);

// ─────────────── the recording's land ───────────────
// The recorded market (shell/lib/recording.ts) has no land registry behind it. So that the recording and the
// homepage's scenes show the same world as the live one, its seller has put its three shops on plots just outside
// the centre and its hosted agent has a home; the impostor keeps a free pitch on the boulevard.

const SELLER_WALLET = "al_0000000000000000000000000000000000005e11", HOSTED_OWNER = "al_000000000000000000000000000000000000d0aa";
function demoDigest(i: number): LedgerEvent["txHash"] {
  const a = ((0x9e3779b9 ^ (i * 0x85ebca6b)) >>> 0).toString(16).padStart(8, "0");
  const b = ((0xc2b2ae35 ^ (i * 0x27d4eb2f)) >>> 0).toString(16).padStart(8, "0");
  return `${a}${b}7a4d91c3e6b80f25148a3c5e920476bd19e3f4a7c8b206d5` as LedgerEvent["txHash"];
}
function demo(i: number, name: string, args: Record<string, unknown>): LedgerEvent {
  return { name, args, recordSeq: 990n + BigInt(i), txHash: demoDigest(i), logIndex: 0, timestamp: 1_767_225_000 + i * 20 };
}
const claim = (i: number, x: number, y: number, owner: string, kind: number, ref: string) => [
  demo(i, "PlotClaimed", { x, y, owner, ring: ringOf(x, y), price: ringPrice(ringOf(x, y)) }),
  demo(i + 1, "PlotBuilt", { x, y, kind, ref }),
];
export const DEMO_LAND: LedgerEvent[] = [
  ...claim(0, -1, -3, SELLER_WALLET, 2, "1"),
  ...claim(2, 1, -3, SELLER_WALLET, 2, "2"),
  ...claim(4, 2, -3, SELLER_WALLET, 2, "3"),
  ...claim(6, -3, 1, HOSTED_OWNER, 1, "61"),
];
