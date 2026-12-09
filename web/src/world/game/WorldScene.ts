// The world, rendered with Phaser (docs/GAME.md): one office floor in a garden. It draws exactly what its sources say:
//   · the market (world/lib/world.ts): shops, agents, orders and money, from the exchange's events;
//   · the land (world/lib/land.ts): who holds which room and what is made of it, from the land registry's events;
//   · which agents are at work, and on what kind of thing (the world's service).
// Nobody walks it but the agents: a person looks, clicks, and talks to their own agent.
// Where everything stands comes from plan.ts (worked out from listing ids: the floor fills up, nothing moves);
// where the camera looks and how close, from camera.ts; which picture stands for what, from art.ts.
// Floors, carpets and walls are drawn here, flat: the corridors are one wooden floor, every area of the hall has
// its carpet and every room its walls and its doorway. What stands on them (counters, desks, sofas, plants) and
// who walks between them are pictures, sorted by how far south they stand. Only what is near the view exists: the
// textured ground is a few screen-sized layers that slide with the camera, and the garden's trees are planted a
// patch at a time as the view reaches them. What the land costs and who holds it shows only while somebody asks
// for it (setLand): the map stays easy to read.
import Phaser from "phaser";
import type { LedgerEvent } from "../../shell/lib/ledger";
import type { Bond, World } from "../lib/world";
import { WORK_ART, WORK_INK, WORK_KINDS } from "../lib/work";
import { avatarSrc, refreshProfile, type Profile } from "../../agent/lib/profile";
import { audio } from "./audio";
import { SCENE_ART, agentArt, artUrl, deskArt, fitOf, heatColor, shopArt, shopTier, AREA_TINT, CARPET, STATUS_DOT } from "./art";
import { CameraRig, ZOOM, lodFor, wheelFactor, type Lod } from "./camera";
import {
  AREAS, BOARD, CELL, CENTER_RING, INN, LAND, LANDMARKS, LIGHTHOUSE, LOOKOUT, MAX_RING, OFFICE, PLAZA, PLOT_D, PLOT_W, SHORE, SPOTS, VAULT, VAULT_BASE, WORLD,
  customerPlace, hallDecor, hash2, innPlace, isNode, keeperPlace, landmarkAt, natureAt, pathLength, patchesIn, planWorld, plotAt, plotRect, ringOf, ringSigns, roomsUnder, route, validPlot, wayOut,
  type AreaKey, type Decor, type Pt, type Rect, type Seg, type ShopSpot, type Site, type Stop, type WorldPlan,
} from "./plan";

const INK = "#1c1911", FONT = '"PingFang SC","Hiragino Sans GB","Microsoft YaHei",system-ui,sans-serif', MONO = "ui-monospace, Menlo, monospace";
const C = { amber: 0xd18a3d, red: 0xc2412d, blue: 0x4b5fa8, green: 0x4f8a5b, paper: 0xfaf6ef, ink: 0x1c1911, mute: 0x7a7468 };
/** The office's own colours: walls and floors, one carpet per kind of capability (the colour of its booths' cloth), and the dark plate names are written on. */
const WALL = { cap: 0x3a3d52, face: 0xf4ede0, foot: 0xd8ccb6, dim: 0x9a97a3 };
const FLOOR = { vacant: 0xd8d4ca, lot: 0xeee7d8, home: 0xe5e1ef, rug: 0xf4e8d2, rim: 0xd9c196 };
const PLATE = 0x262838, PLATE_INK = "#fdfbf6";
/** A room's walls: how tall the north one stands (it is seen from the front), how thick the others are, how wide the doorway. */
const WALL_TOP = 26, WALL_SIDE = 7, DOOR_W = 66;
const shade = (c: number, k: number) => (Math.round(((c >> 16) & 255) * k) << 16) | (Math.round(((c >> 8) & 255) * k) << 8) | Math.round((c & 255) * k);
/** A press that moves less than this many screen pixels is a click, not a drag. */
const DRAG = 6;
const clamp = Phaser.Math.Clamp;
/** What lies flat on the ground, bottom to top, below everything that stands (whose depth is its y). */
const G0 = -1e7;
const GROUND = { water: G0, sand: G0 + 1, foam: G0 + 2, grass: G0 + 3, meadow: G0 + 4, forest: G0 + 5, edge: G0 + 6, dirt: G0 + 7, paving: G0 + 8, wood: G0 + 9, rug: G0 + 10, rooms: G0 + 11, land: G0 + 12, ring: G0 + 13, pick: G0 + 14 };
/** Scenery is planted a square of this many cells at a time. */
const CHUNK = 4, SPAN = CHUNK * CELL;

export type Selection = { kind: "shop" | "agent" | "vault" | "board" | "lookout" | "office" | "inn" | "plot"; id: string } | null;
export type ShopInfo = {
  name: string;
  /** the hosted agent has been there (fog of war); always true for the viewer's own shops */
  known: boolean;
  /** the viewer owns the seller agent / shares its income as collaborator */
  mine: boolean;
  partner: boolean;
  /** a compute node behind it: lit when online (null: not a node) */
  online: boolean | null;
  /** what a hosted agent is doing there right now, e.g. "⚙ 3/8 running the tests" */
  work: string | null;
  /** the picture of its booth (shell/lib/faces.ts listingArt): a skill drawn for it, or its kind's */
  art: string;
  /** the picture the gateway made for a seller's skill: shown once it has loaded, `art` until then */
  remoteArt: { key: string; src: string } | null;
  /** the platform's last audit of it */
  audit: "passed" | "slashed" | null;
};
export type AgentInfo = { name: string; mine: boolean };
/** A plot somebody holds, as the viewer sees it. */
export type PlotInfo = {
  key: string; x: number; y: number;
  /** 0 nothing built, 1 a home (ref = agent id), 2 a shop (ref = listing id) */
  kind: 0 | 1 | 2; ref: string;
  /** one of the viewer's accounts holds it */
  mine: boolean;
  /** who holds it: their name in the world, or a short address */
  owner: string;
  /** what its owner asks for it, ready to show; null when it is not for sale */
  ask: string | null;
};
/** An agent that is working right now, and on what kind of thing (lib/work.ts): only the kind is ever known here. */
export type Work = { id: string; kind: string };
export type SyncData = {
  world: World;
  /** every plot somebody holds */
  plots: PlotInfo[];
  shop: (listingId: string) => ShopInfo;
  agent: (id: string) => AgentInfo;
  /** how a buyer and a seller stand with each other */
  bond: (buyer: string, seller: string) => Bond;
  /** where a wallet lives in the world, for money leaving the vault: an agent it owns, or a shop it runs */
  placeOf: (account: string) => { agent?: string; listing?: string } | null;
  /** the wallet that shares a listing's income (its collaborator), if any */
  partnerOf: (listingId: string) => string | null;
  /** the sign where a ring begins: its number and what a plot there costs; `short` for the map seen from afar */
  ring: (ring: number, short: boolean) => string;
  /** how dear a ring is, from 0 (the floor price) to 1 (next to the centre); null where nothing is sold */
  heat: (ring: number) => number | null;
  labels: { vault: string; escrow: string; board: string; lookout: string; /** the hall's areas, by key */ areas: Record<AreaKey, string>; unknown: string; slashed: string; yours: string; partner: string; offline: string; forSale: string; greetNew: string; greetRegular: string; greetDispute: string };
  /** the agent this page talks to (the viewer's own once enabled here, else Dotti): it may wear its owner's photo-made look */
  hosted: string;
  /** the platform's own agent, Dotti, the island's guide: drawn as itself */
  dotti: string;
  /** the agent the viewer acts as. Null for a visitor. */
  current: string | null;
  auditor: string;
  /** Where an agent's own life puts it when it has no open order: "home" | "plaza" | listing id; null for one this site does not run. */
  lifeOf: (id: string) => string | null;
  fmt: (v: bigint | string) => string;
};
export type Hooks = {
  onProgress?: (p: number) => void; onReady?: (scene: WorldScene) => void; onSelect?: (s: Selection) => void; onFollow?: (on: boolean) => void; onLod?: (lod: Lod) => void;
  /** the picture over a working agent's head was clicked: its owner wants to see the work */
  onWork?: (agent: string) => void;
  /** how many shops stand at a booth in each area of the hall, whenever that changes: the list beside the floor says the same as the plates on it */
  onAreas?: (taken: Record<string, number>) => void;
};

type Layer = "water" | "sand" | "grass" | "meadow" | "forest" | "dirt" | "paving" | "wood";
type Img = Phaser.GameObjects.Image;
type Txt = Phaser.GameObjects.Text;
/** A name on a dark plate with round ends. */
type Pill = { box: Phaser.GameObjects.Container; bg: Phaser.GameObjects.Graphics; text: Txt };
type ShopView = { id: string; seller: string; place: string; art: string; tier: number; bg: Phaser.GameObjects.Graphics; x: number; y: number; top: number; half: number; img: Img; keeper: Img; plate: Phaser.GameObjects.Container; name: Txt; badge: Txt; work: Txt; workOn: boolean; workText: string; saying: boolean; sayUntil: number; marks: Phaser.GameObjects.Graphics; stamp: Phaser.GameObjects.Container; known: boolean; scale: number };
type HomeView = { id: string; place: string; x: number; y: number; top: number; img: Img; ring: Phaser.GameObjects.Graphics; plate: Phaser.GameObjects.Container; bg: Phaser.GameObjects.Graphics; label: Txt; badge: Txt };
/** A room somebody holds and has made nothing of yet: boxes and a flag. Its owner's name on the wall shows with the land. */
type LotView = { key: string; things: Img[]; pill: Pill; badge: Txt };
type SaleSign = { img: Img; label: Txt };
type Actor = { id: string; box: Phaser.GameObjects.Container; sprite: Img; tag: Txt; tagBox: Phaser.GameObjects.Container; tagBg: Phaser.GameObjects.Graphics; /** 0 free, 1 at work, 2 at a shop: the dot before its name */ status: number; bubble: Txt; emote: Txt; path: Pt[]; stop: Stop; targetKey: string; pace: number; speed: number; bubbleUntil: number;
  /** its pin on the map when seen from afar */
  pin: Phaser.GameObjects.Arc;
  /** the viewer owns it */
  mine: boolean;
  /** the listing it is walking to or standing at; the target it last greeted the keeper at */
  at: string | null; greeted: string;
  /** the picture over its head while it works, the kind of work it shows (null: not working), the light where it works */
  work: Phaser.GameObjects.Container; workIcon: Img; doing: string | null; light: Img | null; sparkAt: number };
type Chunk = { things: Phaser.GameObjects.GameObject[]; signs: { post: Img; label: Txt; ring: number }[] };
/** The pins agents turn into from afar: the agent you act as, your other agents, the platform's auditor, everybody else. */
const MARK = { current: 0xc2412d, mine: 0xd18a3d, auditor: 0x7a7468, other: 0x4b5fa8 };
const inside = (p: Pt, r: Rect, pad = 0) => p.x >= r.x - pad && p.x <= r.x + r.w + pad && p.y >= r.y - pad && p.y <= r.y + r.h + pad;
const overlap = (a: Rect, b: Rect) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
/** The ground a stretch of road covers, with square ends. */
const roadRect = (s: Seg): Rect => (s.a.y === s.b.y ? { x: s.a.x - s.w / 2, y: s.a.y - s.w / 2, w: s.b.x - s.a.x + s.w, h: s.w } : { x: s.a.x - s.w / 2, y: s.a.y - s.w / 2, w: s.w, h: s.b.y - s.a.y + s.w });

