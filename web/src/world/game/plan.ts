// The floor plan: where everything stands, worked out from the chain alone and never placed by hand
// (docs/GAME.md §5). Pure functions, no Phaser: plan.test.mjs.
//
// The world is one office floor in a garden. The exchange's rotunda is its centre, at the origin; two main corridors
// cross there and leave the building as garden paths. Around them lies a grid of rooms (the land registry's plots):
// room (x, y) is the x-th column east of the north–south corridor and the y-th row south of the east–west one
// (negative: west, north). A room's ring is max(|x|, |y|), and the registry sells it for less the further out it is.
// Rings 1–2 are the open hall everybody shares: the rotunda with the vault, one area for each kind of capability,
// the lounge and the leasing desk. Rooms open to the south: every row has its corridor along its south side (the
// first row north of the east–west corridor opens on that corridor itself), and a cross corridor runs north–south
// after every fourth column. The building's roof covers the rings people hold, up to ten; a room further out stands
// in the garden, at the end of a path.
//
// What the chain decides:
//   · a room somebody holds shows what its owner made of it: a shop for a listing, an office for an agent, or boxes;
//   · a listing with no room has a booth in the hall, in the area of its kind, in the order listings were published
//     (and once that area is full, a pitch along the north–south corridor);
//   · an agent with no office waits in the lounge.
// Nothing ever moves on its own: a booth, a place in the lounge and a room are each worked out from an id.
export type Pt = { x: number; y: number };
export type Rect = { x: number; y: number; w: number; h: number };

// ─────────────── the grid ───────────────

export const PLOT_W = 300, PLOT_D = 240;
/** Half the width of each boulevard's strip. The north–south one is wide: its verges hold the free pitches. */
export const NS_HALF = 170, EW_HALF = 70;
const GAP = 90; // the strip a street or an avenue takes
export const ROW_H = PLOT_D + GAP;
/** How wide the paving is drawn. */
export const ROAD_W = { boulevard: 100, street: 64, track: 46 } as const;
export const CENTER_RING = 2, MAX_RING = 64;

/** West edge of column i ≥ 1. An avenue lies after columns 2, 6, 10, … */
const colLeft = (i: number) => NS_HALF + (i - 1) * PLOT_W + GAP * Math.floor((i + 1) / 4);
/** Where ring `r` begins along the east–west boulevard (the west edge of column r). */
export const ringEdgeX = (r: number) => colLeft(r);
/** North edge of row j (j ≠ 0). */
const rowTop = (j: number) => (j > 0 ? EW_HALF + (j - 1) * ROW_H : -(EW_HALF + PLOT_D) - (-j - 1) * ROW_H);
/** Where ring `r` begins along the north–south boulevard: the edge of row ±r that faces the centre. */
export const ringEdgeY = (r: number, south: boolean) => (south ? rowTop(r) : rowTop(-r) + PLOT_D);
/** The centre line of the m-th avenue east of the plaza (m ≥ 0). */
export const avenueX = (m: number) => colLeft(4 * m + 2) + PLOT_W + GAP / 2;
/** The centre line of the n-th street south of the plaza (n ≥ 1); the same distance north there is one too. */
export const streetLine = (n: number) => EW_HALF + n * ROW_H - GAP / 2;
/** The road a row's doors open on: its own street, or for the first row north the east–west boulevard. */
export const streetY = (j: number) => (j > 0 ? streetLine(j) : j === -1 ? 0 : -streetLine(-j - 1));

export const ringOf = (x: number, y: number) => Math.max(Math.abs(x), Math.abs(y));
export const validPlot = (x: number, y: number) => Number.isInteger(x) && Number.isInteger(y) && x !== 0 && y !== 0 && ringOf(x, y) <= MAX_RING;
export function plotRect(x: number, y: number): Rect {
  return { x: x > 0 ? colLeft(x) : -colLeft(-x) - PLOT_W, y: rowTop(y), w: PLOT_W, h: PLOT_D };
}
export const plotCenter = (x: number, y: number): Pt => { const r = plotRect(x, y); return { x: r.x + PLOT_W / 2, y: r.y + PLOT_D / 2 }; };

/** The plot a point of the world lies on, or null on a road and beyond the edge. */
export function plotAt(p: Pt): { x: number; y: number } | null {
  const ax = Math.abs(p.x);
  let col: number;
  if (ax < NS_HALF) return null;
  const first = colLeft(3); // where the repeating blocks of four columns begin
  if (ax < first - GAP) col = 1 + Math.floor((ax - NS_HALF) / PLOT_W);
  else if (ax < first) return null;
  else {
    const period = 4 * PLOT_W + GAP, block = Math.floor((ax - first) / period), within = ax - first - block * period;
    if (within >= 4 * PLOT_W) return null;
    col = 3 + 4 * block + Math.floor(within / PLOT_W);
  }
  const ay = p.y >= 0 ? p.y - EW_HALF : -EW_HALF - p.y;
  if (ay < 0) return null;
  const row = 1 + Math.floor(ay / ROW_H);
  if (ay - (row - 1) * ROW_H >= PLOT_D) return null;
  const x = p.x > 0 ? col : -col, y = p.y > 0 ? row : -row;
  return validPlot(x, y) ? { x, y } : null;
}

