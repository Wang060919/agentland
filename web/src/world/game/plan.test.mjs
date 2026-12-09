// The floor plan (plan.ts) is worked out from ledger ids only. These cases pin down what makes it a place people
// can learn: a room is always in the same place, a point of the floor belongs to one room or to a corridor, nothing
// moves when the market grows, every shop and office can be walked to along the corridors and in by its door, and
// the garden keeps off everything people built.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";

// plan.ts is TypeScript: Node reads it directly from 23.6 on (type stripping). Older Node skips these.
const strips = Boolean(process.features?.typescript);
const P = strips ? await import("./plan.ts") : {};
const test = (name, fn) => nodeTest(name, { skip: !strips && "needs Node 23.6+ to read TypeScript" }, fn);

const listings = n => Array.from({ length: n }, (_, i) => ({ id: String(i + 1), assetType: (i * 7) % 5 }));
const residents = n => Array.from({ length: n }, (_, i) => String(60 + i));
const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (p, r, pad = 0) => p.x >= r.x - pad && p.x <= r.x + r.w + pad && p.y >= r.y - pad && p.y <= r.y + r.h + pad;
/** Is this point on a road that is drawn (or on the plaza, which is paved all over)? */
const onRoad = (plan, p) => Math.hypot(p.x, p.y) <= P.PLAZA.r + 1 || plan.roads.some(s => p.x >= s.a.x - 1 && p.x <= s.b.x + 1 && p.y >= s.a.y - 1 && p.y <= s.b.y + 1);

test("every point of a plot maps back to that plot, and roads belong to no plot", () => {
  for (const [x, y] of [[1, 1], [-1, -1], [2, -1], [3, -3], [-3, 1], [6, 2], [7, -9], [-10, 11], [64, 64], [-64, -64], [64, -1], [1, 64]]) {
    const r = P.plotRect(x, y);
    for (const [fx, fy] of [[0.001, 0.001], [0.5, 0.5], [0.999, 0.999], [0.001, 0.999]]) assert.deepEqual(P.plotAt({ x: r.x + fx * r.w, y: r.y + fy * r.h }), { x, y }, `plot ${x},${y}`);
  }
  assert.equal(P.plotAt({ x: 0, y: 500 }), null, "the north–south boulevard");
  assert.equal(P.plotAt({ x: 500, y: 0 }), null, "the east–west boulevard");
  assert.equal(P.plotAt({ x: P.avenueX(0), y: 200 }), null, "an avenue");
  assert.equal(P.plotAt({ x: -P.avenueX(1), y: -900 }), null, "an avenue, west");
  assert.equal(P.plotAt({ x: 300, y: P.streetLine(1) }), null, "a street");
  assert.equal(P.plotAt({ x: 300, y: -P.streetLine(3) }), null, "a street, north");
  assert.equal(P.plotAt({ x: P.LAND.x + P.LAND.w + 50, y: 200 }), null, "beyond the edge");
});

test("plots never overlap each other, an avenue or a street", () => {
  const rects = [];
  for (let x = -12; x <= 12; x++) for (let y = -12; y <= 12; y++) if (x && y) rects.push({ x, y, r: P.plotRect(x, y) });
  for (let i = 0; i < rects.length; i++) for (let j = i + 1; j < rects.length; j++) assert.ok(!overlap(rects[i].r, rects[j].r), `${rects[i].x},${rects[i].y} overlaps ${rects[j].x},${rects[j].y}`);
  for (const { x, y, r } of rects) {
    assert.ok(Math.abs(r.x + r.w / 2) > P.NS_HALF && Math.abs(r.y + r.h / 2) > P.EW_HALF, `plot ${x},${y} is on a boulevard`);
    for (let m = 0; m < 4; m++) for (const s of [-1, 1]) assert.ok(r.x + r.w <= s * P.avenueX(m) - 30 || r.x >= s * P.avenueX(m) + 30, `plot ${x},${y} is on an avenue`);
    for (let n = 1; n < 14; n++) for (const s of [-1, 1]) assert.ok(r.y + r.h <= s * P.streetLine(n) - 30 || r.y >= s * P.streetLine(n) + 30, `plot ${x},${y} is on a street`);
  }
});

