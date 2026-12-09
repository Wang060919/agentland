// The town's camera (camera.ts): what a wheel turn, a drag, a flick or a follow does to the view. These cases pin down
// the promises a map makes: the point under the cursor stays put while zooming, scrolling back undoes a zoom, the view
// never leaves the town, the widest zoom shows all of it, and the level of detail does not flicker.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";

const strips = Boolean(process.features?.typescript);
const C = strips ? await import("./camera.ts") : {};
const test = (name, fn) => nodeTest(name, { skip: !strips && "needs Node 23.6+ to read TypeScript" }, fn);

const near = (a, b, eps = 1e-6, what = "") => assert.ok(Math.abs(a - b) <= eps, `${what} ${a} ≠ ${b}`);
const run = (rig, seconds, fps = 60) => { for (let i = 0; i < seconds * fps; i++) rig.step(1 / fps); };
function rig({ bounds = { x: -20000, y: -20000, w: 40000, h: 40000 }, view = { w: 1200, h: 800 }, z = 0.6, at = { x: 0, y: 0 } } = {}) {
  const r = new C.CameraRig();
  r.setView(view.w, view.h);
  r.setBounds(bounds);
  r.z = r.tz = z;
  r.jumpTo(at);
  return r;
}

test("zooming keeps the point under the cursor where it is, on every frame of the ease", () => {
  const r = rig({ at: { x: 300, y: -200 } });
  const under = r.toWorld(900, 150);
  r.zoomBy(2.5, 900, 150);
  for (let i = 0; i < 40; i++) {
    r.step(1 / 60);
    const p = r.toWorld(900, 150);
    near(p.x, under.x, 1e-6, "x"); near(p.y, under.y, 1e-6, "y");
  }
  near(r.z, 1.5, 1e-9, "zoom");
  // a pinch applies at once, about the fingers
  const mid = r.toWorld(400, 600);
  r.zoomBy(0.5, 400, 600, true);
  near(r.z, 0.75, 1e-9, "pinch zoom");
  near(r.toWorld(400, 600).x, mid.x, 1e-6, "pinch x");
});

test("scrolling back undoes a zoom, and a pinch is finer-grained than a wheel", () => {
  near(C.wheelFactor(120) * C.wheelFactor(-120), 1, 1e-12);
  near(C.wheelFactor(3, 1) * C.wheelFactor(-3, 1), 1, 1e-12);
  assert.ok(C.wheelFactor(100) < 1 && C.wheelFactor(-100) > 1, "wheel down zooms out");
  assert.ok(C.wheelFactor(10, 0, true) < C.wheelFactor(10), "a pinch step zooms more than a wheel pixel");
  assert.ok(C.wheelFactor(1e6) > 0.3, "one wild event cannot fling the zoom");
});

test("the view never leaves the town, and a town smaller than the view sits in the middle", () => {
  const bounds = { x: -2000, y: -1000, w: 4000, h: 2000 };
  const r = rig({ bounds, view: { w: 1000, h: 800 }, z: 1 });
  r.panBy(-1e6, 1e6);
  const v = r.rect;
  assert.ok(v.x + v.w <= bounds.x + bounds.w + 1e-6 && v.y >= bounds.y - 1e-6, "dragged off the town");
  const c = C.clampCenter({ x: 5000, y: 5000 }, 0.1, bounds, { w: 1000, h: 800 });
  assert.deepEqual(c, { x: 0, y: 0 }, "a small town is centred");
  const wide = C.clampCenter({ x: 5000, y: 5000 }, 0.4, bounds, { w: 1000, h: 800 });
  near(wide.y, 0, 1e-9, "centred vertically");
  near(wide.x, 2000 - 1250, 1e-9, "clamped horizontally");
});

test("the widest zoom shows the whole town; nothing zooms past either end", () => {
  const bounds = { x: -2300, y: -1400, w: 4600, h: 2800 };
  const r = rig({ bounds, view: { w: 1440, h: 900 } });
  r.zoomBy(1e-6, 700, 400);
  run(r, 2);
  near(r.z, r.minZoom, 1e-9, "min");
  const v = r.rect;
  assert.ok(v.w >= bounds.w && v.h >= bounds.h, "the whole town is in view");
  r.zoomBy(1e6, 700, 400);
  run(r, 2);
  near(r.z, C.ZOOM.max, 1e-9, "max");
  // the town grows: the widest zoom widens with it
  const before = r.minZoom;
  r.setBounds({ ...bounds, y: bounds.y - 4000, h: bounds.h + 4000 });
  assert.ok(r.minZoom < before);
  // a huge screen still gets to see the town up close at the widest
  r.setView(20000, 20000);
  assert.ok(r.minZoom <= C.ZOOM.widest);
});

test("following keeps the agent in the middle and zooms about it; gliding arrives and stops", () => {
  const r = rig();
  const agent = { x: 800, y: 400 };
  r.target = () => agent;
  run(r, 2);
  near(r.x, 800, 0.01); near(r.y, 400, 0.01);
  r.zoomBy(2, 10, 10);
  run(r, 1);
  near(r.x, 800, 0.01, "still on the agent after zooming");
  agent.x = 1000;
  run(r, 2);
  near(r.x, 1000, 0.01, "keeps up when it walks");
  r.target = null;
  r.glideTo({ x: -500, y: 900 }, 0.9);
  run(r, 3);
  near(r.x, -500, 0.01); near(r.y, 900, 0.01); near(r.z, 0.9, 1e-9);
  assert.equal(r.moving, false);
});

test("a flick keeps sliding the same way and comes to rest", () => {
  const r = rig({ z: 1 });
  r.fling(1200, 0); // dragged right: the view moves left
  r.step(1 / 60);
  assert.ok(r.x < 0);
  run(r, 4);
  assert.equal(r.moving, false);
  const x = r.x;
  run(r, 1);
  assert.equal(r.x, x);
  // a slow release does not slide at all
  r.fling(40, 0);
  assert.equal(r.moving, false);
});

test("the level of detail switches with some slack, so it does not flicker on a threshold", () => {
  const { map, street, slack } = C.LOD_AT;
  assert.equal(C.lodFor(map - slack * 2, "town"), "map");
  assert.equal(C.lodFor(map, "town"), "town");
  assert.equal(C.lodFor(map, "map"), "map");
  assert.equal(C.lodFor(map + slack * 2, "map"), "town");
  assert.equal(C.lodFor(street, "town"), "town");
  assert.equal(C.lodFor(street, "street"), "street");
  assert.equal(C.lodFor(street + slack * 2, "town"), "street");
  assert.equal(C.lodFor(1.2, "map"), "street");
  assert.equal(C.lodFor(0.05, "street"), "map");
});
