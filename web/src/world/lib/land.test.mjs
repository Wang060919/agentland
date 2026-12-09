// The open world's land (land.ts) is a pure function of the land registry's events. These cases pin down that it
// says what the registry itself would say: who holds which plot, what stands on it, what it costs, and that a shop
// or a home is only ever in one place.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { LAND_RULES, ringPrice as ledgerPrice } from "../../../../exchange/ledger/types.mjs";

const strips = Boolean(process.features?.typescript);
const L = strips ? await import("./land.ts") : {};
const test = (name, fn) => nodeTest(name, { skip: !strips && "needs Node 23.6+ to read TypeScript" }, fn);

const A = "al_00000000000000000000000000000000000000Aa", B = "al_00000000000000000000000000000000000000bB";
let n = 0;
const ev = (name, args) => ({ name, args, recordSeq: BigInt(++n), txHash: `0x${n.toString(16).padStart(64, "0")}`, logIndex: 0, timestamp: 1000 + n });
const claimed = (x, y, owner, price = 50_000_000n) => ev("PlotClaimed", { x, y, owner, ring: Math.max(Math.abs(x), Math.abs(y)), price });

test("prices are the registry's own, ring by ring", () => {
  assert.deepEqual(L.DEFAULT_RULES, {
    centerRadius: LAND_RULES.centerRadius,
    maxRadius: LAND_RULES.maxRadius,
    basePrice: LAND_RULES.basePrice,
    floorPrice: LAND_RULES.floorPrice,
    decayBps: LAND_RULES.decayBps,
  });
  for (let ring = 0; ring <= LAND_RULES.maxRadius + 2; ring++) assert.equal(L.ringPrice(ring), ledgerPrice(ring), `ring ${ring}`);
  assert.equal(L.ringPrice(3), 50_000_000n);
  assert.equal(L.ringPrice(4), 42_500_000n);
  assert.ok(L.ringPrice(5) < L.ringPrice(4), "further out is cheaper");
  assert.equal(L.ringPrice(64), 1_000_000n);
  assert.equal(L.ringPrice(L.floorRing()), 1_000_000n);
  assert.ok(L.ringPrice(L.floorRing() - 1) > 1_000_000n);
  assert.equal(L.ringPrice(2), null, "the centre is not for sale");
  assert.equal(L.ringPrice(65), null, "nor is anything beyond the edge");
});

test("only cells off the boulevards, outside the centre and inside the world can be owned", () => {
  assert.equal(L.ownable(3, -1), true);
  assert.equal(L.ownable(-64, 64), true);
  assert.equal(L.ownable(0, 5), false);
  assert.equal(L.ownable(5, 0), false);
  assert.equal(L.ownable(2, -2), false);
  assert.equal(L.ownable(65, 1), false);
  assert.equal(L.ownable(3.5, 1), false);
  assert.equal(L.plotsInRing(1), 4);
  assert.equal(L.plotsInRing(3), 20);
  let all = 0;
  for (let ring = 1; ring <= 64; ring++) all += L.plotsInRing(ring);
  assert.equal(all, 128 * 128, "every cell of the grid is in exactly one ring");
});

test("a claim, a shop, a home: the land says who holds what and what stands where", () => {
  const land = L.reduceLand([
    claimed(3, -1, A), ev("PlotBuilt", { x: 3, y: -1, kind: 2, ref: 7n }),
    claimed(-4, 2, B, 42_500_000n), ev("PlotBuilt", { x: -4, y: 2, kind: 1, ref: 61n }),
    claimed(5, 5, A, 36_125_000n),
  ]);
  assert.equal(land.plots.size, 3);
  assert.deepEqual({ ...land.plots.get("3,-1"), since: 0 }, { key: "3,-1", x: 3, y: -1, ring: 3, owner: A.toLowerCase(), kind: 2, ref: "7", ask: 0n, paid: 50_000_000n, since: 0 });
  assert.equal(land.shops.get("7"), "3,-1");
  assert.equal(land.homes.get("61"), "-4,2");
  assert.equal(land.income, 50_000_000n + 42_500_000n + 36_125_000n);
  assert.equal(land.maxRing, 5);
  assert.deepEqual(L.plotsOf(land, [A]).map(p => p.key), ["3,-1", "5,5"]);
  assert.deepEqual(L.plotsOf(land, [null, B.toUpperCase().replace("AL_", "al_")]).map(p => p.key), ["-4,2"]);
  assert.deepEqual(L.ringTally(land), [{ ring: 3, held: 1 }, { ring: 4, held: 1 }, { ring: 5, held: 1 }]);
});