test("a row's doors open on a road right in front of it", () => {
  for (const y of [-9, -3, -2, -1, 1, 2, 5, 12]) {
    const s = P.siteOf(4, y);
    assert.ok(s.gate.y > s.door.y, `row ${y}: the street is south of the door`);
    assert.ok(s.gate.y - s.door.y < 90, `row ${y}: the street is ${s.gate.y - s.door.y} from the door`);
    assert.ok(inside(s.base, s.rect) && inside(s.door, s.rect), `row ${y}: the building stands on its plot`);
  }
});

test("the land is as large as the registry's world, and ring signs stand where a ring begins", () => {
  const far = P.plotRect(P.MAX_RING, P.MAX_RING), farNW = P.plotRect(-P.MAX_RING, -P.MAX_RING);
  assert.ok(inside({ x: far.x + far.w, y: far.y + far.h }, P.LAND) && inside({ x: farNW.x, y: farNW.y }, P.LAND));
  assert.ok(P.LAND.x + P.LAND.w + P.SHORE < 26_000 && P.LAND.y + P.LAND.h + P.SHORE < 26_000, "people on the beach are still inside what the world service accepts");
  assert.equal(P.ringOf(3, -7), 7);
  const signs = P.ringSigns(P.WORLD);
  assert.equal(new Set(signs.map(s => s.key)).size, signs.length);
  for (const s of signs) assert.equal(P.plotAt(s.pos) === null || P.ringOf(P.plotAt(s.pos).x, P.plotAt(s.pos).y) === s.ring, true, `sign ${s.key}`);
});

test("nothing moves when listings, agents and plots are added", () => {
  const small = P.planWorld({ listings: listings(5), plots: [{ x: 3, y: -1, kind: 2, ref: "2" }], residents: residents(3) });
  const big = P.planWorld({ listings: listings(40), plots: [{ x: 3, y: -1, kind: 2, ref: "2" }, { x: -4, y: 3, kind: 1, ref: "61" }, { x: 9, y: 9, kind: 0, ref: "" }], residents: residents(20) });
  for (const [id, s] of small.shops) assert.deepEqual(big.shops.get(id).base, s.base, `shop ${id} moved`);
  assert.deepEqual(big.homes.get("60").stop.pos, small.homes.get("60").stop.pos, "an agent at the inn keeps its place");
  assert.deepEqual(big.homes.get("62").stop.pos, small.homes.get("62").stop.pos);
  assert.notDeepEqual(big.homes.get("61").stop.pos, small.homes.get("61").stop.pos, "an agent whose owner built it a home moves there");
  assert.equal(big.shops.get("2").site.key, "3,-1");
  assert.equal(big.shops.get("3").site, null);
});

test("a listing with a room stands in it; the others get a booth in the area of their kind, and a pitch once that is full", () => {
  const plan = P.planWorld({ listings: listings(30), plots: [{ x: -3, y: -2, kind: 2, ref: "7" }], residents: [] });
  const loose = [...plan.shops.values()].filter(s => !s.site);
  assert.equal(loose.length, 29);
  const booths = loose.filter(s => s.area), pitched = loose.filter(s => !s.area);
  for (const s of booths) {
    const area = P.areaOf(s.area);
    assert.equal(area.assetType, s.assetType, `booth ${s.id} is in the area of its kind`);
    assert.ok(inside(s.base, area.rect) && inside(s.door, area.rect), `booth ${s.id} stands on its area's carpet`);
    assert.equal(s.gate.y, area.lane, `booth ${s.id} is reached from its area's corridor`);
    assert.ok(P.isNode(plan, s.gate), `booth ${s.id}: its gate is on the corridors`);
  }
  // six listings of each kind: the physical-AI area holds four, so its fifth and sixth trade from the corridor
  assert.deepEqual(pitched.map(s => s.id), ["23", "28"]);
  for (const s of pitched) {
    assert.ok(Math.abs(s.base.x) < P.NS_HALF && Math.abs(s.base.x) > P.ROAD_W.boulevard / 2, `pitch ${s.id} is on the corridor's side`);
    assert.ok(!inside(s.base, P.CENTER), `pitch ${s.id} is in the hall`);
    assert.ok(s.base.y > plan.reach.north && s.base.y < plan.reach.south, `the corridor is laid as far as pitch ${s.id}`);
  }
  for (let i = 0; i < loose.length; i++) for (let j = i + 1; j < loose.length; j++) assert.ok(Math.hypot(loose[i].base.x - loose[j].base.x, loose[i].base.y - loose[j].base.y) > 100, `shops ${loose[i].id} and ${loose[j].id}`);
  assert.deepEqual(plan.shops.get("7").base, P.siteOf(-3, -2).base);
  // the booth it left is kept for it: nobody shifts up
  const before = P.planWorld({ listings: listings(30), plots: [], residents: [] });
  assert.ok(before.shops.get("7").area);
  for (const [id, s] of plan.shops) if (id !== "7") assert.deepEqual(before.shops.get(id).base, s.base, `shop ${id} moved`);
});

