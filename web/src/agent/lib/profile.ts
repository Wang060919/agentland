// The owner-defined personal agent: name + a look made from a photo (agent/avatar.mjs).
// Pipeline (ported from the AgentLand pet pipeline): photo → image model turns it into a mascot
// on a flat #00FF00 screen → chroma key here in the browser → saved by the agent service.
import { useSyncExternalStore } from "react";
import { agentFetch } from "./agentAuth";
import { CLIP_PAGE } from "../../shell/lib/config";
import { HOSTED_AGENT } from "../../shell/lib/account";
import { artUrl, botArt } from "../../shell/lib/faces";
import { tr } from "../../shell/lib/i18n";
import { agentBase, hostedNow, onTalkingTo, talkingTo } from "./hosted";

export type Profile = { name: string; avatar: boolean; updatedAt: string | null; model?: string };

const DEFAULT: Profile = { name: "Dotti", avatar: false, updatedAt: null };
let state: Profile = DEFAULT;
/** whose profile `state` is: the agent the page talks to (agent/lib/hosted.ts) */
let whose = talkingTo();
const subs = new Set<() => void>();
const set = (p: Profile) => { state = p; subs.forEach(f => f()); };

export async function refreshProfile() {
  if (CLIP_PAGE) return state; // the recording keeps the look it was recorded with
  const agent = talkingTo();
  try {
    const res = await fetch(`${agentBase(agent)}/profile`);
    if (res.ok && agent === talkingTo()) { const p = await res.json(); if (agent === talkingTo()) { whose = agent; set(p); } }
  } catch { /* agent service offline: keep the default look */ }
  return state;
}
// another agent now: its name and look, never the last one's meanwhile
onTalkingTo(() => {
  whose = talkingTo();
  set({ ...DEFAULT, name: hostedNow().agents.find(a => a.id === whose)?.name ?? (whose === HOSTED_AGENT ? DEFAULT.name : `Agent #${whose}`) });
  refreshProfile();
});
let started = false;
export function useProfile() {
  if (!started) { started = true; refreshProfile(); }
  return useSyncExternalStore(f => { subs.add(f); return () => subs.delete(f); }, () => state);
}
export const getProfile = () => state;

/** URL of the agent's look: the owner's custom avatar, or the default art (Dotti's own, or the robot the world draws it as). */
export const avatarSrc = (p: Profile = state) => (p.avatar ? `${agentBase(whose)}/profile/avatar.png?v=${encodeURIComponent(p.updatedAt ?? "")}` : whose === HOSTED_AGENT ? "/dotti.png" : artUrl(botArt(whose)));

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await agentFetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.message || data.error || `HTTP ${res.status}`), { code: data.error });
  return data as T;
}

export async function saveProfile(patch: { name?: string; avatar?: string | null }) {
  set(await post<Profile>("/profile", patch));
  return state;
}

export const stylize = (image: string) => post<{ image: string; model: string; costUsd: number | null }>("/profile/stylize", { image });

const loadImage = (src: string) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image();
  img.onload = () => resolve(img);
  img.onerror = () => reject(new Error(tr("读不了这张图片", "Could not read the image")));
  img.src = src;
});

/** Any image source → JPEG data URL no larger than `max` px on its long side (keeps uploads small). */
export async function shrinkPhoto(src: string, max = 1024) {
  const img = await loadImage(src);
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement("canvas");
  c.width = Math.round(img.naturalWidth * k);
  c.height = Math.round(img.naturalHeight * k);
  c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.9);
}

/**
 * Green screen → transparent, spill removed at the edge, then trimmed to the subject with padding.
 * Greenish pixels (the original pipeline's test: g > 110, g > 1.35·r, g > 1.35·b) are removed only
 * where they connect to the image border, so a green subject (a plant, a frog, a green shirt)
 * survives; near-pure #00FF00 is removed anywhere (gaps between arms and body).
 */
export async function chromaKey(src: string, maxOut = 512) {
  const img = await loadImage(src);
  const w = img.naturalWidth, h = img.naturalHeight;
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  const ctx = c.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0);
  const data = ctx.getImageData(0, 0, w, h);
  const px = data.data;
  const greenish = (i: number) => { const r = px[i], g = px[i + 1], b = px[i + 2]; return g > 110 && g > r * 1.35 && g > b * 1.35; };
  const screen = (i: number) => { const r = px[i], g = px[i + 1], b = px[i + 2]; return g > 190 && r < 90 && b < 90; };

  // flood fill from the border through greenish pixels
  const bg = new Uint8Array(w * h);
  const stack: number[] = [];
  const seed = (p: number) => { if (!bg[p] && greenish(p * 4)) { bg[p] = 1; stack.push(p); } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  while (stack.length) {
    const p = stack.pop()!, x = p % w;
    if (x > 0) seed(p - 1);
    if (x < w - 1) seed(p + 1);
    if (p >= w) seed(p - w);
    if (p < (h - 1) * w) seed(p + w);
  }
  for (let p = 0; p < w * h; p++) if (bg[p] || screen(p * 4)) { bg[p] = 1; px[p * 4 + 3] = 0; }

  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x, i = p * 4;
      if (bg[p]) continue;
      const edge = (x > 0 && bg[p - 1]) || (x < w - 1 && bg[p + 1]) || (y > 0 && bg[p - w]) || (y < h - 1 && bg[p + w]);
      if (edge && px[i + 1] > Math.max(px[i], px[i + 2])) px[i + 1] = Math.max(px[i], px[i + 2]); // spill, edge only
      if (px[i + 3] > 16) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
  }
  ctx.putImageData(data, 0, 0);
  if (x1 < 0) throw new Error(tr("去掉背景后什么都没剩下，换一张主体清楚的照片试试", "Nothing was left after removing the background. Try a photo with a clear subject"));
  const pad = Math.round(Math.max(x1 - x0, y1 - y0) * 0.06);
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w - 1, x1 + pad); y1 = Math.min(h - 1, y1 + pad);
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const k = Math.min(1, maxOut / Math.max(cw, ch));
  const out = document.createElement("canvas");
  out.width = Math.round(cw * k); out.height = Math.round(ch * k);
  out.getContext("2d")!.drawImage(c, x0, y0, cw, ch, 0, 0, out.width, out.height);
  return out.toDataURL("image/png");
}