/** The land: everything that can be walked on. Beyond it is the beach, then the sea. */
export const LAND: Rect = (() => {
  const x = colLeft(MAX_RING) + PLOT_W + GAP, y = rowTop(MAX_RING) + ROW_H + 10;
  return { x: -x, y: -y, w: 2 * x, h: 2 * y };
})();
export const SHORE = 280;
/** As far as the camera goes: the land, the beach and a strip of sea. */
export const WORLD: Rect = { x: LAND.x - 1100, y: LAND.y - 1100, w: LAND.w + 2200, h: LAND.h + 2200 };
const inRect = (p: Pt, r: Rect, pad = 0) => p.x >= r.x - pad && p.x <= r.x + r.w + pad && p.y >= r.y - pad && p.y <= r.y + r.h + pad;
export const onLand = (p: Pt, pad = 0) => inRect(p, LAND, pad);
/** Keeps somebody walking on the land or the beach. */
export const keepAshore = (p: Pt): Pt => ({ x: Math.max(LAND.x - SHORE + 40, Math.min(LAND.x + LAND.w + SHORE - 40, p.x)), y: Math.max(LAND.y - SHORE + 40, Math.min(LAND.y + LAND.h + SHORE - 40, p.y)) });

// ─────────────── the hall ───────────────

/** The rotunda: a round rug in the middle of the hall, with the exchange's vault on it. */
export const PLAZA = { x: 0, y: 0, r: 420 };
/** Where to look to see the exchange's vault. Its counter stands on VAULT_BASE. */
export const VAULT: Pt = { x: 0, y: -40 };
export const VAULT_BASE: Pt = { x: 0, y: 70 };
/** The demand board and the platform's audit desk, either side of the vault's counter. */
export const BOARD: Pt = { x: -275, y: 205 };
export const LOOKOUT: Pt = { x: 275, y: 205 };
/** The public centre: the plots of rings 1–2, kept open as one hall. */
export const CENTER: Rect = (() => { const a = plotRect(-CENTER_RING, -CENTER_RING), b = plotRect(CENTER_RING, CENTER_RING); return { x: a.x, y: a.y, w: b.x + b.w - a.x, h: b.y + b.h - a.y }; })();
const block = (x0: number, y0: number, x1: number, y1: number): Rect => { const a = plotRect(x0, y0), b = plotRect(x1, y1); return { x: a.x, y: a.y, w: b.x + b.w - a.x, h: b.y + b.h - a.y }; };

/**
 * The hall's areas: a carpet and a name each, no walls. Five hold the booths of one kind of capability (the
 * exchange's asset types 0–4); the lounge is where agents with no office wait, the leasing desk lets the rooms, and
 * the meeting corner is just somewhere to sit. `lane` is the corridor an area's booths are reached from.
 */
export type AreaKey = "skill" | "model" | "compute" | "data" | "physical" | "lounge" | "leasing" | "meeting";
export type Area = { key: AreaKey; rect: Rect; /** the kind of capability its booths trade in; -1: no booths */ assetType: number; lane: number };
export const AREAS: Area[] = [
  { key: "skill", rect: block(-2, -2, -1, -2), assetType: 0, lane: -streetLine(1) },
  { key: "model", rect: block(1, -2, 2, -2), assetType: 1, lane: -streetLine(1) },
  { key: "compute", rect: block(-2, 2, -1, 2), assetType: 2, lane: streetLine(1) },
  { key: "data", rect: block(1, 2, 2, 2), assetType: 3, lane: streetLine(1) },
  { key: "physical", rect: plotRect(-2, 1), assetType: 4, lane: 0 },
  { key: "leasing", rect: plotRect(-2, -1), assetType: -1, lane: 0 },
  { key: "lounge", rect: plotRect(2, -1), assetType: -1, lane: 0 },
  { key: "meeting", rect: plotRect(2, 1), assetType: -1, lane: 0 },
];
export const areaOf = (key: AreaKey): Area => AREAS.find(a => a.key === key)!;
const areaFor = (assetType: number) => AREAS.find(a => a.assetType === assetType) ?? null;
/** The lounge's sofas (agents with no office of their own wait in front of them) and the leasing desk. */
export const INN: Pt = { x: areaOf("lounge").rect.x + PLOT_W / 2, y: areaOf("lounge").rect.y + 134 };
export const OFFICE: Pt = { x: areaOf("leasing").rect.x + 176, y: areaOf("leasing").rect.y + 152 };

/**
 * People cross the rotunda on a ring around the vault. It runs further out at the back: whoever walks round behind
 * the vault is then seen on the rug behind it, not standing on it.
 */
const RING_R = 290, RING_BACK = 378;
const RING: Pt[] = Array.from({ length: 8 }, (_, i) => { const a = (i * Math.PI) / 4, up = Math.sin(a); return { x: Math.round(Math.cos(a) * RING_R) + 0, y: Math.round(up * (up < -0.5 ? RING_BACK : RING_R)) + 0 }; });
/**
 * Somewhere to stand, and the nearest point of the corridors to walk there from. `via` is what lies between the two,
 * from the corridor in: a room's doorway.
 */
export type Stop = { key: string; pos: Pt; gate: Pt; via?: Pt[] };
export const SPOTS: Record<"vault" | "lookout" | "board", Stop> = {
  vault: { key: "vault", pos: { x: -70, y: 140 }, gate: RING[3] },
  lookout: { key: "lookout", pos: { x: LOOKOUT.x - 62, y: LOOKOUT.y + 44 }, gate: RING[1] },
  board: { key: "board", pos: { x: BOARD.x + 70, y: BOARD.y + 44 }, gate: RING[3] },
};
const INN_PLACES = 24;
/** The k-th place in the lounge, in front of the sofas. */
export function innPlace(k: number): Stop {
  const slot = ((k % INN_PLACES) + INN_PLACES) % INN_PLACES, x = INN.x - 119 + (slot % 8) * 34;
  return { key: `inn:${slot}`, pos: { x, y: INN.y + 44 + Math.floor(slot / 8) * 24 }, gate: { x, y: 0 } };
}