test("a shop built on another plot leaves the first one empty", () => {
  const events = [claimed(3, -1, A), ev("PlotBuilt", { x: 3, y: -1, kind: 2, ref: 7n }), claimed(4, 1, A), ev("PlotBuilt", { x: 3, y: -1, kind: 0, ref: 0n }), ev("PlotBuilt", { x: 4, y: 1, kind: 2, ref: 7n })];
  const land = L.reduceLand(events);
  assert.equal(land.shops.get("7"), "4,1");
  assert.equal(land.plots.get("3,-1").kind, 0);
  assert.equal(land.plots.get("4,1").ref, "7");
  // the same picture even if the registry's "cleared" event for the old plot was not seen
  const missed = L.reduceLand(events.filter((_, i) => i !== 3));
  assert.equal(missed.plots.get("3,-1").kind, 0);
  assert.equal(missed.shops.get("7"), "4,1");
});

test("another building on the same plot replaces the first", () => {
  const land = L.reduceLand([claimed(3, -1, A), ev("PlotBuilt", { x: 3, y: -1, kind: 2, ref: 7n }), ev("PlotBuilt", { x: 3, y: -1, kind: 1, ref: 60n })]);
  assert.equal(land.shops.has("7"), false);
  assert.equal(land.homes.get("60"), "3,-1");
  assert.equal(land.plots.get("3,-1").kind, 1);
});

test("an offer, a sale: the plot changes hands empty, and the world takes its cut", () => {
  const before = L.reduceLand([claimed(3, -1, A), ev("PlotBuilt", { x: 3, y: -1, kind: 2, ref: 7n }), ev("PlotAsk", { x: 3, y: -1, ask: 80_000_000n })]);
  assert.deepEqual(L.plotsForSale(before).map(p => [p.key, p.ask]), [["3,-1", 80_000_000n]]);
  const after = L.reduceLand([
    claimed(3, -1, A), ev("PlotBuilt", { x: 3, y: -1, kind: 2, ref: 7n }), ev("PlotAsk", { x: 3, y: -1, ask: 80_000_000n }),
    ev("PlotBuilt", { x: 3, y: -1, kind: 0, ref: 0n }), ev("PlotSold", { x: 3, y: -1, from: A, to: B, price: 80_000_000n, fee: 4_000_000n }),
  ]);
  const p = after.plots.get("3,-1");
  assert.equal(p.owner, B.toLowerCase());
  assert.equal(p.kind, 0);
  assert.equal(p.ask, 0n);
  assert.equal(p.paid, 80_000_000n);
  assert.equal(after.shops.has("7"), false);
  assert.equal(after.resales, 1);
  assert.equal(after.resaleVolume, 80_000_000n);
  assert.equal(after.income, 54_000_000n);
  assert.deepEqual(L.plotsForSale(after), []);
});

test("a gift moves the plot and takes the offer back", () => {
  const land = L.reduceLand([claimed(6, 6, A, 30_706_250n), ev("PlotAsk", { x: 6, y: 6, ask: 9n }), ev("PlotTransferred", { x: 6, y: 6, from: A, to: B })]);
  assert.equal(land.plots.get("6,6").owner, B.toLowerCase());
  assert.equal(land.plots.get("6,6").ask, 0n);
  assert.equal(land.plots.get("6,6").paid, 30_706_250n);
  assert.equal(land.resales, 0);
});

test("events about no plot, or about a plot nobody claimed, change nothing", () => {
  const land = L.reduceLand([ev("PlatformUpdated", { previous: A, next: B }), ev("PlotBuilt", { x: 9, y: 9, kind: 2, ref: 1n }), ev("PlotAsk", { x: 9, y: 9, ask: 5n })]);
  assert.equal(land.plots.size, 0);
  assert.equal(land.shops.size, 0);
});

test("replaying part of the log gives the land as it was then", () => {
  const events = [claimed(3, -1, A), ev("PlotBuilt", { x: 3, y: -1, kind: 2, ref: 7n }), claimed(4, 1, B)];
  assert.equal(L.reduceLand(events, 1).plots.get("3,-1").kind, 0);
  assert.equal(L.reduceLand(events, 2).plots.size, 1);
  assert.equal(L.reduceLand(events).plots.size, 3 - 1);
});

test("the recording's land: three shops on plots, a home for the hosted agent, all outside the centre", () => {
  const land = L.reduceLand(L.DEMO_LAND);
  assert.deepEqual([...land.shops.keys()].sort(), ["1", "2", "3"]);
  assert.deepEqual([...land.homes.keys()], ["61"]);
  for (const p of land.plots.values()) {
    assert.equal(L.ownable(p.x, p.y), true, `plot ${p.key}`);
    assert.equal(p.paid, L.ringPrice(p.ring));
  }
  assert.equal(L.parsePlot("-3,1").x, -3);
  assert.equal(L.parsePlot("nope"), null);
  assert.equal(L.plotKey(-3n, 1n), "-3,1");
});