export class WorldScene extends Phaser.Scene {
  hooks: Hooks = {};
  dpr = Math.min(2, window.devicePixelRatio || 1);
  /** where the camera looks and how close (camera.ts); the Phaser camera copies it every frame */
  readonly rig = new CameraRig();
  private lod: Lod = "street";
  /** the HUD's follow switch: the camera stays with the agent you act as */
  private following = true;
  /** what the camera stays with right now */
  private cam: { kind: "agent"; id: string } | null = null;
  private plan: WorldPlan = planWorld({ listings: [], plots: [], residents: [] });
  private planKey = "";
  private groundKey = "";
  private roomsKey = "";
  private data_: SyncData | null = null;
  private shops = new Map<string, ShopView>();
  private homes = new Map<string, HomeView>();
  private lots = new Map<string, LotView>();
  private sale = new Map<string, SaleSign>();
  private actors = new Map<string, Actor>();
  /** which agents are at work, and on what (setWork) */
  private working = new Map<string, string>();
  private layers!: Record<Layer, Phaser.GameObjects.TileSprite>;
  private masks!: Record<"meadow" | "forest" | "dirt" | "paving" | "wood", Phaser.GameObjects.Graphics>;
  private roadEdge!: Phaser.GameObjects.Graphics;
  private roomsG!: Phaser.GameObjects.Graphics;
  private landG!: Phaser.GameObjects.Graphics;
  private patchKey = "";
  private chunks = new Map<string, Chunk>();
  private chunkKey = "";
  private lampsIn = new Map<string, Pt[]>();
  /** sights out in the wild, by the plot each stands on */
  private sights = new Map<string, Img>();
  private vaultPlate!: Phaser.GameObjects.Container;
  private vaultPill!: Pill;
  private escrowText!: Txt;
  private vaultImg!: Img;
  private officeImg!: Img;
  /** the names that never move: the demand board, the audit desk, and every area of the hall ("area:<key>") */
  private pills: Record<string, Pill> = {};
  private selRing!: Phaser.GameObjects.Graphics;
  private selected: Selection = null;
  private hoverShop: string | null = null;
  /** how far (screen px) the pointer moved since it was pressed on the map; a release with no press on the map (a click on the HUD) is far */
  private dragDist = Infinity;
  private dragVel = { x: 0, y: 0 };
  private lastMove = 0;
  private pinch: { d: number; x: number; y: number } | null = null;
  /** the land is shown: prices, signposts, for-sale signs, owners' names; and a click on the ground picks a plot */
  private landOn = false;
  /** the part of the world the land prices were last drawn for; null: draw them again */
  private landDrawn: { rect: Rect; z: number } | null = null;
  private avatarKey: string | null = null;
  /** sellers' skill pictures already asked for (shopPicture) */
  private artAsked = new Set<string>();
  private customDotti: string | null = null;

  constructor() { super("world"); }

  preload() {
    this.load.on("progress", (p: number) => this.hooks.onProgress?.(p));
    for (const k of SCENE_ART) this.load.image(k, artUrl(k));
  }

  /** The owner's photo-made look for their agent (agent/avatar.mjs): load it and dress the hosted agent in it. */
  private applyAvatar(p: Profile) {
    if (!p.avatar || this.avatarKey === p.updatedAt) return;
    this.avatarKey = p.updatedAt;
    const key = `dotti_custom_${p.updatedAt}`;
    this.load.crossOrigin = "anonymous";
    this.load.image(key, avatarSrc(p));
    this.load.once("complete", () => {
      if (!this.textures.exists(key)) return;
      this.customDotti = key;
      const hosted = this.data_?.hosted;
      const a = hosted && this.actors.get(hosted);
      if (a) this.dress(a.sprite, key);
      for (const v of this.shops.values()) if (v.seller === hosted) { this.dress(v.keeper, key, 0.72); this.breathe(v.keeper, v.id); }
    });
    this.load.start();
  }

  create() {
    refreshProfile().then(p => this.applyAvatar(p));
    this.makeTextures();

    // the ground. Each textured layer is the size of the screen and slides with the camera (a world-sized texture
    // would not fit in memory); what shows of it is cut out by a mask drawn in the world.
    const layer = (key: string, depth: number) => this.add.tileSprite(0, 0, 16, 16, key).setOrigin(0.5).setScrollFactor(0).setDepth(depth);
    this.layers = { water: layer("water", GROUND.water), sand: layer("sand", GROUND.sand), grass: layer("grass", GROUND.grass), meadow: layer("meadow", GROUND.meadow), forest: layer("forest", GROUND.forest), dirt: layer("dirt", GROUND.dirt), paving: layer("paving", GROUND.paving), wood: layer("wood", GROUND.wood) };
    const mask = (name: Layer) => { const g = this.make.graphics({}, false); this.layers[name].setMask(g.createGeometryMask()); return g; };
    // the island and its beach never change: the garden the building stands in
    mask("sand").fillStyle(0xffffff).fillRoundedRect(LAND.x - SHORE, LAND.y - SHORE, LAND.w + 2 * SHORE, LAND.h + 2 * SHORE, 460);
    mask("grass").fillStyle(0xffffff).fillRoundedRect(LAND.x, LAND.y, LAND.w, LAND.h, 300);
    this.masks = { meadow: mask("meadow"), forest: mask("forest"), dirt: mask("dirt"), paving: mask("paving"), wood: mask("wood") };
    this.layers.meadow.setAlpha(0.82);
    this.add.graphics().setDepth(GROUND.foam).lineStyle(34, 0xffffff, 0.3).strokeRoundedRect(LAND.x - SHORE, LAND.y - SHORE, LAND.w + 2 * SHORE, LAND.h + 2 * SHORE, 460);
    this.roadEdge = this.add.graphics().setDepth(GROUND.edge);
    this.roomsG = this.add.graphics().setDepth(GROUND.rooms);
    this.landG = this.add.graphics().setDepth(GROUND.land);
    this.selRing = this.add.graphics().setDepth(GROUND.pick);

    // the hall: the rotunda's round rug, and a carpet and a name for each area
    const rug = this.add.graphics().setDepth(GROUND.rug);
    rug.fillStyle(FLOOR.rim).fillCircle(PLAZA.x, PLAZA.y, PLAZA.r).fillStyle(FLOOR.rug).fillCircle(PLAZA.x, PLAZA.y, PLAZA.r - 12).lineStyle(4, FLOOR.rim, 0.8).strokeCircle(PLAZA.x, PLAZA.y, PLAZA.r - 100);
    for (const a of AREAS) {
      const fill = a.assetType >= 0 ? CARPET[a.assetType] : AREA_TINT[a.key], r = a.rect;
      rug.fillStyle(fill).fillRoundedRect(r.x + 6, r.y + 6, r.w - 12, r.h - 12, 18).lineStyle(3, shade(fill, 0.8), 0.7).strokeRoundedRect(r.x + 6, r.y + 6, r.w - 12, r.h - 12, 18);
      this.pills[`area:${a.key}`] = this.pill(r.x + 22, r.y + 14, 17, 0);
    }

    // on the rug: the exchange's vault behind its counter, the demand board and the platform's audit desk; in their
    // own areas, the lounge's sofas and the leasing desk
    const stand = (key: string, at: Pt, w: number, h: number, sel: Selection) => {
      const img = this.add.image(at.x, at.y, key).setOrigin(0.5, 0.98);
      img.setScale(Math.min(w / img.width, h / img.height)).setDepth(at.y).setInteractive({ useHandCursor: true });
      this.clickable(img, sel);
      return img;
    };
    this.vaultImg = stand("o_vault", VAULT_BASE, 330, 270, { kind: "vault", id: "vault" });
    this.vaultPill = this.pill(0, 0, 20);
    this.escrowText = this.text(0, 34, 19, true).setColor("#8a5a1c").setFontFamily(MONO);
    this.vaultPlate = this.add.container(VAULT_BASE.x, VAULT_BASE.y + 12, [this.vaultPill.box, this.escrowText]).setDepth(80000);
    stand("o_board", BOARD, 150, 150, { kind: "board", id: "board" });
    stand("o_audit", LOOKOUT, 160, 130, { kind: "lookout", id: "lookout" });
    stand("o_lounge", INN, 200, 124, { kind: "inn", id: "inn" });
    this.officeImg = stand("o_leasing", OFFICE, 170, 150, { kind: "office", id: "office" });
    for (const [k, at] of [["board", BOARD], ["lookout", LOOKOUT]] as const) this.pills[k] = this.pill(at.x, at.y + 10, 16);
    for (const d of hallDecor()) this.decor(d);
    // sights out in the garden; each gives way when somebody buys the plot it stands on
    for (const l of LANDMARKS) { const at = landmarkAt(l); this.sights.set(`${l.plot[0]},${l.plot[1]}`, this.add.image(at.x, at.y, l.art).setOrigin(0.5, 0.97).setScale(l.scale).setDepth(at.y)); }
    this.add.image(LIGHTHOUSE.x, LIGHTHOUSE.y, "lighthouse").setOrigin(0.5, 0.97).setScale(0.62).setDepth(LIGHTHOUSE.y);

    this.cameras.main.setBackgroundColor(0x6fb0c4);

    this.rig.z = this.rig.tz = ZOOM.start;
    this.rig.setBounds(WORLD);
    this.layoutWorld();
    this.applyLayout();
    this.rig.jumpTo({ x: PLAZA.x, y: PLAZA.y + 60 });
    this.scale.on("resize", () => this.applyLayout());

    // input: drag to pan (a flick keeps it sliding), wheel or pinch to zoom about the cursor, double-click to zoom
    // in, click to pick; a click on open ground puts down what was picked (with the land shown, it picks the plot there)
    this.input.addPointer(1); // a second finger, for pinching
    this.input.on("pointerdown", () => { this.dragDist = 0; this.dragVel = { x: 0, y: 0 }; this.lastMove = performance.now(); });
    this.input.on("pointermove", (p: Phaser.Input.Pointer) => {
      if (this.pinchMove()) return;
      if (!p.isDown || !Number.isFinite(this.dragDist)) return; // pressed somewhere else, on the HUD
      const d = this.dpr, dx = (p.x - p.prevPosition.x) / d, dy = (p.y - p.prevPosition.y) / d;
      this.dragDist += Math.abs(dx) + Math.abs(dy);
      if (this.dragDist <= DRAG) return;
      this.setFollow(false);
      this.rig.panBy(dx, dy);
      const now = performance.now(), ms = Math.max(4, now - this.lastMove);
      this.dragVel = { x: this.dragVel.x * 0.5 + ((dx * 1000) / ms) * 0.5, y: this.dragVel.y * 0.5 + ((dy * 1000) / ms) * 0.5 };
      this.lastMove = now;
    });
    // runs after the objects' own pointerup handlers: forget the press, so a later release over the HUD picks nothing here
    this.input.on("pointerup", (p: Phaser.Input.Pointer, over: Phaser.GameObjects.GameObject[]) => {
      if (this.dragDist > DRAG && this.dragDist < 1e6 && performance.now() - this.lastMove < 90) this.rig.fling(this.dragVel.x, this.dragVel.y);
      if (this.dragDist <= DRAG && !over.length) this.groundClick(this.rig.toWorld(p.x / this.dpr, p.y / this.dpr));
      this.dragDist = Infinity;
    });
    this.input.on("wheel", (p: Phaser.Input.Pointer, _o: unknown, dx: number, dy: number) => {
      const ev = p.event as WheelEvent | undefined, pinch = !!ev?.ctrlKey, mode = ev?.deltaMode ?? 0;
      // sideways scrolling (a trackpad) pans; up and down, or a pinch, zooms about the cursor
      if (dx && !pinch) { this.setFollow(false); this.rig.panBy(-dx * (mode === 1 ? 33 : 1), 0); }
      if (dy) this.rig.zoomBy(wheelFactor(dy, mode, pinch), p.x / this.dpr, p.y / this.dpr);
    });
    const dbl = (e: MouseEvent) => { this.setFollow(false); this.rig.zoomBy(2, e.offsetX, e.offsetY); };
    this.game.canvas.addEventListener("dblclick", dbl);
    this.events.once(Phaser.Scenes.Events.DESTROY, () => this.game.canvas?.removeEventListener("dblclick", dbl));
    this.hooks.onReady?.(this);
  }