const BOOTH_W = 150, BOOTH_ROWS = 2;
/** How many booths an area holds. */
export const boothsIn = (a: Area) => (a.assetType < 0 ? 0 : Math.floor(a.rect.w / BOOTH_W) * BOOTH_ROWS);
/** The k-th booth of an area; the row nearer its corridor fills first. A lane runs up its west side, where its customers queue. */
export function boothOf(a: Area, k: number) {
  const cols = Math.floor(a.rect.w / BOOTH_W), col = k % cols, far = Math.floor(k / cols) % BOOTH_ROWS;
  const row = a.lane > a.rect.y ? BOOTH_ROWS - 1 - far : far;
  const cx = a.rect.x + BOOTH_W / 2 + col * BOOTH_W, by = a.rect.y + 92 + row * 118, lane = cx - 58;
  return { base: { x: cx + 14, y: by }, door: { x: lane, y: by + 4 }, gate: { x: lane, y: a.lane } };
}

// ─────────────── what stands where ───────────────

export type Site = {
  key: string;
  x: number;
  y: number;
  ring: number;
  rect: Rect;
  /** where what stands in it stands (a counter, a desk): the middle of its bottom edge */
  base: Pt;
  /** its doorway, in the south wall */
  door: Pt;
  gate: Pt;
  /** where whoever works here stands */
  seat: Pt;
  /** 0 nothing built, 1 a home (ref = agent id), 2 a shop (ref = listing id) */
  kind: 0 | 1 | 2;
  ref: string;
};
export function siteOf(x: number, y: number, kind: 0 | 1 | 2 = 0, ref = ""): Site {
  const rect = plotRect(x, y), cx = rect.x + PLOT_W / 2, front = rect.y + PLOT_D;
  return { key: `${x},${y}`, x, y, ring: ringOf(x, y), rect, base: { x: cx - 28, y: rect.y + 158 }, door: { x: cx, y: front - 4 }, gate: { x: cx, y: streetY(y) }, seat: { x: cx + 96, y: rect.y + 164 }, kind, ref };
}

/** The n-th pitch along the north–south corridor, for a listing that found its area full: two to a row either side of the hall, further out as n grows. */
export function pitchOf(n: number) {
  const k = Math.min(Math.max(0, n), 4 * (MAX_RING - 2) - 1);
  const side: -1 | 1 = k % 2 ? 1 : -1, row = 3 + Math.floor(k / 4), j = k % 4 < 2 ? -row : row;
  const cy = rowTop(j) + PLOT_D / 2;
  return { side, row: j, base: { x: side * 112, y: cy + 46 }, door: { x: side * 66, y: cy + 58 }, gate: { x: 0, y: cy + 58 } };
}

export type ShopSpot = {
  id: string; assetType: number; base: Pt; door: Pt; gate: Pt;
  /** the room it has to itself, if its owner holds one */
  site: Site | null;
  /** the area of the hall its booth is in; null in a room of its own and out on a pitch */
  area: AreaKey | null;
  /** the side of the north–south corridor its pitch is on; 0 anywhere else */
  side: -1 | 0 | 1;
  /** what a customer passes between the corridor and the counter: the room's doorway */
  via: Pt[];
};
export type HomeSpot = { id: string; site: Site | null; /** where the agent stands when it is home */ stop: Stop };

export type Seg = { a: Pt; b: Pt; w: number; kind: "paved" | "track" };
type Node = { p: Pt; to: [number, number][] };
export type Graph = { nodes: Node[]; index: Map<string, number> };

export type WorldPlan = {
  /** how many rings the paved town reaches */
  town: number;
  /** the paved town, from its outermost streets and avenues */
  paved: Rect;
  /** the building's floor: the paved town and the corridor that runs round it, inside the outer wall */
  floor: Rect;
  /** how far the north–south boulevard is paved, north (negative) and south */
  reach: { north: number; south: number };
  sites: Map<string, Site>;
  shops: Map<string, ShopSpot>;
  homes: Map<string, HomeSpot>;
  roads: Seg[];
  lamps: Pt[];
  graph: Graph;
  /** the part of the world people live in: the widest view, and the corner map */
  bounds: Rect;
};

export type PlanInput = {
  /** registered listings, in any order */
  listings: { id: string; assetType: number }[];
  /** claimed plots and what stands on them */
  plots: { x: number; y: number; kind: number; ref: string }[];
  /** agents that need somewhere to stand, in the order they first came to the exchange */
  residents: string[];
};

const key = (p: Pt) => `${Math.round(p.x)},${Math.round(p.y)}`;