test("the building's roof covers the rings people hold, and every room under it is one somebody can hold", () => {
  const plan = P.planWorld({ listings: [], plots: [], residents: [] });
  const rooms = P.roomsUnder(plan.floor);
  assert.equal(rooms.length, 12 * 8 - 16, "six columns either side, four rows either side, less the hall");
  assert.equal(new Set(rooms.map(r => `${r.x},${r.y}`)).size, rooms.length);
  for (const r of rooms) {
    assert.ok(P.validPlot(r.x, r.y) && P.ringOf(r.x, r.y) > P.CENTER_RING, `room ${r.x},${r.y}`);
    const rect = P.plotRect(r.x, r.y);
    assert.ok(inside({ x: rect.x, y: rect.y }, plan.floor) && inside({ x: rect.x + rect.w, y: rect.y + rect.h }, plan.floor), `room ${r.x},${r.y} is under the roof`);
  }
  assert.ok(inside({ x: plan.paved.x, y: plan.paved.y }, plan.floor) && plan.floor.w > plan.paved.w, "the outermost corridors run inside the outer wall");
  const grown = P.planWorld({ listings: [], plots: [{ x: 7, y: 2, kind: 0, ref: "" }], residents: [] });
  assert.ok(P.roomsUnder(grown.floor).length > rooms.length && P.roomsUnder(grown.floor).some(r => r.x === 7 && r.y === 2));
});

test("the town's paving grows with the land people hold, and never past ten rings", () => {
  const none = P.planWorld({ listings: [], plots: [], residents: [] });
  assert.equal(none.town, 4);
  const seven = P.planWorld({ listings: [], plots: [{ x: 7, y: 2, kind: 0, ref: "" }], residents: [] });
  assert.equal(seven.town, 8);
  assert.ok(seven.paved.w > none.paved.w && seven.paved.h > none.paved.h);
  const far = P.planWorld({ listings: [], plots: [{ x: 30, y: -41, kind: 0, ref: "" }], residents: [] });
  assert.equal(far.town, 4, "a plot far out does not pave the land between");
  assert.deepEqual(far.paved, none.paved);
  assert.ok(far.roads.some(r => r.kind === "track" && r.w === P.ROAD_W.track), "it gets a track instead");
});