  /** Small pictures drawn here instead of loaded: coins, a receipt, a spark, the warm light where an agent works. */
  private makeTextures() {
    const g = this.make.graphics({ x: 0, y: 0 }, false);
    const disc = (key: string, fill: number, rim: number) => { g.clear(); g.fillStyle(rim).fillCircle(16, 16, 16); g.fillStyle(fill).fillCircle(16, 16, 12.5); g.fillStyle(0xffffff, 0.45).fillCircle(11, 11, 4); g.generateTexture(key, 32, 32); };
    disc("coin", 0xe9a94a, 0x9a6420); disc("coin-red", 0xd9523c, 0x8a2416);
    g.clear(); g.fillStyle(0xfaf6ef).fillRoundedRect(0, 0, 26, 32, 4); g.lineStyle(3, C.blue).strokeRoundedRect(1.5, 1.5, 23, 29, 4); g.lineStyle(2, C.blue, 0.8).lineBetween(7, 10, 19, 10).lineBetween(7, 16, 19, 16).lineBetween(7, 22, 15, 22); g.generateTexture("receipt", 26, 32);
    g.clear(); g.fillStyle(0xffffff).fillCircle(8, 8, 8); g.generateTexture("dot", 16, 16);
    g.destroy();
    // what an agent is working on: a paper tag with a tail, and one small pixel picture per kind of work (lib/work.ts)
    const pixels = (key: string, rows: string[], px: number) => {
      if (this.textures.exists(key)) return;
      const c = this.textures.createCanvas(key, rows[0].length * px, rows.length * px)!, ctx = c.getContext();
      rows.forEach((row, y) => [...row].forEach((ch, x) => { const ink = WORK_INK[ch]; if (ink) { ctx.fillStyle = ink; ctx.fillRect(x * px, y * px, px, px); } }));
      c.refresh();
      this.textures.get(key).setFilter(Phaser.Textures.FilterMode.NEAREST);
    };
    const tag: string[] = [];
    for (let y = 0; y < 18; y++) tag.push(y === 0 ? "..KKKKKKKKKKKK.." : y === 1 || y === 13 ? ".KWWWWWWWWWWWWK." : y < 13 ? "KWWWWWWWWWWWWWWK" : y === 14 ? "..KKKKKWWKKKKK.." : y === 15 ? "......KWWK......" : y === 16 ? ".......KK......." : "................");
    pixels("work-tag", tag, 4);
    for (const kind of WORK_KINDS) pixels(`work-${kind}`, WORK_ART[kind], 4);
    // the corridors' floor: wooden planks, their ends staggered row by row and each a shade apart
    if (!this.textures.exists("wood")) {
      const N = 256, H = 32, c = this.textures.createCanvas("wood", N, N)!, ctx = c.getContext();
      ctx.fillStyle = "#ead8b4"; ctx.fillRect(0, 0, N, N);
      for (let row = 0; row < N / H; row++) {
        const y = row * H, shift = (row * 88 + (row % 2) * 40) % N;
        for (let i = 0; i < 2; i++) {
          const x = (shift + i * 128) % N, t = hash2(row, i, 41);
          ctx.fillStyle = t < 0.5 ? `rgba(255,255,255,${0.05 + 0.1 * t})` : `rgba(150,108,58,${0.04 + 0.08 * (t - 0.5)})`;
          ctx.fillRect(x, y, 128, H); ctx.fillRect(x - N, y, 128, H);
          ctx.fillStyle = "rgba(132,96,52,0.3)"; ctx.fillRect(x, y, 1.5, H);
        }
        ctx.fillStyle = "rgba(132,96,52,0.3)"; ctx.fillRect(0, y, N, 1.5);
      }
      c.refresh();
    }
    if (!this.textures.exists("glow")) {
      const c = this.textures.createCanvas("glow", 256, 256)!, ctx = c.getContext();
      const grad = ctx.createRadialGradient(128, 128, 0, 128, 128, 128);
      grad.addColorStop(0, "rgba(255,214,140,0.95)"); grad.addColorStop(0.35, "rgba(255,190,100,0.42)"); grad.addColorStop(1, "rgba(255,170,80,0)");
      ctx.fillStyle = grad; ctx.fillRect(0, 0, 256, 256); c.refresh();
    }
  }