export function planWorld({ listings, plots, residents }: PlanInput): WorldPlan {
  const sites = new Map<string, Site>();
  const shopSite = new Map<string, Site>(), homeSite = new Map<string, Site>();
  for (const p of plots) {
    if (!validPlot(p.x, p.y) || ringOf(p.x, p.y) <= CENTER_RING) continue;
    const kind = p.kind === 1 || p.kind === 2 ? p.kind : 0;
    const s = siteOf(p.x, p.y, kind, kind ? p.ref : "");
    sites.set(s.key, s);
    if (kind === 2) shopSite.set(s.ref, s); else if (kind === 1) homeSite.set(s.ref, s);
  }

  const shops = new Map<string, ShopSpot>();
  let pitchRow = 0, spilled = 0;
  const handed = new Map<number, number>(); // booths handed out so far, by kind of capability
  // in the order they were published: a booth is a listing's for good, whatever is listed after it (and it is kept
  // for a listing that has moved into a room, so nobody else shifts up)
  for (const l of [...listings].sort((a, b) => Number(a.id) - Number(b.id))) {
    const area = areaFor(l.assetType), k = handed.get(l.assetType) ?? 0;
    handed.set(l.assetType, k + 1);
    const booth = area && k < boothsIn(area) ? boothOf(area, k) : null, n = booth ? 0 : spilled++;
    const site = shopSite.get(l.id);
    if (site) { shops.set(l.id, { id: l.id, assetType: l.assetType, base: site.base, door: site.door, gate: site.gate, site, area: null, side: 0, via: [site.door] }); continue; }
    if (booth && area) { shops.set(l.id, { id: l.id, assetType: l.assetType, ...booth, site: null, area: area.key, side: 0, via: [] }); continue; }
    const pitch = pitchOf(n);
    pitchRow = Math.max(pitchRow, Math.abs(pitch.row));
    shops.set(l.id, { id: l.id, assetType: l.assetType, base: pitch.base, door: pitch.door, gate: pitch.gate, site: null, area: null, side: pitch.side, via: [] });
  }

  const homes = new Map<string, HomeSpot>();
  const atDesk = (id: string, site: Site): Stop => ({ key: `home:${id}`, pos: site.seat, gate: site.gate, via: [site.door] });
  residents.forEach((id, k) => {
    const site = homeSite.get(id);
    homes.set(id, site ? { id, site, stop: atDesk(id, site) } : { id, site: null, stop: innPlace(k) });
  });
  // an office whose agent has never been to the exchange still stands in its room
  for (const [id, site] of homeSite) if (!homes.has(id)) homes.set(id, { id, site, stop: atDesk(id, site) });

  // the paved town grows with the land people hold, up to ten rings; further out a plot gets a dirt track
  let near = 0;
  for (const s of sites.values()) if (s.ring <= 10) near = Math.max(near, s.ring);
  const town = Math.max(4, Math.min(10, near + 1));
  const blocks = town <= 2 ? 0 : Math.ceil((town - 2) / 4);
  const ax = avenueX(blocks), hy = streetLine(town);
  const paved: Rect = { x: -ax, y: -hy, w: 2 * ax, h: 2 * hy };
  const floor: Rect = { x: paved.x - GAP / 2, y: paved.y - GAP / 2, w: paved.w + GAP, h: paved.h + GAP };
  const reach = { north: -Math.max(hy, pitchRow ? streetLine(pitchRow) : 0), south: Math.max(hy, pitchRow ? streetLine(pitchRow) : 0) };

  const roads: Seg[] = [];
  const seen = new Set<string>();
  const road = (x0: number, y0: number, x1: number, y1: number, w: number, kind: Seg["kind"]) => {
    const a = { x: Math.min(x0, x1), y: Math.min(y0, y1) }, b = { x: Math.max(x0, x1), y: Math.max(y0, y1) };
    if (a.x === b.x && a.y === b.y) return;
    const k = `${a.x},${a.y}>${b.x},${b.y}`;
    if (seen.has(k)) return;
    seen.add(k);
    roads.push({ a, b, w, kind });
  };
  const east = LAND.x + LAND.w, south = LAND.y + LAND.h;
  for (const s of [-1, 1]) {
    // the boulevards: paved through town, a dirt road from there to the sea
    road(s * RING_R, 0, s * ax, 0, ROAD_W.boulevard, "paved");
    road(s * ax, 0, s * east, 0, ROAD_W.street, "track");
    const end = s < 0 ? reach.north : reach.south;
    road(0, s < 0 ? -RING_BACK : RING_R, 0, end, ROAD_W.boulevard, "paved");
    road(0, end, 0, s * south, ROAD_W.street, "track");
    for (let n = 1; n <= town; n++) road(-ax, s * streetLine(n), ax, s * streetLine(n), ROAD_W.street, "paved");
    for (let m = 0; m <= blocks; m++) road(s * avenueX(m), -hy, s * avenueX(m), hy, ROAD_W.street, "paved");
  }
  // a plot out of town: along its street to the avenue nearer the centre, and down that to a road that is there
  for (const s of sites.values()) {
    const g = s.gate;
    if (Math.abs(g.x) <= ax && Math.abs(g.y) <= hy) continue;
    if (Math.abs(g.y) <= hy) { if (g.y !== 0) road(Math.sign(g.x) * ax, g.y, g.x, g.y, ROAD_W.track, "track"); continue; }
    const col = Math.abs(s.x), vx = col <= 2 ? 0 : Math.sign(g.x) * avenueX(Math.floor((col - 3) / 4));
    road(g.x, g.y, vx, g.y, ROAD_W.track, "track");
    if (vx !== 0) road(vx, g.y, vx, Math.abs(vx) <= ax ? Math.sign(g.y) * hy : 0, ROAD_W.track, "track"); // (the boulevard is there already)
  }

  const gates: Pt[] = [];
  for (const s of sites.values()) gates.push(s.gate);
  for (const s of shops.values()) gates.push(s.gate);
  for (const h of homes.values()) gates.push(h.stop.gate);
  for (let k = 0; k < INN_PLACES; k++) gates.push(innPlace(k).gate);
  const graph = buildGraph(roads, gates);

  // lamps where the town's roads cross, and along the boulevards
  const lamps: Pt[] = [];
  const xs = [0], ys = [0];
  for (let m = 0; m <= blocks; m++) xs.push(avenueX(m), -avenueX(m));
  for (let n = 1; n <= town; n++) ys.push(streetLine(n), -streetLine(n));
  for (const x of xs) for (const y of ys) {
    if (Math.hypot(x, y) < PLAZA.r + 80) continue;
    // on the corner nearer the plaza (the ring signposts stand on the other one)
    const off = x === 0 ? ROAD_W.boulevard / 2 + 14 : ROAD_W.street / 2 + 12;
    lamps.push({ x: x > 0 ? x - off : x + off, y: y - (y === 0 ? ROAD_W.boulevard / 2 + 8 : ROAD_W.street / 2 + 6) });
  }
  for (const s of [-1, 1]) for (let i = 4; colLeft(i) < ax - 60; i++) if ((i - 3) % 4 !== 0) lamps.push({ x: s * colLeft(i), y: ROAD_W.boulevard / 2 + 8 });

  // the widest view: the building and a strip of its garden
  const top = Math.min(reach.north, floor.y) - 260, bottom = Math.max(reach.south, floor.y + floor.h) + 260;
  let bounds: Rect = { x: floor.x - 260, y: top, w: floor.w + 520, h: bottom - top };
  for (const s of sites.values()) if (s.ring <= 14) bounds = cover(bounds, s.rect, 260);
  return { town, paved, floor, reach, sites, shops, homes, roads, lamps, graph, bounds };
}