test("every shop, home and plot can be walked to from the plaza along roads that are drawn", () => {
  const plots = [
    { x: 3, y: -1, kind: 2, ref: "1" }, { x: -3, y: 1, kind: 1, ref: "60" }, { x: 5, y: 4, kind: 2, ref: "2" }, { x: -6, y: -5, kind: 0, ref: "" },
    { x: 1, y: 9, kind: 2, ref: "3" }, { x: -2, y: -12, kind: 1, ref: "61" }, { x: 12, y: 3, kind: 2, ref: "4" }, { x: -15, y: -1, kind: 0, ref: "" },
    { x: 9, y: -14, kind: 2, ref: "5" }, { x: -22, y: 17, kind: 1, ref: "62" }, { x: 40, y: 40, kind: 0, ref: "" }, { x: 64, y: -64, kind: 2, ref: "6" },
  ];
  const plan = P.planWorld({ listings: listings(14), plots, residents: residents(6) });
  const stops = [
    ...[...plan.shops.values()].map(s => ({ key: `shop:${s.id}`, pos: s.door, gate: s.gate })),
    ...[...plan.homes.values()].map(h => h.stop),
    ...[...plan.sites.values()].map(s => ({ key: `plot:${s.key}`, pos: s.door, gate: s.gate })),
    P.SPOTS.lookout, P.SPOTS.board,
  ];
  for (const stop of stops) {
    assert.ok(P.isNode(plan, stop.gate), `${stop.key}: its gate is not on the road network`);
    const path = P.route(plan, P.SPOTS.vault, stop);
    assert.deepEqual(path[0], P.SPOTS.vault.pos);
    assert.deepEqual(path.at(-1), stop.pos);
    // between the first corner and the gate the way keeps to the corridors; then it goes in by the door, if there is one
    for (let i = 2; i < path.length - 1 - (stop.via?.length ?? 0); i++) {
      const a = path[i - 1], b = path[i];
      assert.ok(a.x === b.x || a.y === b.y || Math.hypot(a.x, a.y) <= P.PLAZA.r, `${stop.key}: leg ${i} cuts across the land`);
      for (const t of [0.25, 0.5, 0.75]) assert.ok(onRoad(plan, { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }), `${stop.key}: leg ${i} leaves the roads at ${a.x},${a.y} → ${b.x},${b.y}`);
    }
    const straight = Math.abs(stop.pos.x - P.SPOTS.vault.pos.x) + Math.abs(stop.pos.y - P.SPOTS.vault.pos.y);
    assert.ok(P.pathLength(path) < straight * 1.6 + 2400, `${stop.key}: the way there is ${Math.round(P.pathLength(path))} for ${Math.round(straight)}`);
  }
  // and back again, by the same roads: out by its own door, in by the other's
  const from = plan.homes.get("62").stop, to = plan.homes.get("60").stop;
  const back = P.route(plan, { pos: from.pos, gate: from.gate, out: P.wayOut(from) }, to);
  assert.ok(back.length > 3 && P.pathLength(back) > 0);
  assert.deepEqual(back[1], plan.homes.get("62").site.door, "it leaves by the door");
  assert.deepEqual(back.at(-2), plan.homes.get("60").site.door, "and arrives by the door");
  assert.ok(inside(to.pos, plan.homes.get("60").site.rect, -8), "an agent at its desk is inside its room");
});

test("somebody already walking sets out from the corner they are heading for", () => {
  const plan = P.planWorld({ listings: listings(4), plots: [{ x: 5, y: 3, kind: 2, ref: "1" }], residents: residents(2) });
  const first = P.route(plan, P.SPOTS.vault, { key: "s", pos: plan.shops.get("1").door, gate: plan.shops.get("1").gate });
  const corner = first.slice(1, -1).find(p => P.isNode(plan, p));
  assert.ok(corner, "the way has a corner");
  const turned = P.route(plan, { pos: { x: corner.x - 3, y: corner.y }, gate: corner }, plan.homes.get("60").stop);
  assert.deepEqual(turned[1], corner);
  assert.deepEqual(turned.at(-1), plan.homes.get("60").stop.pos);
});