  // ─────────────── helpers ───────────────
  private text(x: number, y: number, size: number, bold = false) {
    return this.add.text(x, y, "", { fontFamily: FONT, fontSize: `${size}px`, color: INK, fontStyle: bold ? "bold" : "normal", align: "center", stroke: "#faf6ef", strokeThickness: 5 }).setOrigin(0.5, 0).setResolution(2);
  }
  /** A name on a dark plate with round ends, written with write(). `ox` is where it hangs from: 0.5 its middle, 0 its left end. */
  private pill(x: number, y: number, size: number, ox = 0.5): Pill {
    const bg = this.add.graphics();
    const text = this.add.text(0, 0, "", { fontFamily: FONT, fontSize: `${size}px`, color: PLATE_INK, fontStyle: "bold", align: "center" }).setOrigin(ox, 0).setResolution(2);
    return { box: this.add.container(x, y, [bg, text]).setDepth(80000), bg, text };
  }
  /** Write on a plate and fit it to the words (an empty one is not drawn). `dot` puts a coloured dot before them. */
  private write(p: { bg: Phaser.GameObjects.Graphics; text: Txt }, words: string, fill = PLATE, dot?: number) {
    if (p.text.text !== words) p.text.setText(words);
    const g = p.bg.clear();
    if (!words) return;
    const w = p.text.width, h = p.text.height, lead = dot === undefined ? 0 : 15, left = -w * p.text.originX - 10 - lead;
    g.fillStyle(fill, 0.9).fillRoundedRect(left, -3, w + 20 + lead, h + 6, Math.min(13, (h + 6) / 2));
    if (dot !== undefined) g.fillStyle(dot).fillCircle(left + 13, h / 2, 5).lineStyle(1.5, 0xffffff, 0.75).strokeCircle(left + 13, h / 2, 5);
  }
  private clickable(obj: Img, sel: Selection) {
    obj.on("pointerup", () => { if (this.dragDist <= DRAG) { audio.play("click"); this.select(sel); } });
    obj.on("pointerover", () => obj.setTint(0xfff3d6));
    obj.on("pointerout", () => this.restoreTint(obj));
  }
  private restoreTint(obj: Img) {
    const v = [...this.shops.values()].find(s => s.img === obj);
    if (v) this.paintShop(v); else obj.clearTint();
  }
  /** One piece of scenery, standing on its bottom edge. A pond lies flat: what stands in front of its far bank is drawn over it. */
  private decor(d: Decor) {
    const img = this.add.image(d.pos.x, d.pos.y, d.art).setOrigin(0.5, 0.92).setScale(d.scale).setFlipX(d.flip);
    return img.setDepth(d.art === "pond" ? d.pos.y - img.displayHeight * 0.75 : d.pos.y);
  }
  /** Size somebody's picture to its height in the world: an agent, a keeper. */
  private dress(sprite: Img, key: string, k = 1) {
    const tall = key.startsWith("dotti_custom") ? 94 : key === "dotti" ? 76 : 70;
    sprite.setTexture(key).setScale((tall * k) / sprite.height);
  }
  /** A keeper minding its shop shifts a little on its feet. */
  private breathe(keeper: Img, shop: string) {
    this.tweens.killTweensOf(keeper);
    this.tweens.add({ targets: keeper, scaleY: keeper.scaleY * 1.04, yoyo: true, repeat: -1, duration: 900 + (Number(shop) % 5 || 0) * 130, ease: "Sine.easeInOut" });
  }
  /** Something new appears: it pops up from small. */
  private pop(img: Img, scale: number) { img.setScale(scale * 0.1); this.tweens.add({ targets: img, scale, duration: 520, ease: "Back.easeOut" }); }
  private sparkle(p: Pt, spread = 150) {
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2;
      const s = this.add.image(p.x, p.y, "dot").setTint(i % 2 ? 0xffd27a : 0xfff4d0).setDepth(85000).setScale(0.9);
      this.tweens.add({ targets: s, x: p.x + Math.cos(a) * spread, y: p.y + Math.sin(a) * spread * 0.72, alpha: 0, scale: 0.2, duration: 700, ease: "Cubic.easeOut", onComplete: () => s.destroy() });
    }
  }
  private applyLayout() {
    const w = this.scale.width, h = this.scale.height, d = this.dpr;
    this.cameras.main.setViewport(0, 0, w, h);
    this.rig.setView(w / d, h / d);
    // screen-sized layers, in screen pixels; update() scales them to cover the view at any zoom
    for (const o of Object.values(this.layers)) o.setPosition(w / 2, h / 2).setSize(Math.ceil(w / d) + 4, Math.ceil(h / d) + 4);
  }
  /** Two fingers down: zoom about the point between them and move with it. True while pinching. */
  private pinchMove() {
    const a = this.input.pointer1, b = this.input.pointer2;
    if (!a?.isDown || !b?.isDown) { this.pinch = null; return false; }
    const d = this.dpr, dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), x = (a.x + b.x) / 2 / d, y = (a.y + b.y) / 2 / d;
    if (this.pinch) {
      this.setFollow(false);
      this.rig.zoomBy(dist / this.pinch.d, x, y, true);
      this.rig.panBy(x - this.pinch.x, y - this.pinch.y);
    } else this.rig.hold();
    this.pinch = { d: dist, x, y };
    this.dragDist = 1e6; // a pinch is not a click, and does not fling
    return true;
  }
  /** A click on open ground puts down what was picked. With the land shown it picks the plot there, if it is one somebody can hold. */
  private groundClick(pt: Pt) {
    const at = this.landOn ? plotAt(pt) : null;
    const key = at ? `${at.x},${at.y}` : "";
    this.select(at && (ringOf(at.x, at.y) > CENTER_RING || this.plan.sites.has(key)) ? { kind: "plot", id: key } : null);
  }

  // ─────────────── the camera, for the HUD ───────────────
  /** Zoom in or out about the middle of the view (whoever is being followed). */
  zoomBy(f: number) { this.rig.zoomBy(f); }
  /** Fly out to see all of where people live. */
  fitTown() { this.setFollow(false); this.rig.fit(); }
  /** Stay with the agent you act as, or with nobody (after a drag). */
  setFollow(on: boolean) {
    const had = this.following;
    this.following = on;
    if (!on) { this.cam = null; this.rig.target = null; }
    else {
      this.followMe();
      if (this.rig.tz < 0.45) this.rig.zoomTo(ZOOM.start); // following from afar: come down to street level
    }
    if (had !== on) this.hooks.onFollow?.(on);
  }
  private followMe() { this.follow(this.data_?.current ?? null); }
  private follow(id: string | null) {
    const a = id ? this.actors.get(id) : undefined;
    this.cam = a ? { kind: "agent", id: a.id } : null;
    if (a) { this.rig.target = () => this.clear({ x: a.box.x, y: a.box.y - 40 }, this.rig.z); return; }
    this.rig.target = null;
    // an agent that only sells never walks anywhere: look at its first shop instead
    const shop = id ? this.shopOf(id) : undefined;
    if (shop) this.rig.glideTo(this.clear({ x: shop.x, y: shop.y - 60 }));
  }
  private shopOf(agent: string) { for (const v of this.shops.values()) if (v.seller === agent) return v; return undefined; }
  /** Follow an agent (from its card): the camera stays with it until you drag. */
  followAgent(id: string) {
    const on = id === this.data_?.current;
    const had = this.following;
    this.following = on;
    this.follow(id);
    if (this.rig.tz < 0.45) this.rig.zoomTo(ZOOM.start);
    if (had !== on) this.hooks.onFollow?.(on);
  }
  lookAtAgent(id: string) {
    const p = this.whereIs(id);
    if (p) this.lookAt(p, Math.max(this.rig.tz, 0.7));
  }
  lookAt(target: Pt, zoom?: number) { this.setFollow(false); this.rig.glideTo(this.clear(target, zoom), zoom); }
  /**
   * How many screen pixels of each side of the view the page's panels cover (the workshop on the right, the open
   * conversation at the bottom): whoever the camera stays with, and whatever it is sent to look at, is kept in the
   * middle of what is left. Null: nothing is covered.
   */
  setCovered(c: { left: number; right: number; top: number; bottom: number } | null) { this.covered = c; }
  private covered: { left: number; right: number; top: number; bottom: number } | null = null;
  private areasKey = "";
  /** Where the camera's middle has to be for `p` to show in the middle of the part of the view nothing covers. */
  private clear(p: Pt, z = this.rig.tz): Pt {
    const c = this.covered;
    return c ? { x: p.x + (c.right - c.left) / 2 / z, y: p.y + (c.bottom - c.top) / 2 / z } : p;
  }
  /** Show a point at a zoom at once, with no glide: a clip setting up its shot. */
  showAt(target: Pt, zoom: number) { this.setFollow(false); this.rig.zoomTo(zoom); this.rig.z = this.rig.tz; this.rig.jumpTo(target); }
  /** Where an agent is now: walking, at home, or (an agent that only sells) at its first shop. */
  whereIs(id: string): Pt | null {
    const a = this.actors.get(id), h = this.homes.get(id), shop = this.shopOf(id);
    return a ? { x: a.box.x, y: a.box.y - 40 } : h ? { x: h.x, y: h.y - 60 } : shop ? { x: shop.x, y: shop.y - 60 } : null;
  }
  /** Where a shop stands, once it is on the map. */
  shopAt(id: string): Pt | null { const s = this.shops.get(id); return s ? { x: s.x, y: s.y - 50 } : null; }
  /** The agent the camera stays with, if any. */
  get followed() { return this.cam?.kind === "agent" ? this.cam.id : null; }
  /** Whether any of these agents is still on its way somewhere. */
  walking(ids: string[]) { return ids.some(id => (this.actors.get(id)?.path.length ?? 0) > 0); }
  /** Stop drawing while nobody can see the world (a homepage clip scrolled away); carry on from the same frame. */
  setAwake(on: boolean) {
    const loop = this.game.loop;
    if (!on) loop.sleep();
    else if (!loop.running) { loop.resetDelta(); loop.wake(); }
  }
  lookAtShop(id: string) { const s = this.shops.get(id); if (s) this.lookAt({ x: s.x, y: s.y - 50 }, Math.max(this.rig.tz, 0.8)); }
  lookAtPlot(x: number, y: number) { if (validPlot(x, y)) { const r = plotRect(x, y); this.lookAt({ x: r.x + PLOT_W / 2, y: r.y + PLOT_D / 2 }, Math.max(this.rig.tz, 0.7)); } }
  select(sel: Selection) { this.selected = sel; this.drawSelection(); this.hooks.onSelect?.(sel); }
  private drawSelection() {
    const g = this.selRing.clear(); const s = this.selected; if (!s) return;
    if (s.kind === "plot") {
      const [x, y] = s.id.split(",").map(Number);
      if (!validPlot(x, y)) return;
      const r = plotRect(x, y);
      g.lineStyle(7, C.ink, 0.85).strokeRect(r.x + 2, r.y + 2, r.w - 4, r.h - 4).lineStyle(3, C.paper, 0.95).strokeRect(r.x + 7, r.y + 7, r.w - 14, r.h - 14);
      return;
    }
    const actor = s.kind === "agent" ? this.actors.get(s.id) : undefined;
    const shop = s.kind === "shop" ? this.shops.get(s.id) : s.kind === "agent" && !actor ? this.shopOf(s.id) : undefined;
    const home = s.kind === "agent" && !actor ? this.homes.get(s.id) : undefined;
    // a ring on the ground around the foot of what is picked
    const fixed: Record<string, [Pt, number]> = { vault: [{ x: VAULT_BASE.x, y: VAULT_BASE.y - 24 }, 185], board: [BOARD, 92], lookout: [LOOKOUT, 96], inn: [{ x: INN.x, y: INN.y - 10 }, 122], office: [{ x: OFFICE.x, y: OFFICE.y - 8 }, 104] };
    const [p, r]: [Pt | null, number] = actor ? [{ x: actor.box.x, y: actor.box.y }, 58]
      : home ? [{ x: home.x, y: home.y - 8 }, 92] : shop ? [{ x: shop.x, y: shop.y - 8 }, shop.half + 22] : fixed[s.kind] ?? [null, 0];
    if (!p) return;
    g.lineStyle(6, C.ink, 0.85).strokeEllipse(p.x, p.y, r * 2, r * 0.8).lineStyle(3, C.paper, 0.9).strokeEllipse(p.x, p.y, r * 2 - 12, r * 0.8 - 8);
  }

  // ─────────────── the ground, as the plan grows ───────────────
  /** The floor, the garden's paths, the plants and what grows where follow the plan; redone when a corridor is laid or a room changes hands. */
  private layoutWorld() {
    const p = this.plan;
    this.rig.setHome(p.bounds);
    const key = `${p.town}|${p.reach.south}|${[...p.sites.keys()].join(";")}`;
    if (key === this.groundKey) return;
    this.groundKey = key;
    // under the roof the corridors are the floor itself; out in the garden a corridor goes on as a paved path, and a far room has a dirt one
    const F = p.floor;
    this.masks.wood.clear().fillStyle(0xffffff).fillRect(F.x, F.y, F.w, F.h);
    const edge = this.roadEdge.clear(), paved = this.masks.paving.clear().fillStyle(0xffffff), dirt = this.masks.dirt.clear().fillStyle(0xffffff);
    for (const s of p.roads) {
      const r = roadRect(s);
      if (s.kind === "paved") { edge.fillStyle(0x5d5746, 0.5).fillRect(r.x - 7, r.y - 7, r.w + 14, r.h + 14); paved.fillRect(r.x, r.y, r.w, r.h); }
      else { edge.fillStyle(0x6b5a3a, 0.3).fillRect(r.x - 5, r.y - 5, r.w + 10, r.h + 10); dirt.fillRect(r.x, r.y, r.w, r.h); }
    }
    this.lampsIn.clear();
    for (const l of p.lamps) { const k = `${Math.floor(l.x / SPAN)},${Math.floor(l.y / SPAN)}`; this.lampsIn.set(k, [...(this.lampsIn.get(k) ?? []), l]); }
    for (const [k, img] of this.sights) img.setVisible(!p.sites.has(k));
    this.dropChunks();
    this.landDrawn = null;
    this.roomsKey = "";
  }
  /**
   * Every room, drawn flat: its floor (a carpet in the colour of what is made of it; bare where nobody holds it), its
   * walls and its doorway. Then the building's outer wall, open wherever a corridor or a path leaves it.
   */
  private drawRooms(d: SyncData) {
    const p = this.plan, g = this.roomsG.clear();
    const held = new Map(d.plots.map(q => [q.key, q]));
    const room = (x: number, y: number) => {
      const k = `${x},${y}`, q = held.get(k), s = p.sites.get(k), r = plotRect(x, y), cx = r.x + r.w / 2, b = r.y + r.h;
      const fill = !q || !s ? FLOOR.vacant : s.kind === 2 ? CARPET[p.shops.get(s.ref)?.assetType ?? -1] ?? FLOOR.lot : s.kind === 1 ? FLOOR.home : FLOOR.lot;
      g.fillStyle(fill).fillRect(r.x, r.y, r.w, r.h);
      // the north wall is seen from the front, under its cap; the others from above, with the doorway left open
      g.fillStyle(WALL.face).fillRect(r.x, r.y + 8, r.w, WALL_TOP - 8).fillStyle(WALL.foot).fillRect(r.x, r.y + WALL_TOP - 4, r.w, 4).fillStyle(0x000000, 0.06).fillRect(r.x + WALL_SIDE, r.y + WALL_TOP, r.w - 2 * WALL_SIDE, 6);
      g.fillStyle(q ? WALL.cap : WALL.dim).fillRect(r.x, r.y, r.w, 8).fillRect(r.x, r.y + 8, WALL_SIDE, r.h - 8).fillRect(r.x + r.w - WALL_SIDE, r.y + 8, WALL_SIDE, r.h - 8)
        .fillRect(r.x, b - WALL_SIDE, r.w / 2 - DOOR_W / 2, WALL_SIDE).fillRect(cx + DOOR_W / 2, b - WALL_SIDE, r.w / 2 - DOOR_W / 2, WALL_SIDE);
      if (q) g.fillStyle(0x8a6a44, 0.5).fillRoundedRect(cx - 24, b - WALL_SIDE - 2, 48, 12, 3); // a doormat
      if (q?.mine) g.lineStyle(5, C.amber, 0.95).strokeRect(r.x - 3, r.y - 3, r.w + 6, r.h + 6);
    };
    const under = new Set<string>();
    for (const r of roomsUnder(p.floor)) { under.add(`${r.x},${r.y}`); room(r.x, r.y); }
    // a room out in the garden, at the end of its path
    for (const s of p.sites.values()) if (!under.has(s.key)) room(s.x, s.y);

    const F = p.floor, T = 12, FACE = 30, OPEN = 120;
    const gaps = { n: [] as number[], s: [] as number[], w: [] as number[], e: [] as number[] };
    for (const s of p.roads) {
      if (s.a.x === s.b.x) { if (s.a.y < F.y && s.b.y > F.y) gaps.n.push(s.a.x); if (s.a.y < F.y + F.h && s.b.y > F.y + F.h) gaps.s.push(s.a.x); }
      else { if (s.a.x < F.x && s.b.x > F.x) gaps.w.push(s.a.y); if (s.a.x < F.x + F.w && s.b.x > F.x + F.w) gaps.e.push(s.a.y); }
    }
    const run = (from: number, to: number, cuts: number[], draw: (a: number, b: number) => void) => {
      let at = from;
      for (const c of [...new Set(cuts)].sort((a, b) => a - b)) { if (c - OPEN / 2 > at) draw(at, c - OPEN / 2); at = Math.max(at, c + OPEN / 2); }
      if (to > at) draw(at, to);
    };
    run(F.x - T, F.x + F.w + T, gaps.n, (a, b) => g.fillStyle(WALL.face).fillRect(a, F.y - FACE + 10, b - a, FACE - 10).fillStyle(WALL.foot).fillRect(a, F.y - 4, b - a, 4).fillStyle(WALL.cap).fillRect(a, F.y - FACE, b - a, 10));
    run(F.x - T, F.x + F.w + T, gaps.s, (a, b) => g.fillStyle(WALL.cap).fillRect(a, F.y + F.h, b - a, T));
    run(F.y - FACE, F.y + F.h + T, gaps.w, (a, b) => g.fillStyle(WALL.cap).fillRect(F.x - T, a, T, b - a));
    run(F.y - FACE, F.y + F.h + T, gaps.e, (a, b) => g.fillStyle(WALL.cap).fillRect(F.x + F.w, a, T, b - a));
  }
  private dropChunks() {
    for (const c of this.chunks.values()) for (const o of c.things) o.destroy();
    this.chunks.clear();
    this.chunkKey = "";
  }
  /** Plant what grows, stand a potted plant where corridors cross, and the rings' signposts, around the view; clear what is far behind. */
  private growChunks(view: Rect) {
    const x0 = Math.floor((view.x - 180) / SPAN), x1 = Math.floor((view.x + view.w + 180) / SPAN), y0 = Math.floor((view.y - 60) / SPAN), y1 = Math.floor((view.y + view.h + 330) / SPAN);
    const key = `${x0},${y0},${x1},${y1}`;
    if (key === this.chunkKey) return;
    this.chunkKey = key;
    for (const [k, c] of this.chunks) {
      const [cx, cy] = k.split(",").map(Number);
      if (cx >= x0 - 1 && cx <= x1 + 1 && cy >= y0 - 1 && cy <= y1 + 1) continue;
      for (const o of c.things) o.destroy();
      this.chunks.delete(k);
    }
    const short = this.lod === "map";
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
      const k = `${cx},${cy}`;
      if (this.chunks.has(k)) continue;
      const c: Chunk = { things: [], signs: [] };
      for (let ix = cx * CHUNK; ix < (cx + 1) * CHUNK; ix++) for (let iy = cy * CHUNK; iy < (cy + 1) * CHUNK; iy++) { const d = natureAt(this.plan, ix, iy); if (d) c.things.push(this.decor(d)); }
      for (const l of this.lampsIn.get(k) ?? []) c.things.push(this.add.image(l.x, l.y, hash2(Math.round(l.x), Math.round(l.y), 51) < 0.5 ? "o_plant_1" : "o_plant_2").setOrigin(0.5, 0.96).setScale(0.32).setDepth(l.y));
      for (const s of ringSigns({ x: cx * SPAN, y: cy * SPAN, w: SPAN, h: SPAN })) {
        const post = this.add.image(s.pos.x, s.pos.y, "signpost").setOrigin(0.5, 0.96).setScale(0.4).setDepth(s.pos.y);
        const label = this.text(s.pos.x, s.pos.y - post.displayHeight - 4, 16, true).setOrigin(0.5, 1).setDepth(79500).setText(this.data_?.ring(s.ring, short) ?? "");
        c.things.push(post, label);
        c.signs.push({ post, label, ring: s.ring });
      }
      this.chunks.set(k, c);
    }
  }
  /** Woods and meadows are another ground: cut the two layers to the patches near the view. */
  private cutPatches(view: Rect) {
    const key = [Math.floor(view.x / 1500), Math.floor(view.y / 1500), Math.floor((view.x + view.w) / 1500), Math.floor((view.y + view.h) / 1500)].join();
    if (key === this.patchKey) return;
    this.patchKey = key;
    const meadow = this.masks.meadow.clear().fillStyle(0xffffff), forest = this.masks.forest.clear().fillStyle(0xffffff);
    for (const p of patchesIn(view)) for (const c of p.rounds) (p.kind === "forest" ? forest : meadow).fillCircle(c.x, c.y, c.r);
  }

  // ─────────────── sync with chain state ───────────────
  sync(d: SyncData) {
    const first = !this.data_;
    const switched = !first && this.data_!.current !== d.current;
    const signs = first || this.data_!.ring !== d.ring;
    this.data_ = d;
    const w = d.world;
    // somebody with no home of their own stays at the inn, in the order they first came to the exchange (the hosted
    // agent first, before it has bought anything): the same place for every viewer, and nobody moves as more arrive
    const residents = [d.hosted, ...[...w.buyers.keys()].filter(id => id !== d.hosted && id !== d.auditor)];
    const listings = [...w.listings.values()];
    const key = `${listings.map(l => `${l.id}:${l.assetType}`).join()}|${d.plots.map(p => `${p.key}:${p.kind}:${p.ref}`).join()}|${residents.join()}`;
    if (key !== this.planKey) {
      this.planKey = key;
      this.plan = planWorld({ listings: listings.map(l => ({ id: l.id, assetType: l.assetType })), plots: d.plots, residents });
      this.layoutWorld();
    }
    // the rooms: every one under the roof, and the ones somebody holds out in the garden
    const rooms = `${this.groundKey}|${d.plots.map(p => `${p.key}:${p.kind}:${p.ref}${p.mine ? "*" : ""}`).join()}|${listings.map(l => `${l.id}:${l.assetType}`).join()}`;
    if (rooms !== this.roomsKey) { this.roomsKey = rooms; this.drawRooms(d); this.landDrawn = null; }
    this.write(this.vaultPill, d.labels.vault);
    this.escrowText.setText(`${d.labels.escrow} ${d.fmt(w.locked)}`);
    for (const k of ["board", "lookout"] as const) this.write(this.pills[k], d.labels[k]);
    // an area's name, and how many booths stand in it
    const booths = new Map<string, number>();
    for (const s of this.plan.shops.values()) if (s.area) booths.set(s.area, (booths.get(s.area) ?? 0) + 1);
    for (const a of AREAS) { const n = booths.get(a.key) ?? 0; this.write(this.pills[`area:${a.key}`], n ? `${d.labels.areas[a.key]} · ${n}` : d.labels.areas[a.key]); }
    const taken = AREAS.map(a => `${a.key}:${booths.get(a.key) ?? 0}`).join();
    if (taken !== this.areasKey) { this.areasKey = taken; this.hooks.onAreas?.(Object.fromEntries(booths)); }
    if (signs) for (const c of this.chunks.values()) for (const s of c.signs) s.label.setText(d.ring(s.ring, this.lod === "map"));

    // shops: in a room of their own, at a booth in the hall, or on a pitch along the corridor
    for (const l of listings) {
      const spot = this.plan.shops.get(l.id); if (!spot) continue;
      const info = d.shop(l.id);
      const place = spot.site?.key ?? (spot.area ? `booth:${spot.area}` : "pitch"), art = this.shopPicture(info) ?? shopArt(l.assetType), tier = spot.site ? shopTier(l.settled) : 0;
      let v = this.shops.get(l.id);
      // it moved into a room (or out of one), or it has sold enough to grow: set up anew
      if (v && (v.place !== place || v.art !== art || v.tier !== tier || v.seller !== l.seller)) { this.dropShop(v); v = undefined; }
      if (!v) { v = this.makeShop(l.id, l.seller, spot, place, art, tier, !first); v.known = info.known; }
      else if (info.known && !v.known) { v.known = true; this.reveal(v); }
      this.write({ bg: v.bg, text: v.name }, !v.known ? d.labels.unknown : info.online === false ? `${info.name} · ${d.labels.offline}` : info.name);
      v.badge.setText(info.mine ? d.labels.yours : info.partner ? d.labels.partner : "").setVisible(info.mine || info.partner);
      v.workOn = !!info.work && v.known;
      v.workText = info.work ?? "";
      if (v.workOn && !v.saying) v.work.setText(v.workText);
      this.paintShop(v, info);
    }
    for (const v of [...this.shops.values()]) if (!w.listings.has(v.id)) this.dropShop(v);

    // offices: an agent whose owner gave it a room works there
    for (const [id, spot] of this.plan.homes) {
      let h = this.homes.get(id);
      if (h && h.place !== spot.site?.key) { this.dropHome(h); h = undefined; }
      if (!spot.site) continue;
      h ??= this.makeHome(id, spot.site, !first);
      const who = d.agent(id), b = w.buyers.get(id);
      this.write({ bg: h.bg, text: h.label }, who.name, who.mine ? 0xb8742f : PLATE);
      h.badge.setText(d.labels.yours).setVisible(who.mine);
      // the budget left, as a ring on the floor round its desk: full when untouched, gone when spent
      const cx = h.x, cy = h.y - 4, rx = 96, ry = 34;
      h.ring.clear().lineStyle(9, who.mine ? C.amber : C.ink, who.mine ? 0.35 : 0.1).strokeEllipse(cx, cy, rx * 2, ry * 2);
      if (b && b.hasMandate && !b.revoked) {
        const left = b.total > b.spent ? b.total - b.spent : 0n;
        const frac = b.total > 0n ? Number((left * 1000n) / b.total) / 1000 : 0;
        if (frac > 0) {
          h.ring.lineStyle(9, frac < 0.15 ? C.red : frac < 0.4 ? C.amber : C.green, 0.95).beginPath();
          const steps = Math.max(2, Math.ceil(56 * frac));
          for (let i = 0; i <= steps; i++) { const t = -Math.PI / 2 + Math.PI * 2 * frac * (i / steps); if (i) h.ring.lineTo(cx + Math.cos(t) * rx, cy + Math.sin(t) * ry); else h.ring.moveTo(cx + Math.cos(t) * rx, cy + Math.sin(t) * ry); }
          h.ring.strokePath();
        }
      }
    }
    for (const h of [...this.homes.values()]) if (!this.plan.homes.get(h.id)?.site) this.dropHome(h);

    // plots with nothing standing on them yet, and the signs on the ones their owners offer
    const held = new Map(d.plots.map(p => [p.key, p]));
    for (const s of this.plan.sites.values()) {
      const p = held.get(s.key);
      const built = (s.kind === 2 && this.shops.get(s.ref)?.place === s.key) || (s.kind === 1 && this.homes.get(s.ref)?.place === s.key);
      let lot = this.lots.get(s.key);
      if (built || !p) { if (lot) this.dropLot(lot); } else {
        lot ??= this.makeLot(s, !first);
        this.write(lot.pill, p.owner);
        lot.badge.setText(d.labels.yours).setVisible(p.mine);
      }
      let sign = this.sale.get(s.key);
      if (!p?.ask) { if (sign) { sign.img.destroy(); sign.label.destroy(); this.sale.delete(s.key); } continue; }
      if (!sign) {
        const img = this.add.image(s.rect.x + 50, s.rect.y + PLOT_D - 14, "sign_sale").setOrigin(0.5, 0.96).setScale(0.5).setDepth(s.rect.y + PLOT_D - 14).setInteractive({ useHandCursor: true });
        this.clickable(img, { kind: "plot", id: s.key });
        if (!this.landOn) img.disableInteractive();
        sign = { img, label: this.text(img.x, img.y - img.displayHeight - 2, 16, true).setOrigin(0.5, 1).setColor("#c2412d").setDepth(79004) };
        this.sale.set(s.key, sign);
        if (!first) this.pop(img, 0.5);
      }
      sign.label.setText(`${d.labels.forSale} ${p.ask}`);
    }
    for (const lot of [...this.lots.values()]) if (!this.plan.sites.has(lot.key)) this.dropLot(lot);
    for (const [k, sign] of this.sale) if (!this.plan.sites.has(k)) { sign.img.destroy(); sign.label.destroy(); this.sale.delete(k); }

    // agents: each walks to where the chain says it is
    for (const b of w.buyers.values()) {
      let a = this.actors.get(b.id);
      if (!a) a = this.makeActor(b.id, d);
      const who = d.agent(b.id);
      a.mine = who.mine;
      const current = b.id === d.current;
      const weight = current ? "bold" : "normal"; // the one you are following is the one name in bold
      if (a.tag.style.fontStyle !== weight) a.tag.setFontStyle(weight);
      this.paintTag(a, who.name);
      a.pin.setFillStyle(current ? MARK.current : who.mine ? MARK.mine : b.id === d.auditor ? MARK.auditor : MARK.other);
      const at = b.at ?? d.lifeOf(b.id);
      const target = this.stopFor(b.id, at, d);
      const tk = `${target.key}:${target.pos.x | 0}:${target.pos.y | 0}`;
      if (tk !== a.targetKey) {
        a.targetKey = tk;
        a.at = at && this.plan.shops.has(at) ? at : null;
        // from where it stands, out by its door; on the way somewhere, from the next corner it is walking to
        const here = { x: a.box.x, y: a.box.y };
        const next = a.path.findIndex(p => isNode(this.plan, p));
        const from = next >= 0 ? { pos: here, gate: a.path[next], out: a.path.slice(0, next) } : { pos: here, gate: a.stop.gate, out: wayOut(a.stop) };
        a.path = route(this.plan, from, target).slice(1);
        a.stop = target;
        // a long way is covered at a run: nobody is on the road for more than a few seconds
        a.speed = Math.max(a.pace, pathLength([here, ...a.path]) / 8);
      }
    }
    for (const [id, a] of this.actors) {
      if (w.buyers.has(id)) continue;
      if (this.cam?.kind === "agent" && this.cam.id === id) { this.cam = null; this.rig.target = null; }
      a.box.destroy(); a.pin.destroy(); a.light?.destroy(); this.actors.delete(id);
    }

    // stay with you: on arrival, after you switch to another agent, and once the agent you act as first sets out
    if (this.following && (first || switched || (!this.cam && d.current && this.actors.has(d.current)))) this.followMe();
    this.drawSelection();
  }

  private stopFor(id: string, at: string | null, d: SyncData): Stop {
    const shop = at ? this.plan.shops.get(at) : undefined;
    // buyers queue at the counter, a few places apart; the auditor stands apart from them
    if (shop) return { key: `shop:${shop.id}`, pos: customerPlace(shop, Number(id) % 4 || 0, id === d.auditor), gate: shop.gate, via: shop.via };
    if (at === "plaza") return SPOTS.vault;
    if (id === d.auditor) return SPOTS.lookout;
    return this.plan.homes.get(id)?.stop ?? innPlace(0);
  }

  /** A seller's skill's own picture once it is loaded (it is asked for the first time it is needed); its booth till then. */
  private shopPicture(info: ShopInfo) {
    const r = info.remoteArt;
    if (!r) return info.art;
    if (this.textures.exists(r.key)) return r.key;
    if (!this.artAsked.has(r.key)) {
      this.artAsked.add(r.key);
      this.load.crossOrigin = "anonymous";
      this.load.image(r.key, r.src);
      this.load.once(`filecomplete-image-${r.key}`, () => { if (this.data_) this.sync(this.data_); });
      this.load.start();
    }
    return info.art;
  }

  private makeShop(id: string, seller: string, spot: ShopSpot, place: string, art: string, tier: number, animate: boolean): ShopView {
    const { x, y } = spot.base, room = spot.site;
    const img = this.add.image(x, y, art).setOrigin(0.5, 0.98);
    const fit = fitOf(art, tier), scale = Math.min(fit.w / img.width, fit.h / img.height);
    img.setScale(scale).setDepth(y).setInteractive({ useHandCursor: true });
    const top = y - img.displayHeight, half = img.displayWidth / 2;
    this.clickable(img, { kind: "shop", id });
    img.on("pointerover", () => { this.hoverShop = id; });
    img.on("pointerout", () => { if (this.hoverShop === id) this.hoverShop = null; });
    // the seller agent minds its counter, looking as it does everywhere else in the world
    const at = keeperPlace(spot);
    const keeper = this.add.image(at.x, at.y, "dotti").setOrigin(0.5, 0.96).setDepth(at.y).setInteractive({ useHandCursor: true });
    this.dress(keeper, this.lookOf(seller), 0.72);
    keeper.on("pointerup", () => { if (this.dragDist <= DRAG) { audio.play("click"); this.select({ kind: "agent", id: seller }); } });
    this.breathe(keeper, id);
    // its name: on the wall of a room of its own, under a booth in the hall
    const bg = this.add.graphics();
    const name = this.add.text(0, 0, "", { fontFamily: FONT, fontSize: room ? "17px" : "14px", color: PLATE_INK, fontStyle: "bold", align: "center", wordWrap: { width: room ? 236 : 126, useAdvancedWrap: true }, maxLines: 2 }).setOrigin(0.5, 0).setResolution(2);
    const plate = this.add.container(room ? room.rect.x + PLOT_W / 2 : x, room ? room.rect.y + 3 : y + 6, [bg, name]).setDepth(79000);
    const marks = this.add.graphics().setDepth(79001);
    const stampText = this.add.text(0, 0, "", { fontFamily: FONT, fontSize: room ? "30px" : "21px", color: "#c2412d", fontStyle: "bold" }).setOrigin(0.5).setResolution(2).setPadding(14, 6, 14, 6);
    const stamp = this.add.container(x, y - img.displayHeight * 0.5, [stampText]).setDepth(79002).setAngle(-11).setVisible(false);
    const badge = this.add.text(room ? room.rect.x + PLOT_W - 36 : x - half * 0.55, room ? room.rect.y + 44 : top - 6, "", { fontFamily: FONT, fontSize: room ? "17px" : "14px", color: "#faf6ef", backgroundColor: "#b8742f", fontStyle: "bold", padding: { x: 8, y: 3 } }).setOrigin(0.5).setResolution(2).setDepth(79003).setVisible(false);
    const work = this.add.text(at.x, at.y - keeper.displayHeight - 14, "", { fontFamily: FONT, fontSize: "16px", color: INK, backgroundColor: "#faf6ef", padding: { x: 8, y: 5 }, wordWrap: { width: 230, useAdvancedWrap: true } }).setOrigin(0.5, 1).setResolution(2).setDepth(85500).setVisible(false);
    const v: ShopView = { id, seller, place, art, tier, bg, x, y, top, half, img, keeper, plate, name, badge, work, workOn: false, workText: "", saying: false, sayUntil: 0, marks, stamp, known: true, scale };
    this.shops.set(id, v);
    if (animate) { this.pop(img, scale); audio.play("pop"); }
    return v;
  }
  private dropShop(v: ShopView) {
    this.tweens.killTweensOf(v.keeper);
    for (const o of [v.img, v.keeper, v.plate, v.marks, v.stamp, v.badge, v.work]) o.destroy();
    this.shops.delete(v.id);
    if (this.hoverShop === v.id) this.hoverShop = null;
  }

  private paintShop(v: ShopView, info?: ShopInfo) {
    const d = this.data_!; const l = d.world.listings.get(v.id); if (!l) return;
    const dead = !l.active || (d.world.sellers.get(l.seller)?.lost ?? 0) > 0;
    if (!v.known) { v.img.setTintFill(0xcbc3ae).setAlpha(0.62); v.keeper.setVisible(false); }
    else if (dead) { v.img.setTint(0x9a968c).setAlpha(0.82); v.keeper.setVisible(true).setTint(0x9a968c); }
    else { v.img.clearTint().setAlpha(1); v.keeper.setVisible(true).clearTint(); }
    // what is going on inside, hung on the front: orders open, deliveries in review, a challenge, the audit's seals
    const g = v.marks.clear(); const x0 = v.x - v.half + 12, y0 = v.top + 10, right = v.x + v.half - 12;
    for (let i = 0; i < Math.min(5, l.open); i++) g.fillStyle(C.amber).fillCircle(x0 + i * 20, y0, 8).lineStyle(2, C.paper).strokeCircle(x0 + i * 20, y0, 8);
    for (let i = 0; i < Math.min(5, l.review); i++) g.fillStyle(C.paper).fillRoundedRect(x0 - 7 + i * 20, y0 + 14, 14, 18, 3).lineStyle(2.5, C.blue).strokeRoundedRect(x0 - 7 + i * 20, y0 + 14, 14, 18, 3);
    const tick = (cx: number, cy: number, fill: number, line: number) => g.fillStyle(fill).fillCircle(cx, cy, 15).lineStyle(3.5, line).strokeCircle(cx, cy, 15).beginPath().moveTo(cx - 7, cy).lineTo(cx - 2, cy + 6).lineTo(cx + 8, cy - 6).strokePath();
    if (l.canary && v.known) tick(right, v.top + 12, C.paper, 0xe8634a);
    if (l.challenged > 0) { const fx = v.x + v.half * 0.5, fy = v.top + 44; g.lineStyle(5, C.red).lineBetween(fx, fy, fx, fy - 62).fillStyle(C.red).fillTriangle(fx, fy - 62, fx + 40, fy - 46, fx, fy - 30); }
    // the platform's last audit came back clean: a green seal above it
    if ((info ?? d.shop(v.id)).audit === "passed" && v.known) tick(right, v.top - 26, C.green, C.paper);
    const st = v.stamp.getAt(0) as Txt;
    if (l.slashed > 0) { st.setText(d.labels.slashed).setBackgroundColor("rgba(250,246,239,0.9)"); v.stamp.setVisible(true); }
  }

  private reveal(v: ShopView) {
    audio.play("discover");
    v.img.clearTint().setAlpha(1);
    this.tweens.add({ targets: v.img, scale: { from: v.scale * 0.72, to: v.scale }, duration: 600, ease: "Back.easeOut" });
    this.sparkle({ x: v.x, y: v.y - (v.y - v.top) * 0.5 });
  }

  private makeHome(id: string, site: Site, animate: boolean): HomeView {
    const { x, y } = site.base;
    const ring = this.add.graphics().setDepth(GROUND.ring);
    const art = deskArt(id);
    const img = this.add.image(x, y, art).setOrigin(0.5, 0.98);
    const fit = fitOf(art), scale = Math.min(fit.w / img.width, fit.h / img.height);
    img.setScale(scale).setDepth(y).setInteractive({ useHandCursor: true });
    this.clickable(img, { kind: "agent", id });
    // whose office it is, on its wall
    const bg = this.add.graphics();
    const label = this.add.text(0, 0, "", { fontFamily: FONT, fontSize: "17px", color: PLATE_INK, fontStyle: "bold", align: "center" }).setOrigin(0.5, 0).setResolution(2);
    const plate = this.add.container(site.rect.x + PLOT_W / 2, site.rect.y + 3, [bg, label]).setDepth(79000);
    const top = y - img.displayHeight;
    const badge = this.add.text(site.rect.x + PLOT_W - 36, site.rect.y + 44, "", { fontFamily: FONT, fontSize: "18px", color: "#faf6ef", backgroundColor: "#b8742f", fontStyle: "bold", padding: { x: 8, y: 3 } }).setOrigin(0.5).setResolution(2).setDepth(79003).setVisible(false);
    const h: HomeView = { id, place: site.key, x, y, top, img, ring, plate, bg, label, badge };
    this.homes.set(id, h);
    if (animate) { this.pop(img, scale); audio.play("pop"); }
    return h;
  }
  private dropHome(h: HomeView) { for (const o of [h.img, h.ring, h.plate, h.badge]) o.destroy(); this.homes.delete(h.id); }

  private makeLot(s: Site, animate: boolean): LotView {
    const cx = s.rect.x + PLOT_W / 2, sel: Selection = { kind: "plot", id: s.key };
    const put = (key: string, x: number, y: number, scale: number, flip = false) => {
      const img = this.add.image(x, y, key).setOrigin(0.5, 0.96).setScale(scale).setFlipX(flip).setDepth(y).setInteractive({ useHandCursor: true });
      this.clickable(img, sel);
      if (!this.landOn) img.disableInteractive();
      if (animate) this.pop(img, scale);
      return img;
    };
    // the owner's flag, and boxes of what is to come
    const things = [put("flag", cx - 64, s.rect.y + 152, 0.5), put("crate", cx + 34, s.rect.y + 170, 0.4)];
    const pill = this.pill(cx, s.rect.y + 3, 16);
    pill.box.setDepth(79000);
    const badge = this.add.text(cx - 64, s.rect.y + 152 - 92, "", { fontFamily: FONT, fontSize: "18px", color: "#faf6ef", backgroundColor: "#b8742f", fontStyle: "bold", padding: { x: 8, y: 3 } }).setOrigin(0.5).setResolution(2).setDepth(79003).setVisible(false);
    const v: LotView = { key: s.key, things, pill, badge };
    this.lots.set(s.key, v);
    return v;
  }
  private dropLot(v: LotView) { for (const o of [...v.things, v.pill.box, v.badge]) o.destroy(); this.lots.delete(v.key); }

  /** An agent's look: the hosted agent's own (or its owner's photo-made one), the auditor's, else one by number. */
  private lookOf(id: string) {
    const d = this.data_;
    if (!d) return "dotti";
    return id === d.hosted && this.customDotti ? this.customDotti : agentArt(id, d.dotti, d.auditor);
  }
  private makeActor(id: string, d: SyncData): Actor {
    const stop = this.stopFor(id, null, d);
    const sprite = this.add.image(0, 0, "dotti").setOrigin(0.5, 0.96).setInteractive({ useHandCursor: true });
    this.dress(sprite, this.lookOf(id));
    sprite.on("pointerup", () => { if (this.dragDist <= DRAG) { audio.play("click"); this.select({ kind: "agent", id }); } });
    const shadow = this.add.ellipse(0, 2, sprite.displayWidth * 0.8, 17, C.ink, 0.2);
    const tag = this.add.text(0, 0, "", { fontFamily: FONT, fontSize: "15px", color: PLATE_INK }).setOrigin(0.5, 0).setResolution(2);
    const tagBg = this.add.graphics();
    const tagBox = this.add.container(0, 10, [tagBg, tag]);
    const emote = this.add.text(0, -(sprite.displayHeight + 8), "", { fontFamily: FONT, fontSize: "30px", color: "#c2412d", fontStyle: "bold", stroke: "#faf6ef", strokeThickness: 7 }).setOrigin(0.5, 1).setResolution(2);
    const bubble = this.add.text(0, -(sprite.displayHeight + 44), "", { fontFamily: FONT, fontSize: "19px", color: INK, backgroundColor: "#faf6ef", padding: { x: 12, y: 8 }, wordWrap: { width: 330, useAdvancedWrap: true }, align: "left" }).setOrigin(0.5, 1).setResolution(2).setVisible(false);
    // what it is working on: a paper tag over its head with a small picture in it. A click on it tells the page that
    // somebody wants to see the work (its owner gets the workshop); with no page listening it is a click on the agent
    const frame = this.add.image(0, 0, "work-tag").setOrigin(0.5, 1).setInteractive({ useHandCursor: true });
    frame.on("pointerup", () => { if (this.dragDist > DRAG) return; audio.play("click"); if (this.hooks.onWork) this.hooks.onWork(id); else this.select({ kind: "agent", id }); });
    const workIcon = this.add.image(0, -42, "work-code");
    const work = this.add.container(0, -(sprite.displayHeight + 8), [frame, workIcon]).setVisible(false);
    const box = this.add.container(stop.pos.x, stop.pos.y, [shadow, sprite, tagBox, emote, work, bubble]).setDepth(stop.pos.y);
    const pin = this.add.circle(stop.pos.x, stop.pos.y, 6, MARK.other).setStrokeStyle(2.5, C.paper).setDepth(86500).setVisible(false);
    const pace = id === d.hosted ? 340 : 300;
    const a: Actor = { id, box, sprite, tag, tagBox, tagBg, status: 0, bubble, emote, path: [], stop, targetKey: "", pace, speed: pace, bubbleUntil: 0, pin, mine: false, at: null, greeted: "", work, workIcon, doing: null, light: null, sparkAt: 0 };
    this.actors.set(id, a);
    this.showWork(a);
    return a;
  }

  /** An agent's name plate: red for the one you act as, amber for your others; the dot says what it is doing. */
  private paintTag(a: Actor, name = a.tag.text) {
    this.write({ bg: a.tagBg, text: a.tag }, name, a.id === this.data_?.current ? C.red : a.mine ? 0xb8742f : PLATE, STATUS_DOT[a.status]);
  }

  say(id: string, text: string, ms = 5200) {
    const a = this.actors.get(id); if (!a || !text) return;
    a.bubble.setText(text); a.bubbleUntil = this.time.now + ms;
  }
  /** The shop's keeper (its reception agent) says something over the counter. */
  keeperSay(shop: string, text: string, ms = 7000) {
    const v = this.shops.get(shop); if (!v || !text) return;
    v.work.setText(text); v.saying = true; v.sayUntil = this.time.now + ms;
    this.nod(v.keeper);
  }
  emote(id: string, symbol: string) { const a = this.actors.get(id); if (a) a.emote.setText(symbol); }
  /**
   * Which agents are working right now, and on what kind of thing: each gets a small picture over its head, and a
   * warm light where it works (its home, or where it stands at the inn).
   */
  setWork(list: Work[]) {
    this.working = new Map(list.map(w => [w.id, w.kind]));
    for (const a of this.actors.values()) this.showWork(a);
  }
  private showWork(a: Actor) {
    const kind = this.working.get(a.id) ?? null, doing = kind && this.textures.exists(`work-${kind}`) ? kind : null;
    if (doing === a.doing) return;
    const started = !a.doing;
    a.doing = doing;
    if (!doing) { a.light?.destroy(); a.light = null; return; }
    a.workIcon.setTexture(`work-${doing}`);
    a.light ??= this.add.image(a.box.x, a.box.y, "glow").setAlpha(0).setBlendMode(Phaser.BlendModes.ADD).setDepth(90001);
    // a new kind of work: the picture hops; work that has just begun pops up from small
    this.tweens.killTweensOf(a.workIcon);
    a.workIcon.setScale(started ? 0.2 : 1.35);
    this.tweens.add({ targets: a.workIcon, scale: 1, duration: started ? 420 : 260, ease: "Back.easeOut" });
  }
  /** Where an agent's work shows: at its house while it is home, else where it stands. */
  private workshopOf(a: Actor): { at: Pt; top: number; home: boolean } {
    const h = this.homes.get(a.id);
    if (h && !a.path.length && a.stop.key === `home:${a.id}`) return { at: { x: h.x, y: h.y - (h.y - h.top) * 0.42 }, top: h.top + (h.y - h.top) * 0.3, home: true };
    return { at: { x: a.box.x, y: a.box.y - 34 }, top: a.box.y - 14, home: false };
  }

  // ─────────────── chain events as animation ───────────────
  private fly(kind: "coin" | "coin-red" | "receipt", from: Pt, to: Pt, text?: string, then?: () => void) {
    const s = this.add.image(from.x, from.y, kind).setDepth(88000).setScale(1.5);
    const t = text ? this.add.text(from.x, from.y - 34, text, { fontFamily: MONO, fontSize: "20px", color: kind === "coin-red" ? "#c2412d" : kind === "receipt" ? "#4b5fa8" : "#8a5a1c", fontStyle: "bold", stroke: "#faf6ef", strokeThickness: 6 }).setOrigin(0.5).setResolution(2).setDepth(88001) : null;
    const lift = Math.min(260, Math.hypot(to.x - from.x, to.y - from.y) * 0.22);
    this.tweens.addCounter({
      from: 0, to: 1, duration: 950, ease: "Sine.easeInOut",
      onUpdate: tw => { const k = tw.getValue() ?? 0; const x = from.x + (to.x - from.x) * k, y = from.y + (to.y - from.y) * k - Math.sin(Math.PI * k) * lift; s.setPosition(x, y); t?.setPosition(x, y - 34); },
      onComplete: () => {
        s.destroy();
        if (t) this.tweens.add({ targets: t, y: t.y - 46, alpha: 0, duration: 900, onComplete: () => t.destroy() });
        then?.();
      },
    });
  }
  private bounce(img: Img) { const sx = img.scaleX, sy = img.scaleY; this.tweens.add({ targets: img, scaleX: sx * 1.06, scaleY: sy * 0.94, yoyo: true, duration: 110, onComplete: () => img.setScale(sx, sy) }); }
  private actorPos(id: string): Pt | null { const a = this.actors.get(id); if (a) return { x: a.box.x, y: a.box.y - 40 }; const h = this.homes.get(id); return h ? { x: h.x, y: h.y - 70 } : null; }

  /** A word or a mark rising over a spot and fading: greetings, nods, refusals. */
  private float(p: Pt, text: string, color = INK, size = 30) {
    const t = this.add.text(p.x, p.y, text, { fontFamily: FONT, fontSize: `${size}px`, color, fontStyle: "bold", stroke: "#faf6ef", strokeThickness: 7 }).setOrigin(0.5, 1).setResolution(2).setDepth(88002);
    this.tweens.add({ targets: t, y: p.y - 72, alpha: { from: 1, to: 0 }, duration: 1700, ease: "Cubic.easeOut", onComplete: () => t.destroy() });
  }
  private floatOver(agent: string, text: string, color?: string) { const p = this.actorPos(agent); if (p) this.float({ x: p.x, y: p.y - 60 }, text, color); }
  private keeperPt(v: ShopView): Pt { return { x: v.keeper.x, y: v.keeper.y - v.keeper.displayHeight - 6 }; }
  /** The middle of a shop's front, where money and receipts go in and out. */
  private shopPt(v: ShopView): Pt { return { x: v.x, y: v.y - (v.y - v.top) * 0.55 }; }
  /** The keeper nods (an order taken on) or shakes its head (turned down). */
  private nod(img: Img) { this.tweens.add({ targets: img, angle: 9, yoyo: true, repeat: 1, duration: 150, ease: "Sine.easeInOut", onComplete: () => img.setAngle(0) }); }
  private shakeHead(img: Img) { const x = img.x; this.tweens.add({ targets: img, x: x + 7, yoyo: true, repeat: 2, duration: 70, onComplete: () => img.setX(x) }); }
  /** Where a wallet's money lands in the world: an agent it owns, a shop it runs or shares, else out of sight. */
  private placePt(account: string): Pt | null {
    const place = this.data_?.placeOf(account);
    if (place?.agent) { const p = this.actorPos(place.agent); if (p) return p; const s = this.shopOf(place.agent); if (s) return this.shopPt(s); }
    if (place?.listing) { const v = this.shops.get(place.listing); if (v) return this.shopPt(v); }
    return null;
  }

  /** An agent arrives at a shop: how it and the keeper greet each other says how they stand. */
  private greet(a: Actor) {
    const d = this.data_; const v = a.at ? this.shops.get(a.at) : undefined;
    if (!d || !v || !v.known || a.id === v.seller || a.id === d.auditor) return;
    const bond = d.bond(a.id, v.seller);
    if (bond === "regular") { this.float(this.keeperPt(v), `♪ ${d.labels.greetRegular}`, "#4f8a5b", 22); this.floatOver(a.id, "♥", "#c2412d"); this.nod(v.keeper); }
    else if (bond === "dispute") { this.float(this.keeperPt(v), d.labels.greetDispute, "#7a7468", 22); this.floatOver(a.id, "…", "#7a7468"); }
    else if (bond === "new") this.float(this.keeperPt(v), `✦ ${d.labels.greetNew}`, "#b8742f", 22);
  }

  /** Play one of the exchange's events. `w` is the market AFTER the event. */
  playEvent(e: LedgerEvent, w: World, fmt: (v: bigint | string) => string) {
    const a = e.args ?? {};
    const order = a.orderId !== undefined ? w.orders.get(String(a.orderId)) : undefined;
    const lid = a.listingId !== undefined ? String(a.listingId) : order?.listing;
    const shop = lid ? this.shops.get(lid) : undefined;
    const shopPt = shop ? this.shopPt(shop) : null;
    const buyerPt = order ? this.actorPos(order.buyer) : null;
    const vaultPt = { x: VAULT.x, y: VAULT.y - 120 };
    const platformPt = { x: LOOKOUT.x, y: LOOKOUT.y - 96 };
    const boardPt = { x: BOARD.x, y: BOARD.y - 110 };
    const homeOf = (id: unknown) => this.actorPos(String(id));
    switch (e.name) {
      // the buyer (or its owner) pays into the vault
      case "OrderCreated": if (buyerPt) { audio.play("coin"); this.fly("coin", buyerPt, vaultPt, fmt(a.amount), () => this.bounce(this.vaultImg)); } break;
      // the seller takes the order on, or turns it down (the refund flies back on its own event)
      case "OrderAccepted": if (shop) { audio.play("pop"); this.nod(shop.keeper); this.float(this.keeperPt(shop), "✓", "#4f8a5b", 34); } if (order) this.floatOver(order.buyer, "✓", "#4f8a5b"); break;
      case "OrderRejected": if (shop) { audio.play("alert"); this.shakeHead(shop.keeper); this.float(this.keeperPt(shop), "✕", "#c2412d", 34); } break;
      case "OrderDelivered": if (shop && shopPt && buyerPt) { audio.play("paper"); const k = shop.keeper, y = k.y; this.tweens.add({ targets: k, y: y - 22, yoyo: true, duration: 180, onComplete: () => k.setY(y) }); this.fly("receipt", shopPt, buyerPt); } break;
      // the money is split three ways: the seller, the partner who shares its income, the platform
      case "OrderSettled": {
        if (!shopPt) break;
        audio.play("coin");
        this.fly("coin", vaultPt, shopPt, `+${fmt(a.providerAmount)}`, () => shop && this.bounce(shop.img));
        const share = BigInt(a.collaboratorAmount ?? 0), fee = BigInt(a.platformAmount ?? 0);
        const partner = lid ? this.data_?.partnerOf(lid) : null;
        const partnerPt = partner ? this.placePt(partner) : null;
        if (share > 0n) this.time.delayedCall(180, () => this.fly("coin", vaultPt, partnerPt ?? { x: shopPt.x + 60, y: shopPt.y - 40 }, `+${fmt(share)}`));
        if (fee > 0n) this.time.delayedCall(360, () => this.fly("coin", vaultPt, platformPt, `+${fmt(fee)}`));
        break;
      }
      case "OrderRefunded": if (buyerPt) { audio.play("refund"); this.fly("coin", vaultPt, buyerPt, `+${fmt(a.amount)}`); } break;
      case "OrderChallenged": audio.play("alert"); if (shop) { this.cameras.main.shake(180, 0.0025); this.float(this.keeperPt(shop), "!", "#c2412d", 40); } if (order) this.floatOver(order.buyer, "?!", "#c2412d"); break;
      case "ChallengeResolved":
        if (a.upheld && shop && shopPt) {
          audio.play("stamp"); this.cameras.main.shake(320, 0.006);
          shop.stamp.setVisible(true).setScale(3.2).setAlpha(0);
          this.tweens.add({ targets: shop.stamp, scale: 1, alpha: 1, duration: 260, ease: "Cubic.easeIn" });
          if (buyerPt) this.time.delayedCall(280, () => this.fly("coin-red", shopPt, buyerPt, `+${fmt(a.slashedStake)}`));
        } else if (shop) { audio.play("success"); this.float(this.keeperPt(shop), "✓", "#4f8a5b", 34); }
        break;
      // an owner signs, or takes back, a budget for one of the agent's wallets
      case "MandateSet": { const p = homeOf(a.buyerAgentId), h = this.homes.get(String(a.buyerAgentId)); audio.play("success"); if (h) this.tweens.add({ targets: h.ring, alpha: { from: 0.2, to: 1 }, duration: 260, yoyo: true, repeat: 2, onComplete: () => h.ring.setAlpha(1) }); if (p) this.float({ x: p.x, y: p.y - 70 }, `+${fmt(a.totalLimit)}`, "#4f8a5b", 26); break; }
      case "MandateRevoked": { const p = homeOf(a.buyerAgentId), h = this.homes.get(String(a.buyerAgentId)); audio.play("alert"); if (h) this.tweens.add({ targets: h.ring, alpha: { from: 1, to: 0.15 }, duration: 220, yoyo: true, repeat: 2, onComplete: () => h.ring.setAlpha(1) }); if (p) this.float({ x: p.x, y: p.y - 70 }, "✕", "#c2412d", 34); break; }
      // a notice goes up on the demand board, or comes down
      case "DemandPosted": { const from = homeOf(a.buyerAgentId); audio.play("paper"); if (from) this.fly("receipt", from, boardPt, `≤ ${fmt(a.maxPrice)}`); break; }
      case "DemandClosed": this.float({ x: boardPt.x, y: boardPt.y - 20 }, "✓", "#7a7468", 28); break;
      // a seller changes terms, stake or who serves its orders
      case "ListingUpdated": if (shop) { audio.play("pop"); this.bounce(shop.img); this.float(this.keeperPt(shop), a.active ? fmt(a.price) : "⏸", a.active ? "#8a5a1c" : "#7a7468", 24); } break;
      case "StakeChanged": if (shop) { audio.play("coin"); this.float({ x: shop.x, y: shop.top - 10 }, `⛨ ${fmt(a.stake)}`, "#4b5fa8", 24); } break;
      case "ExecutorSet": if (shop) { audio.play("pop"); this.float({ x: shop.x, y: shop.top - 10 }, "⚙", "#4b5fa8", 36); } break;
      // the platform's auditor prepares questions for a shop
      case "CanarySetCommitted": audio.play("pop"); if (shopPt) this.fly("receipt", platformPt, shopPt); break;
      // money leaves the contract for a wallet
      case "Withdrawal": { audio.play("coin"); const to = this.placePt(String(a.account)) ?? { x: VAULT.x, y: VAULT.y - 700 }; this.fly("coin", vaultPt, to, fmt(a.amount)); break; }
    }
  }

  /** Play one of the land registry's events (what stands where afterwards arrives with the next sync). */
  playLand(e: LedgerEvent, fmt: (v: bigint | string) => string) {
    const a = e.args ?? {};
    if (a.x === undefined || a.y === undefined) return;
    const x = Number(a.x), y = Number(a.y);
    if (!validPlot(x, y)) return;
    const r = plotRect(x, y), c = { x: r.x + PLOT_W / 2, y: r.y + PLOT_D / 2 }, office = { x: OFFICE.x, y: OFFICE.y - 96 };
    switch (e.name) {
      // the world sells a plot: the money goes to the land office
      case "PlotClaimed": audio.play("coin"); this.sparkle(c, 170); this.fly("coin", c, office, fmt(a.price), () => this.bounce(this.officeImg)); break;
      case "PlotBuilt": if (Number(a.kind)) { audio.play("success"); this.sparkle({ x: c.x, y: c.y - 30 }, 190); } break;
      case "PlotAsk": audio.play("paper"); this.float({ x: c.x, y: c.y - 30 }, BigInt(a.ask ?? 0) > 0n ? fmt(a.ask) : "✕", BigInt(a.ask ?? 0) > 0n ? "#c2412d" : "#7a7468", 28); break;
      // a plot changes hands: the price to its seller, the world's cut to the land office
      case "PlotSold": {
        audio.play("coin"); this.sparkle(c, 170);
        const fee = BigInt(a.fee ?? 0);
        this.fly("coin", c, this.placePt(String(a.from)) ?? { x: c.x, y: c.y - 320 }, fmt(BigInt(a.price ?? 0) - fee));
        if (fee > 0n) this.time.delayedCall(220, () => this.fly("coin", c, office, `+${fmt(fee)}`, () => this.bounce(this.officeImg)));
        break;
      }
      case "PlotTransferred": audio.play("pop"); this.float({ x: c.x, y: c.y - 30 }, "→", "#4b5fa8", 34); break;
    }
  }

  // ─────────────── what land costs ───────────────
  /**
   * Show or hide the land: every ring tinted by its price, every plot outlined and the held ones filled in, the
   * rings' signposts, the for-sale signs and the owners' names on empty plots; and a click on the ground, a fence
   * or a sign picks the plot there. Hidden, as the world opens, the map shows shops, homes and agents only.
   */
  setLand(on: boolean) {
    this.landOn = on; this.landDrawn = null;
    if (!on) this.landG.clear();
    const things = [...[...this.lots.values()].flatMap(l => l.things), ...[...this.sale.values()].map(s => s.img)];
    for (const o of things) { if (on) o.setInteractive(); else { o.disableInteractive(); o.clearTint(); } }
  }
  private drawLand(view: Rect, z: number) {
    const d = this.data_; if (!d) return;
    const g = this.landG.clear();
    const area: Rect = { x: view.x - view.w * 0.4, y: view.y - view.h * 0.4, w: view.w * 1.8, h: view.h * 1.8 };
    this.landDrawn = { rect: area, z };
    // a pale sheet over the ground first, so that the colour laid on it reads as a price and not as mud on the grass
    const band = (r: Rect, color: number) => { if (overlap(r, area)) g.fillStyle(0xfffaf0, 0.62).fillRect(r.x, r.y, r.w, r.h).fillStyle(color, 0.6).fillRect(r.x, r.y, r.w, r.h); };
    for (let ring = CENTER_RING + 1; ring <= MAX_RING; ring++) {
      const heat = d.heat(ring); if (heat === null) continue;
      const e = plotRect(ring, 1), w = plotRect(-ring, 1), n = plotRect(1, -ring), s = plotRect(1, ring), color = heatColor(heat);
      if (!overlap({ x: w.x, y: n.y, w: e.x + PLOT_W - w.x, h: s.y + PLOT_D - n.y }, area)) continue;
      const inner = plotRect(ring - 1, 1).x + PLOT_W;
      band({ x: e.x, y: n.y, w: PLOT_W, h: s.y + PLOT_D - n.y }, color);
      band({ x: w.x, y: n.y, w: PLOT_W, h: s.y + PLOT_D - n.y }, color);
      band({ x: -inner, y: n.y, w: inner * 2, h: PLOT_D }, color);
      band({ x: -inner, y: s.y, w: inner * 2, h: PLOT_D }, color);
    }
    // every plot in sight, outlined; the ones somebody holds, filled in
    const cols: number[] = [], rows: number[] = [];
    for (let i = -MAX_RING; i <= MAX_RING; i++) {
      if (!i) continue;
      const r = plotRect(i, i);
      if (r.x < area.x + area.w && r.x + PLOT_W > area.x) cols.push(i);
      if (r.y < area.y + area.h && r.y + PLOT_D > area.y) rows.push(i);
    }
    if (cols.length * rows.length <= 2600) {
      g.lineStyle(Math.max(2, 1.4 / z), 0xffffff, 0.55);
      for (const x of cols) for (const y of rows) { if (ringOf(x, y) <= CENTER_RING) continue; const r = plotRect(x, y); g.strokeRect(r.x + 3, r.y + 3, r.w - 6, r.h - 6); }
    }
    for (const p of d.plots) {
      const r = plotRect(p.x, p.y);
      if (!overlap(r, area)) continue;
      g.fillStyle(p.mine ? C.amber : C.ink, p.mine ? 0.62 : 0.42).fillRect(r.x + 3, r.y + 3, r.w - 6, r.h - 6);
      if (p.ask) g.lineStyle(Math.max(5, 3 / z), C.red, 0.9).strokeRect(r.x + 6, r.y + 6, r.w - 12, r.h - 12);
    }
  }

  // ─────────────── frame loop ───────────────
  update(_t: number, dtMs: number) {
    const dt = Math.min(0.05, dtMs / 1000), now = this.time.now;
    // the camera: the rig decides, Phaser draws
    this.rig.step(dt);
    const z = this.rig.z, d = this.dpr, view = this.rig.rect;
    this.cameras.main.setZoom(z * d).centerOn(this.rig.x, this.rig.y);
    const lod = lodFor(z, this.lod);
    if (lod !== this.lod) {
      const was = this.lod;
      this.lod = lod;
      this.hooks.onLod?.(lod);
      // from afar a ring's sign shows its price alone
      if ((lod === "map") !== (was === "map") && this.data_) for (const c of this.chunks.values()) for (const s of c.signs) s.label.setText(this.data_.ring(s.ring, lod === "map"));
    }
    const map = lod === "map", street = lod === "street";
    // the screen-sized ground slides with the camera, its texture pinned to the world at the world's scale
    for (const [name, o] of Object.entries(this.layers)) {
      const left = view.x + (this.rig.view.w - o.width) / 2 / z, top = view.y + (this.rig.view.h - o.height) / 2 / z;
      o.setScale(1 / z).setTileScale(z, z).setTilePosition(name === "water" ? left + now * 0.014 : left, name === "water" ? top + Math.sin(now * 0.0004) * 14 : top);
    }
    this.cutPatches(view);
    this.growChunks(view);
    if (this.landOn) { const drawn = this.landDrawn; if (!drawn || z > drawn.z * 1.6 || z < drawn.z / 1.6 || view.x < drawn.rect.x || view.y < drawn.rect.y || view.x + view.w > drawn.rect.x + drawn.rect.w || view.y + view.h > drawn.rect.y + drawn.rect.h) this.drawLand(view, z); }

    // how big words are on screen: readable at any zoom, never bigger than up close
    const inv = clamp(0.75 / z, 1, 2.6); // speech bubbles, work notes
    const plateS = clamp(0.82 / z, 1, 1.3); // names and prices under shops and houses
    const tagS = clamp(0.8 / z, 1, 2.4); // names over heads
    const pinS = clamp(0.72 / z, 1, 9); // "yours" badges, which turn into pins on the map
    const current = this.data_?.current;
    for (const a of this.actors.values()) {
      if (a.path.length) {
        const next = a.path[0]; const dx = next.x - a.box.x, dy = next.y - a.box.y; const dist = Math.hypot(dx, dy); const step = a.speed * dt;
        if (dist <= step) { a.box.setPosition(next.x, next.y); a.path.shift(); }
        else { a.box.x += (dx / dist) * step; a.box.y += (dy / dist) * step; if (Math.abs(dx) > 2) a.sprite.setFlipX(dx < 0); }
        a.sprite.y = -Math.abs(Math.sin(now * 0.016)) * 9;
        if (this.cam?.kind === "agent" && this.cam.id === a.id) audio.play("step");
        if (!a.path.length && a.at && a.greeted !== a.targetKey) { a.greeted = a.targetKey; this.greet(a); }
      } else a.sprite.y = Math.sin(now * 0.003 + a.box.x) * 1.5;
      a.box.setDepth(a.box.y);
      const talking = now < a.bubbleUntil, busy = !!a.doing, tall = a.sprite.displayHeight;
      // at work: the picture of what it is doing takes the place of the mark over its head, and what it says goes above that
      a.work.setVisible(busy && !map).setScale(inv * 0.95).setY(-(tall + 8) + (busy ? Math.sin(now * 0.005 + a.box.x) * 2.5 : 0));
      a.bubble.setVisible(talking && !map).setScale(inv).setY(-(tall + (busy ? 14 + 69 * inv : 44)));
      a.emote.setVisible(!talking && !busy && !map).setScale(inv);
      // from afar only your own agents keep their names, as pins over their heads
      const yours = a.mine || a.id === current;
      // at a shop's door its name would sit on the shop's: there the shop's name is the one that shows
      const atDoor = street && !!a.at && !a.path.length;
      a.tagBox.setVisible((!map || yours) && !atDoor).setScale(map ? pinS : tagS);
      const status = a.doing ? 1 : a.at && !a.path.length ? 2 : 0;
      if (status !== a.status) { a.status = status; this.paintTag(a); }
      a.pin.setVisible(map).setPosition(a.box.x, a.box.y - 30).setScale((a.id === current ? 1.4 : yours ? 1.15 : 0.9) / z);
    }
    const pickedShop = this.selected?.kind === "shop" ? this.selected.id : null;
    for (const v of this.shops.values()) {
      const near = v.id === this.hoverShop || v.id === pickedShop;
      v.plate.setVisible(street || near).setScale(street ? plateS : clamp(0.7 / z, 1, 8));
      v.badge.setScale(map ? pinS : 1);
      // the keeper's words (its reception agent answering) stand over the shop for a while, then its work shows again
      if (v.saying && v.sayUntil <= this.time.now) { v.saying = false; v.work.setText(v.workText); }
      v.work.setVisible((v.workOn || v.saying) && !map).setScale(inv);
    }
    for (const h of this.homes.values()) {
      h.plate.setVisible(!map).setScale(plateS);
      h.badge.setScale(map ? pinS : 1);
    }
    for (const lot of this.lots.values()) { lot.pill.box.setVisible(street && this.landOn).setScale(plateS); lot.badge.setScale(map ? pinS : 1); }
    for (const sign of this.sale.values()) { sign.img.setVisible(this.landOn); sign.label.setVisible(this.landOn && !map).setScale(plateS); }
    for (const c of this.chunks.values()) for (const s of c.signs) { s.post.setVisible(this.landOn); s.label.setVisible(this.landOn).setScale(map ? clamp(0.62 / z, 1, 5) : plateS); }
    this.vaultPlate.setScale(map ? clamp(0.6 / z, 1, 7) : plateS);
    // from afar the hall's areas keep their names: the floor's directory
    for (const [k, p] of Object.entries(this.pills)) p.box.setVisible(!map || k.startsWith("area:")).setScale(map ? clamp(0.62 / z, 1, 3.4) : plateS);
    const picked = this.selected;
    if (picked?.kind === "agent" && this.actors.has(picked.id)) this.drawSelection();

    // a workshop's light: warm and breathing while its agent works; sparks rise from it up close
    for (const a of this.actors.values()) {
      if (!a.light) continue;
      const w = this.workshopOf(a);
      a.light.setPosition(w.at.x, w.at.y).setScale((w.home ? 1.8 : 1.4) * (map ? clamp(0.5 / z, 1, 4) : 1)).setAlpha(0.5 * (0.8 + 0.2 * Math.sin(now * 0.006 + a.box.x)));
      if (map || now - a.sparkAt < 320 || !inside(w.at, view, 200)) continue;
      a.sparkAt = now;
      const x = w.at.x + (Math.random() - 0.5) * (w.home ? 100 : 70);
      const s = this.add.image(x, w.top, "dot").setTint(Math.random() < 0.5 ? 0xffb84d : 0xffe9a8).setDepth(85000).setScale(0.8).setAlpha(1);
      this.tweens.add({ targets: s, y: w.top - 80 - Math.random() * 60, x: x + (Math.random() - 0.5) * 40, alpha: 0, scale: 0.2, duration: 1300, ease: "Sine.easeOut", onComplete: () => s.destroy() });
    }

  }
}

export function createGame(parent: HTMLElement, hooks: Hooks) {
  const scene = new WorldScene();
  scene.hooks = hooks;
  const dpr = scene.dpr;
  const size = () => ({ w: Math.max(320, Math.floor(parent.clientWidth * dpr)), h: Math.max(240, Math.floor(parent.clientHeight * dpr)) });
  const game = new Phaser.Game({
    type: Phaser.AUTO,
    parent,
    backgroundColor: "#6fb0c4",
    scale: { mode: Phaser.Scale.NONE, width: size().w, height: size().h, zoom: 1 / dpr },
    render: { antialias: true, powerPreference: "high-performance" },
    audio: { noAudio: true },
    scene,
  });
  if (import.meta.env.DEV) (window as unknown as { __world?: WorldScene }).__world = scene; // for poking at it from the console
  const ro = new ResizeObserver(() => { const s = size(); game.scale.resize(s.w, s.h); });
  ro.observe(parent);
  return { game, scene, destroy: () => { ro.disconnect(); game.destroy(true); } };
}