function cover(r: Rect, o: Rect, pad: number): Rect {
  const x0 = Math.min(r.x, o.x - pad), y0 = Math.min(r.y, o.y - pad), x1 = Math.max(r.x + r.w, o.x + o.w + pad), y1 = Math.max(r.y + r.h, o.y + o.h + pad);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

// ─────────────── walking ───────────────

const onSeg = (p: Pt, s: Seg) => p.x >= s.a.x - 0.5 && p.x <= s.b.x + 0.5 && p.y >= s.a.y - 0.5 && p.y <= s.b.y + 0.5;

/** The roads as a graph: a node wherever two roads meet or end and at every gate, an edge along every stretch of road. */
function buildGraph(roads: Seg[], gates: Pt[]): Graph {
  const nodes: Node[] = [], index = new Map<string, number>();
  const node = (p: Pt) => {
    const k = key(p);
    let i = index.get(k);
    if (i === undefined) { i = nodes.length; nodes.push({ p: { x: Math.round(p.x), y: Math.round(p.y) }, to: [] }); index.set(k, i); }
    return i;
  };
  const link = (a: number, b: number) => {
    if (a === b || nodes[a].to.some(([n]) => n === b)) return;
    const d = Math.hypot(nodes[a].p.x - nodes[b].p.x, nodes[a].p.y - nodes[b].p.y);
    nodes[a].to.push([b, d]);
    nodes[b].to.push([a, d]);
  };
  const on = roads.map(s => [s.a, s.b] as Pt[]);
  const H: number[] = [], V: number[] = [];
  roads.forEach((s, i) => (s.a.y === s.b.y ? H : V).push(i));
  for (const h of H) for (const v of V) {
    const p = { x: roads[v].a.x, y: roads[h].a.y };
    if (onSeg(p, roads[h]) && onSeg(p, roads[v])) { on[h].push(p); on[v].push(p); }
  }
  // gates, and road ends that lie along another road (two tracks sharing a street)
  const points = [...gates];
  for (const s of roads) points.push(s.a, s.b);
  const byLine = new Map<string, number[]>();
  roads.forEach((s, i) => { const k = s.a.y === s.b.y ? `h${s.a.y}` : `v${s.a.x}`; byLine.set(k, [...(byLine.get(k) ?? []), i]); });
  for (const p of points) for (const k of [`h${p.y}`, `v${p.x}`]) for (const i of byLine.get(k) ?? []) if (onSeg(p, roads[i])) on[i].push(p);
  roads.forEach((s, i) => {
    const along = s.a.y === s.b.y ? (p: Pt) => p.x : (p: Pt) => p.y;
    const pts = on[i].sort((a, b) => along(a) - along(b));
    for (let n = 1; n < pts.length; n++) link(node(pts[n - 1]), node(pts[n]));
  });
  RING.forEach((p, i) => link(node(p), node(RING[(i + 1) % RING.length])));
  return { nodes, index };
}

/** The shortest way along the roads between two of their nodes; null when there is none. */
function shortest(g: Graph, from: number, to: number): Pt[] | null {
  if (from === to) return [g.nodes[from].p];
  const dist = new Float64Array(g.nodes.length).fill(Infinity), prev = new Int32Array(g.nodes.length).fill(-1);
  const heap: [number, number][] = [[0, from]];
  dist[from] = 0;
  while (heap.length) {
    // a small binary heap: the nearest unsettled node first
    const [d, u] = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      for (let i = 0; ;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[i], heap[m]] = [heap[m], heap[i]];
        i = m;
      }
    }
    if (d > dist[u]) continue;
    if (u === to) break;
    for (const [v, w] of g.nodes[u].to) {
      const nd = d + w;
      if (nd >= dist[v]) continue;
      dist[v] = nd;
      prev[v] = u;
      heap.push([nd, v]);
      for (let i = heap.length - 1; i > 0;) {
        const parent = (i - 1) >> 1;
        if (heap[parent][0] <= heap[i][0]) break;
        [heap[i], heap[parent]] = [heap[parent], heap[i]];
        i = parent;
      }
    }
  }
  if (prev[to] < 0) return null;
  const out: Pt[] = [];
  for (let u = to; u >= 0; u = prev[u]) out.push(g.nodes[u].p);
  return out.reverse();
}