test("the wild keeps off roads, the centre, pitches and land somebody holds, and is the same every time", () => {
  const plots = [{ x: 3, y: -1, kind: 2, ref: "1" }, { x: 9, y: 9, kind: 0, ref: "" }, { x: -14, y: 6, kind: 1, ref: "60" }];
  const plan = P.planWorld({ listings: listings(12), plots, residents: residents(2) });
  let grown = 0, trees = 0;
  for (let ix = -40; ix <= 40; ix++) for (let iy = -40; iy <= 40; iy++) {
    const d = P.natureAt(plan, ix, iy);
    if (!d) continue;
    grown++;
    if (d.art.startsWith("tree")) trees++;
    assert.deepEqual(P.natureAt(plan, ix, iy), d, "the same cell grows the same thing");
    assert.ok(!onRoad(plan, d.pos), `${d.art} at ${Math.round(d.pos.x)},${Math.round(d.pos.y)} is on a road`);
    assert.ok(!inside(d.pos, P.CENTER, 20), `${d.art} is in the centre`);
    const at = P.plotAt(d.pos);
    assert.ok(!at || !plan.sites.has(`${at.x},${at.y}`), `${d.art} grows on somebody's plot ${at?.x},${at?.y}`);
    for (const s of plan.shops.values()) if (!s.site) assert.ok(Math.hypot(d.pos.x - s.base.x, d.pos.y - s.base.y) > 60, `${d.art} grows on pitch ${s.id}`);
  }
  assert.ok(grown > 900 && trees > 250, `the land is not bare: ${grown} things, ${trees} trees`);
  // claiming a plot clears it
  const cell = (() => { for (let ix = 30; ix < 60; ix++) for (let iy = 30; iy < 60; iy++) { const d = P.natureAt(plan, ix, iy); if (d && P.plotAt(d.pos)) return { ix, iy, at: P.plotAt(d.pos) }; } })();
  assert.ok(cell, "something grows on an unclaimed plot out there");
  const cleared = P.planWorld({ listings: listings(12), plots: [...plots, { x: cell.at.x, y: cell.at.y, kind: 0, ref: "" }], residents: residents(2) });
  assert.equal(P.natureAt(cleared, cell.ix, cell.iy), null);
});

test("woods and meadows leave the town's ground open and reach where they say they do", () => {
  assert.equal(P.patchAt({ x: 0, y: 0 }), null);
  assert.equal(P.patchAt({ x: 900, y: -700 }), null);
  const found = P.patchesIn({ x: -9000, y: -9000, w: 18000, h: 18000 });
  assert.ok(found.length > 30, `${found.length} patches`);
  assert.ok(found.some(p => p.kind === "forest") && found.some(p => p.kind === "meadow"));
  for (const p of found.slice(0, 20)) assert.equal(P.patchAt({ x: p.rounds[0].x, y: p.rounds[0].y }) !== null, true);
});

test("the hall's areas keep clear of the corridors, the rug and each other, and what stands in the hall stands clear of where people walk", () => {
  const plan = P.planWorld({ listings: [], plots: [], residents: [] });
  for (const a of P.AREAS) {
    const r = a.rect;
    assert.ok(inside({ x: r.x, y: r.y }, P.CENTER) && inside({ x: r.x + r.w, y: r.y + r.h }, P.CENTER), `${a.key} is in the hall`);
    assert.ok(r.x >= P.NS_HALF || r.x + r.w <= -P.NS_HALF, `${a.key} lies across the north–south corridor`);
    assert.ok(r.y >= P.EW_HALF || r.y + r.h <= -P.EW_HALF, `${a.key} lies across the east–west corridor`);
    const nx = Math.max(r.x, Math.min(0, r.x + r.w)), ny = Math.max(r.y, Math.min(0, r.y + r.h));
    assert.ok(Math.hypot(nx, ny) > P.PLAZA.r, `${a.key} reaches the rotunda's rug`);
    for (const b of P.AREAS) if (a !== b) assert.ok(!overlap(r, b.rect), `${a.key} overlaps ${b.key}`);
    for (let k = 0; k < P.boothsIn(a); k++) for (let j = k + 1; j < P.boothsIn(a); j++) assert.ok(Math.hypot(P.boothOf(a, k).base.x - P.boothOf(a, j).base.x, P.boothOf(a, k).base.y - P.boothOf(a, j).base.y) > 100, `${a.key}: booths ${k} and ${j}`);
  }
  assert.deepEqual(P.AREAS.filter(a => a.assetType >= 0).map(a => a.assetType).sort(), [0, 1, 2, 3, 4], "one area for each kind of capability");
  assert.ok(inside(P.INN, P.areaOf("lounge").rect) && inside(P.OFFICE, P.areaOf("leasing").rect));
  for (let k = 0; k < 24; k++) {
    const place = P.innPlace(k);
    assert.ok(inside(place.pos, P.areaOf("lounge").rect), `lounge place ${k} is on the lounge's carpet`);
    assert.ok(P.isNode(plan, place.gate), `lounge place ${k}: its gate is on the corridors`);
  }
  for (const p of [P.BOARD, P.LOOKOUT, P.VAULT_BASE]) assert.ok(Math.hypot(p.x, p.y) < P.PLAZA.r);
  for (const d of P.hallDecor()) {
    assert.ok(inside(d.pos, P.CENTER), `${d.art} is in the hall`);
    assert.ok(Math.abs(d.pos.x) > P.ROAD_W.boulevard / 2 + 30 && Math.abs(d.pos.y) > P.ROAD_W.boulevard / 2 + 30, `${d.art} at ${d.pos.x},${d.pos.y} stands in a main corridor`);
    assert.ok(Math.hypot(d.pos.x, d.pos.y) > P.PLAZA.r, `${d.art} stands on the rug`);
    for (const a of P.AREAS) for (let k = 0; k < P.boothsIn(a); k++) assert.ok(Math.hypot(d.pos.x - P.boothOf(a, k).base.x, d.pos.y - P.boothOf(a, k).base.y) > 70, `${d.art} stands on a booth of ${a.key}`);
  }
  for (const l of plan.lamps) assert.ok(inside(l, plan.floor), "the plants at the corridors' corners are indoors");
  for (const l of P.LANDMARKS) assert.ok(P.ringOf(...l.plot) > 4 && P.ringOf(...l.plot) <= P.MAX_RING);
  assert.equal(new Set(P.LANDMARKS.map(l => l.plot.join())).size, P.LANDMARKS.length);
});

