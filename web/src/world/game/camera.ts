// The world's camera, worked out without Phaser so it can be tested (camera.test.mjs). Every frame it answers two
// questions: which world point is in the middle of the screen, and how many screen pixels one world unit takes.
//
// Zoom is multiplicative and smooth: a wheel notch always zooms by the same ratio, eased over a few frames, and the
// point under the cursor stays under it. The view never leaves `bounds` (the whole world, to its sea); at the widest
// it shows all of `home` (the part people live in) with some room around it, and a world smaller than the screen
// sits in its middle. While it follows somebody it zooms about them. A drag moves the world with the pointer, and
// a flick keeps it sliding for a moment.
import type { Pt, Rect } from "./plan";

export type Size = { w: number; h: number };
/** What the town shows at a zoom: a map of quarters and pins, buildings and agents, or every name and price. */
export type Lod = "map" | "town" | "street";

export const ZOOM = {
  max: 1.6,
  start: 0.62,
  /** at the widest zoom the whole town takes this share of the screen */
  fit: 0.86,
  /** the widest zoom is never closer than this, however large the screen */
  widest: 0.5,
};
/** Below `map` the town reads as a map; from `street` on every shop shows its name and price. `slack` keeps a zoom
 * resting on a threshold from flickering between two levels. */
export const LOD_AT = { map: 0.3, street: 0.5, slack: 0.025 };

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** Frame-rate independent easing: covers the same share of the way in the same time at any frame rate. */
const ease = (from: number, to: number, rate: number, dt: number) => to + (from - to) * Math.exp(-rate * dt);

export function lodFor(z: number, prev: Lod): Lod {
  const { map, street, slack } = LOD_AT;
  const mapBelow = prev === "map" ? map + slack : map - slack;
  const streetFrom = prev === "street" ? street - slack : street + slack;
  return z < mapBelow ? "map" : z >= streetFrom ? "street" : "town";
}

/** The zoom at which the whole of `b` just fits the view. */
export function fitZoom(b: Rect, view: Size) {
  return Math.min(view.w / b.w, view.h / b.h);
}

/** Moves the middle of the view as little as possible to keep the view on the town; along an axis where the town is
 * smaller than the view, the town is centred. */
export function clampCenter(c: Pt, z: number, b: Rect, view: Size): Pt {
  const hw = view.w / 2 / z, hh = view.h / 2 / z;
  return {
    x: b.w <= hw * 2 ? b.x + b.w / 2 : clamp(c.x, b.x + hw, b.x + b.w - hw),
    y: b.h <= hh * 2 ? b.y + b.h / 2 : clamp(c.y, b.y + hh, b.y + b.h - hh),
  };
}

/**
 * How much one wheel event zooms: 2^(−pixels × rate), so scrolling back undoes it exactly. A mouse notch (about 100
 * pixels) zooms by about 1.17×. A pinch on a trackpad arrives as ctrl + wheel in many small steps, so it gets a
 * higher rate. Lines and pages (Firefox) are turned into pixels first.
 */
export function wheelFactor(deltaY: number, deltaMode = 0, pinch = false) {
  const px = deltaMode === 1 ? deltaY * 33 : deltaMode === 2 ? deltaY * 800 : deltaY;
  return Math.pow(2, -clamp(px, -600, 600) * (pinch ? 1 / 90 : 1 / 450));
}

export class CameraRig {
  /** the world point in the middle of the view, and screen pixels per world unit, as shown now */
  x = 0;
  y = 0;
  z: number = ZOOM.start;
  /** the zoom it is easing toward */
  tz: number = ZOOM.start;
  bounds: Rect = { x: -1000, y: -1000, w: 2000, h: 2000 };
  /** the part of the world the widest zoom shows whole, and `fit` flies out to; the bounds when not set */
  home: Rect | null = null;
  /** the view's size in screen pixels */
  view: Size = { w: 800, h: 600 };
  /** a point to keep in the middle — the agent being followed — or null; it wins over everything else */
  target: (() => Pt | null) | null = null;
  private glide: Pt | null = null;
  /** while a zoom eases: the world point to keep under a screen point (offset from the middle of the view) */
  private anchor: { world: Pt; screen: Pt } | null = null;
  /** after a flick: world units per second */
  private vx = 0;
  private vy = 0;

  get minZoom() { return Math.min(ZOOM.widest, fitZoom(this.home ?? this.bounds, this.view) * ZOOM.fit); }
  get maxZoom() { return ZOOM.max; }
  /** True while it is still moving on its own (easing, gliding, sliding). */
  get moving() { return this.z !== this.tz || !!this.glide || !!this.anchor || this.vx !== 0 || this.vy !== 0; }

  setView(w: number, h: number) { this.view = { w: Math.max(1, w), h: Math.max(1, h) }; this.settle(); }
  setBounds(b: Rect) { this.bounds = b; this.settle(); }
  setHome(b: Rect | null) { this.home = b; this.settle(); }