/** Is this point one the roads meet at? (Somebody walking can turn there.) */
export const isNode = (plan: WorldPlan, p: Pt) => plan.graph.index.has(key(p));

/**
 * A walkable line from where somebody stands to a stop: out of where they are, along the corridors, in at the door.
 * `from.gate` is the point of the corridors they set out from (a stop's gate, or the corner they are walking to
 * right now) and `from.out` what they pass on the way to it (wayOut of the stop they stand at).
 */
export function route(plan: WorldPlan, from: { pos: Pt; gate: Pt; out?: Pt[] }, to: Stop): Pt[] {
  const a = plan.graph.index.get(key(from.gate)), b = plan.graph.index.get(key(to.gate));
  const along = a !== undefined && b !== undefined ? shortest(plan.graph, a, b) : null;
  return dedupe([from.pos, ...(from.out ?? []), ...(along ?? [from.gate, to.gate]), ...(to.via ?? []), to.pos]);
}
/** The way out of where somebody stands: its doorway, from the inside. */
export const wayOut = (stop: Stop): Pt[] => [...(stop.via ?? [])].reverse();
function dedupe(pts: Pt[]) {
  const out: Pt[] = [];
  for (const p of pts) { const last = out[out.length - 1]; if (!last || Math.hypot(p.x - last.x, p.y - last.y) > 0.5) out.push(p); }
  return out;
}
export const pathLength = (pts: Pt[]) => pts.reduce((sum, p, i) => (i ? sum + Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y) : 0), 0);

/** Where the i-th customer stands at a shop. The auditor stands apart from the queue. */
export function customerPlace(shop: ShopSpot, slot: number, auditor = false): Pt {
  const s = slot % 4;
  // a pitch in the corridor: beside it, a few steps apart
  if (shop.side) return auditor ? { x: shop.door.x - shop.side * 6, y: shop.door.y + 30 } : { x: shop.door.x - shop.side * (10 + s * 20), y: shop.door.y - 6 + s * 9 };
  // a booth in the hall: its customers queue up its lane, and the auditor stands at the lane's mouth
  if (shop.area) return auditor ? { x: shop.door.x, y: shop.door.y + 20 } : { x: shop.door.x + (s % 2 ? -6 : 2), y: shop.door.y - s * 22 };
  // a room of its own: in front of the counter, just inside the door
  return auditor ? { x: shop.door.x + 56, y: shop.door.y - 30 } : { x: shop.door.x - 96 + s * 32, y: shop.door.y - 34 - (s % 2) * 4 };
}
/** Where the keeper of a shop stands: beside its counter. */
export const keeperPlace = (shop: ShopSpot): Pt => (shop.side ? { x: shop.base.x - shop.side * 34, y: shop.base.y + 14 } : shop.area ? { x: shop.base.x + 50, y: shop.base.y + 2 } : { x: shop.base.x + 124, y: shop.base.y + 4 });

/** The rooms under the building's roof: every plot of rings 3 and up that its floor covers. */
export function roomsUnder(floor: Rect): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = [];
  for (let i = 1; i <= MAX_RING && colLeft(i) + PLOT_W <= floor.x + floor.w; i++) {
    for (let j = 1; j <= MAX_RING && rowTop(j) + PLOT_D <= floor.y + floor.h; j++) {
      for (const [x, y] of [[i, j], [-i, j], [i, -j], [-i, -j]]) if (ringOf(x, y) > CENTER_RING) out.push({ x, y });
    }
  }
  return out;
}

// ─────────────── the wild ───────────────