test("customers and the keeper stand at the counter: inside the room, on the area's carpet, or beside the pitch", () => {
  const plan = P.planWorld({ listings: listings(30), plots: [{ x: 4, y: 2, kind: 2, ref: "1" }], residents: [] });
  const inRoom = plan.shops.get("1"), booth = plan.shops.get("2"), pitched = plan.shops.get("23");
  assert.ok(inRoom.site && booth.area && !pitched.area && pitched.side);
  for (let slot = 0; slot < 4; slot++) {
    for (const auditor of [false, true]) {
      assert.ok(inside(P.customerPlace(inRoom, slot, auditor), inRoom.site.rect, -8), `slot ${slot}: inside the room's walls`);
      assert.ok(inside(P.customerPlace(booth, slot, auditor), P.areaOf(booth.area).rect), `slot ${slot}: on the area's carpet`);
    }
    const p = P.customerPlace(pitched, slot);
    assert.ok(Math.abs(p.x) < P.NS_HALF && Math.abs(p.y - pitched.door.y) < 60);
  }
  for (const a of P.AREAS) for (let k = 0; k < P.boothsIn(a); k++) {
    const spot = { ...P.boothOf(a, k), area: a.key, side: 0, site: null, via: [] };
    for (let slot = 0; slot < 4; slot++) assert.ok(inside(P.customerPlace(spot, slot), a.rect) && inside(P.customerPlace(spot, slot, true), a.rect), `${a.key} booth ${k}, slot ${slot}`);
    assert.ok(inside(P.keeperPlace(spot), a.rect), `${a.key} booth ${k}: its keeper`);
  }
  assert.ok(inside(P.keeperPlace(inRoom), inRoom.site.rect, -8));
  assert.ok(Math.abs(P.keeperPlace(pitched).x) < P.NS_HALF);
  assert.notDeepEqual(P.customerPlace(inRoom, 0, true), P.customerPlace(inRoom, 0));
  assert.deepEqual(inRoom.via, [inRoom.site.door], "a customer goes in by the door");
});

test("districts are tallied by kind of capability", () => {
  const rows = P.summarizeDistricts([{ assetType: 0, settled: 2, slashed: 0 }, { assetType: 0, settled: 1, slashed: 1 }, { assetType: 3, settled: 5, slashed: 0 }, { assetType: 9, settled: 9, slashed: 9 }]);
  assert.deepEqual(rows[0], { assetType: 0, shops: 2, settled: 3, slashed: 1 });
  assert.deepEqual(rows[3], { assetType: 3, shops: 1, settled: 5, slashed: 0 });
  assert.equal(rows.length, 5);
});