  /** The world point under a screen point (screen pixels from the view's top-left). */
  toWorld(sx: number, sy: number): Pt {
    return { x: this.x + (sx - this.view.w / 2) / this.z, y: this.y + (sy - this.view.h / 2) / this.z };
  }
  /** What the view shows, in world units. */
  get rect(): Rect {
    const w = this.view.w / this.z, h = this.view.h / this.z;
    return { x: this.x - w / 2, y: this.y - h / 2, w, h };
  }

  /** Zoom by a factor about a screen point (the cursor), or about the middle when following or given none.
   * Eased, unless `now` (a pinch, which must track the fingers). */
  zoomBy(f: number, sx?: number, sy?: number, now = false) {
    this.tz = clamp(this.tz * f, this.minZoom, this.maxZoom);
    this.vx = this.vy = 0;
    this.anchor = sx === undefined || sy === undefined || this.target ? null : { world: this.toWorld(sx, sy), screen: { x: sx - this.view.w / 2, y: sy - this.view.h / 2 } };
    if (this.anchor) this.glide = null;
    if (now) { this.z = this.tz; this.place(); this.settle(); }
  }
  /** Ease to a zoom, about the middle. */
  zoomTo(z: number) { this.tz = clamp(z, this.minZoom, this.maxZoom); this.anchor = null; }
  /** Move the town with the pointer by (dx, dy) screen pixels: a drag. */
  panBy(dx: number, dy: number) {
    this.x -= dx / this.z;
    this.y -= dy / this.z;
    this.glide = this.anchor = null;
    this.vx = this.vy = 0;
    this.settle();
  }
  /** Let go after a drag moving at (vx, vy) screen pixels per second: the town keeps sliding and slows down. */
  fling(vx: number, vy: number) {
    const speed = Math.hypot(vx, vy);
    if (speed < 150) return;
    const k = Math.min(1, 2600 / speed);
    this.vx = (-vx * k) / this.z;
    this.vy = (-vy * k) / this.z;
  }
  /** Fly to a world point, and to a zoom if one is given. */
  glideTo(p: Pt, z?: number) {
    this.glide = { x: p.x, y: p.y };
    if (z !== undefined) this.tz = clamp(z, this.minZoom, this.maxZoom);
    this.anchor = null;
    this.vx = this.vy = 0;
  }
  /** Put a world point in the middle at once (a press on the minimap). */
  jumpTo(p: Pt) {
    this.x = p.x;
    this.y = p.y;
    this.glide = this.anchor = null;
    this.vx = this.vy = 0;
    this.settle();
  }
  /** Fly out to see the whole of where people live. (Stop following first: a target wins over a glide.) */
  fit() { const b = this.home ?? this.bounds; this.glideTo({ x: b.x + b.w / 2, y: b.y + b.h / 2 }, this.minZoom); }
  /** Stop on the spot (a drag or a pinch begins). */
  hold() {
    this.glide = this.anchor = null;
    this.vx = this.vy = 0;
    this.tz = this.z;
  }

  /** Advance by dt seconds. */
  step(dt: number) {
    const lz = Math.log(this.z), ltz = Math.log(this.tz);
    // a glide eases zoom and position at the same pace, so the trip reads as one move
    this.z = Math.abs(lz - ltz) < 1e-3 ? this.tz : Math.exp(ease(lz, ltz, this.glide ? 6 : 16, dt));
    const t = this.target?.() ?? null;
    if (t) {
      this.x = ease(this.x, t.x, 7, dt);
      this.y = ease(this.y, t.y, 7, dt);
      this.glide = this.anchor = null;
    } else if (this.glide) {
      this.x = ease(this.x, this.glide.x, 6, dt);
      this.y = ease(this.y, this.glide.y, 6, dt);
    } else if (this.anchor) {
      this.place();
      if (this.z === this.tz) this.anchor = null;
    } else if (this.vx || this.vy) {
      this.x += this.vx * dt;
      this.y += this.vy * dt;
      const k = Math.exp(-4.5 * dt);
      this.vx *= k;
      this.vy *= k;
      if (Math.hypot(this.vx, this.vy) * this.z < 6) this.vx = this.vy = 0;
    }
    this.settle();
    // arrived (where the town's edge lets it get to): settle exactly on the point
    if (this.glide && this.z === this.tz) {
      const goal = clampCenter(this.glide, this.z, this.bounds, this.view);
      if (Math.hypot(this.x - goal.x, this.y - goal.y) * this.z < 0.5) { this.x = goal.x; this.y = goal.y; this.glide = null; }
    }
  }

  private place() {
    if (!this.anchor) return;
    this.x = this.anchor.world.x - this.anchor.screen.x / this.z;
    this.y = this.anchor.world.y - this.anchor.screen.y / this.z;
  }
  private settle() {
    const lo = this.minZoom, hi = this.maxZoom;
    this.z = clamp(this.z, lo, hi);
    this.tz = clamp(this.tz, lo, hi);
    const c = clampCenter({ x: this.x, y: this.y }, this.z, this.bounds, this.view);
    this.x = c.x;
    this.y = c.y;
  }
}