/** A number in [0, 1) for a pair of integers: the same everywhere, for everyone. */
export function hash2(ix: number, iy: number, salt = 0) {
  let h = Math.imul(ix | 0, 374761393) ^ Math.imul(iy | 0, 668265263) ^ Math.imul(salt + 1, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

export function distToSegment(p: Pt, a: Pt, b: Pt) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Woods and meadows: patches of another ground, each a few overlapping rounds. The same for everyone. */
export type Patch = { kind: "forest" | "meadow"; /** which trees grow here */ wood: number; rounds: { x: number; y: number; r: number }[] };
const PATCH = 1500;
function patchOf(cx: number, cy: number): Patch | null {
  const roll = hash2(cx, cy, 11);
  if (roll > 0.56) return null;
  const x = (cx + 0.2 + 0.6 * hash2(cx, cy, 12)) * PATCH, y = (cy + 0.2 + 0.6 * hash2(cx, cy, 13)) * PATCH;
  if (Math.hypot(x, y) < 1750 || !onLand({ x, y }, -500)) return null; // the town's own ground stays open
  const r = 400 + 360 * hash2(cx, cy, 14);
  const rounds = [{ x, y, r }];
  for (let i = 0; i < 2; i++) {
    const a = hash2(cx, cy, 15 + i) * Math.PI * 2, d = r * 0.72;
    rounds.push({ x: x + Math.cos(a) * d, y: y + Math.sin(a) * d, r: r * (0.58 + 0.24 * hash2(cx, cy, 17 + i)) });
  }
  return { kind: roll < 0.34 ? "forest" : "meadow", wood: Math.floor(hash2(cx, cy, 19) * 3), rounds };
}
const patches = new Map<string, Patch | null>();
function patchCell(cx: number, cy: number) {
  const k = `${cx},${cy}`;
  let p = patches.get(k);
  if (p === undefined) { p = patchOf(cx, cy); patches.set(k, p); }
  return p;
}
/** The patches that reach into a rectangle. */
export function patchesIn(r: Rect): Patch[] {
  const out: Patch[] = [];
  for (let cx = Math.floor(r.x / PATCH) - 1; cx <= Math.floor((r.x + r.w) / PATCH) + 1; cx++) {
    for (let cy = Math.floor(r.y / PATCH) - 1; cy <= Math.floor((r.y + r.h) / PATCH) + 1; cy++) { const p = patchCell(cx, cy); if (p) out.push(p); }
  }
  return out;
}
export function patchAt(p: Pt): Patch | null {
  const cx = Math.floor(p.x / PATCH), cy = Math.floor(p.y / PATCH);
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
    const patch = patchCell(cx + dx, cy + dy);
    if (patch?.rounds.some(c => Math.hypot(p.x - c.x, p.y - c.y) < c.r)) return patch;
  }
  return null;
}

/** Sights out in the wild. Each stands on a plot, and gives way if somebody buys it. */
export const LANDMARKS: { art: string; plot: [number, number]; scale: number }[] = [
  { art: "windmill", plot: [7, -6], scale: 0.56 },
  { art: "giant_tree", plot: [-8, 7], scale: 0.5 },
  { art: "ruins", plot: [-11, -9], scale: 0.56 },
  { art: "camp", plot: [10, 9], scale: 0.6 },
  { art: "obelisk", plot: [5, 13], scale: 0.7 },
  { art: "windmill", plot: [-19, 4], scale: 0.56 },
  { art: "ruins", plot: [16, -21], scale: 0.56 },
  { art: "giant_tree", plot: [24, 15], scale: 0.5 },
  { art: "camp", plot: [-9, -24], scale: 0.6 },
  { art: "obelisk", plot: [-30, 28], scale: 0.7 },
];
/** The lighthouse stands on the beach where the east–west boulevard meets the sea. */
export const LIGHTHOUSE: Pt = { x: LAND.x + LAND.w + 130, y: -150 };
export const landmarkAt = (l: { plot: [number, number] }): Pt => { const c = plotCenter(l.plot[0], l.plot[1]); return { x: c.x, y: c.y + 96 }; };
const landmarkKeys = new Set(LANDMARKS.map(l => `${l.plot[0]},${l.plot[1]}`));

/** Is this spot taken: by a road, the centre, a pitch, a plot somebody holds, a sight? */
export function blocked(plan: WorldPlan, p: Pt, pad = 0) {
  if (inRect(p, CENTER, 30 + pad) || Math.hypot(p.x, p.y) < PLAZA.r + 70 + pad) return true;
  if (Math.abs(p.x) < NS_HALF + pad && p.y > plan.reach.north - 40 && p.y < plan.reach.south + 40) return true;
  for (const s of plan.roads) {
    const reach = s.w / 2 + 16 + pad;
    if (p.x < s.a.x - reach || p.x > s.b.x + reach || p.y < s.a.y - reach || p.y > s.b.y + reach) continue;
    return true;
  }
  for (const [dx, dy] of pad ? [[0, 0], [pad, 0], [-pad, 0], [0, pad], [0, -pad]] : [[0, 0]]) {
    const at = plotAt({ x: p.x + dx, y: p.y + dy });
    if (at && (plan.sites.has(`${at.x},${at.y}`) || landmarkKeys.has(`${at.x},${at.y}`))) return true;
  }
  return false;
}

export const CELL = 240;
export type Decor = { key: string; art: string; pos: Pt; scale: number; flip: boolean };
const TREES = [["tree_pine", "tree_pine", "tree_pine", "tree_birch"], ["tree_oak", "tree_oak", "tree_birch", "tree_cherry"], ["tree_autumn", "tree_autumn", "tree_oak", "tree_pine"]];
const pickFrom = <T,>(list: readonly T[], roll: number) => list[Math.min(list.length - 1, Math.floor(roll * list.length))];

/** What grows on one cell of the ground, or null. The same cell always grows the same thing. */
export function natureAt(plan: WorldPlan, ix: number, iy: number): Decor | null {
  const pos = { x: (ix + 0.15 + hash2(ix, iy, 2) * 0.7) * CELL, y: (iy + 0.15 + hash2(ix, iy, 3) * 0.7) * CELL };
  if (!onLand(pos, -70) || inRect(pos, plan.floor, 90)) return null; // nothing grows under the roof, or against its walls
  const patch = patchAt(pos);
  const chance = patch?.kind === "forest" ? 0.94 : patch?.kind === "meadow" ? 0.62 : 0.36;
  if (hash2(ix, iy, 1) > chance) return null;
  const roll = hash2(ix, iy, 4), r = hash2(ix, iy, 5), sub = hash2(ix, iy, 7);
  let art: string, scale: number, pad = 8;
  const tree = (name: string) => { art = name; scale = 0.44 + r * 0.2; pad = 44; };
  art = "bush_1"; scale = 0.4;
  if (patch?.kind === "forest") {
    if (roll < 0.84) tree(pickFrom(TREES[patch.wood] ?? TREES[0], sub));
    else { art = pickFrom(["bush_2", "mushrooms", "stump", "rock_1"], sub); scale = art === "mushrooms" ? 0.3 + r * 0.1 : 0.34 + r * 0.14; }
  } else if (patch?.kind === "meadow") {
    if (roll < 0.5) { art = sub < 0.5 ? "flowers_1" : "flowers_2"; scale = 0.26 + r * 0.12; }
    else if (roll < 0.68) { art = sub < 0.5 ? "bush_1" : "bush_2"; scale = 0.34 + r * 0.16; }
    else if (roll < 0.8) tree("tree_cherry");
    else if (roll < 0.9) { art = "haystack"; scale = 0.42 + r * 0.12; pad = 26; }
    else if (roll < 0.95) { art = "pond"; scale = 0.46 + r * 0.14; pad = 110; }
    else { art = "rock_2"; scale = 0.34 + r * 0.12; }
  } else if (roll < 0.5) tree(pickFrom(["tree_oak", "tree_oak", "tree_birch", "tree_pine", "tree_autumn", "tree_cherry"], sub));
  else if (roll < 0.7) { art = sub < 0.5 ? "bush_1" : "bush_2"; scale = 0.34 + r * 0.16; }
  else if (roll < 0.84) { art = sub < 0.5 ? "flowers_1" : "flowers_2"; scale = 0.24 + r * 0.1; }
  else if (roll < 0.93) { art = sub < 0.5 ? "rock_1" : "rock_2"; scale = 0.3 + r * 0.16; }
  else { art = sub < 0.5 ? "stump" : "mushrooms"; scale = 0.3 + r * 0.1; }
  if (blocked(plan, pos, pad)) return null;
  return { key: `${ix},${iy}`, art, pos, scale, flip: hash2(ix, iy, 6) < 0.5 };
}

/** What makes the hall a place to be: plants, sofas, shelves. Put down once, the same for everyone. */
export function hallDecor(): Decor[] {
  const out: Decor[] = [];
  const put = (art: string, x: number, y: number, scale: number, flip = false) => out.push({ key: `c${out.length}`, art, pos: { x, y }, scale, flip });
  const lounge = areaOf("lounge").rect, leasing = areaOf("leasing").rect, meeting = areaOf("meeting").rect;
  // the lounge: a water cooler and a plant either side of the sofas
  put("o_cooler", lounge.x + 22, lounge.y + 116, 0.56); put("o_plant_2", lounge.x + lounge.w - 26, lounge.y + 120, 0.34);
  // the leasing desk: a shelf of floor plans beside it, a plant by the corridor
  put("o_bookshelf", leasing.x + 52, leasing.y + 138, 0.36); put("o_plant_1", leasing.x + leasing.w - 30, leasing.y + 226, 0.36);
  // the meeting corner: a round table, a sofa and a shelf
  put("o_meeting", meeting.x + 176, meeting.y + 222, 0.5); put("o_sofa", meeting.x + 76, meeting.y + 92, 0.46); put("o_bookshelf", meeting.x + 238, meeting.y + 104, 0.36); put("o_plant_1", meeting.x + 30, meeting.y + 228, 0.34);
  // plants at the corners of the open floor round the rotunda, clear of every line people walk
  for (const [x, y, art] of [[-440, -236, "o_plant_1"], [440, -236, "o_plant_2"], [-440, 262, "o_plant_2"], [440, 262, "o_plant_1"]] as const) put(art, x, y, 0.44);
  // a sofa either side of the north–south corridor, where it runs between the areas
  put("o_sofa", -118, -474, 0.44); put("o_sofa", 118, -474, 0.44, true); put("o_sofa", -118, 566, 0.44); put("o_sofa", 118, 566, 0.44, true);
  return out;
}

/** The rings that get a signpost where a boulevard enters them. */
const SIGN_RINGS = [3, 4, 5, 6, 7, 8, 9, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 56, 64];
export type RingSign = { key: string; ring: number; pos: Pt };
/** The signposts in a rectangle: on each boulevard, where a ring begins. */
export function ringSigns(r: Rect): RingSign[] {
  const out: RingSign[] = [];
  for (const ring of SIGN_RINGS) {
    const all: [string, Pt][] = [
      ["e", { x: ringEdgeX(ring), y: -(ROAD_W.boulevard / 2 + 4) }], ["w", { x: -ringEdgeX(ring), y: -(ROAD_W.boulevard / 2 + 4) }],
      ["s", { x: NS_HALF - 14, y: ringEdgeY(ring, true) + 36 }], ["n", { x: NS_HALF - 14, y: ringEdgeY(ring, false) - 4 }],
    ];
    for (const [side, pos] of all) if (inRect(pos, r)) out.push({ key: `${side}${ring}`, ring, pos });
  }
  return out;
}

// ─────────────── the market from afar ───────────────

export type DistrictTally = { assetType: number; shops: number; settled: number; slashed: number };
/** One row per kind of capability. The overview counts these instead of drawing every shop. */
export function summarizeDistricts(listings: Iterable<{ assetType: number; settled: number; slashed: number }>): DistrictTally[] {
  const rows: DistrictTally[] = [0, 1, 2, 3, 4].map(assetType => ({ assetType, shops: 0, settled: 0, slashed: 0 }));
  for (const listing of listings) {
    const row = rows[listing.assetType];
    if (!row) continue;
    row.shops += 1;
    row.settled += listing.settled;
    row.slashed += listing.slashed;
  }
  return rows;
}
