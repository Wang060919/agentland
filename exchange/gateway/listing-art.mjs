// A picture for every skill a seller lists: once the listing is registered, the gateway asks an image model
// (OpenAI-compatible, gpt-image by default) for a booth that shows what the skill does, in the same hand as the
// office's other pictures (web/art/manifest.mjs), trims it to the drawing, shrinks it and keeps it on disk.
//   GET /listings/:id/art   the picture (PNG); /listings says which listings have one (`art`)
// Without an image key nothing is made and the web shows one of its generic skill booths instead.
//
// Settings: IMAGE_API_URL, IMAGE_API_KEY, IMAGE_MODEL (default gpt-image-2.5), from the environment or the
// repo-root .env.art the art pipeline uses (never committed). LISTING_ART=off turns it off.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { parseEnvValue } from "../ledger/env.mjs";

const STYLE = "Hand-painted storybook game art, clean dark brown outlines, soft cel shading, warm cozy color palette, gentle light from the top left.";
const SPRITE = "Isolated game sprite, centered, fully inside the frame with a margin, transparent background, no ground, no base, no cast shadow, no text, no letters, no watermark.";
const SAFE_ID = /^[A-Za-z0-9._-]{1,120}$/;

/** Where the image model is: the environment first, then the repo-root .env.art. null when there is no key. */
export function imageApiConfig(env = process.env, repoDir = null) {
  if (String(env.LISTING_ART ?? "").toLowerCase() === "off") return null;
  const file = repoDir ? path.join(repoDir, ".env.art") : null;
  const fromFile = file && existsSync(file)
    ? Object.fromEntries(readFileSync(file, "utf8").split(/\r?\n/).map(line => line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/)).filter(Boolean).map(m => [m[1], parseEnvValue(m[2])]))
    : {};
  const url = String(env.IMAGE_API_URL || fromFile.IMAGE_API_URL || "").replace(/\/$/, "");
  const key = env.IMAGE_API_KEY || fromFile.IMAGE_API_KEY;
  if (!url || !key) return null;
  return { url, key, model: env.IMAGE_MODEL || fromFile.IMAGE_MODEL || "gpt-image-2.5" };
}

/** The words for one skill's booth. The seller's name and description say what it does; the rest keeps the look. */
export function artPrompt({ name, nameEn, description, descriptionEn }) {
  const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
  const what = [clip(nameEn || name, 80), clip(descriptionEn || description, 260)].filter(Boolean).join(": ");
  return `An exhibition booth for a skill sold in a cozy office market. The skill: "${what}". `
    + "Show at a glance what this skill does: a small wooden desk or counter with a cloth in a color that suits the skill, "
    + "four to six objects on it that clearly symbolize the skill's work, and a small standing sign with a simple picture emblem of it (a picture, never words). "
    + `A piece of furniture for a 2D top-down cozy office game, three-quarter top-down view, seen from the front. ${STYLE} ${SPRITE}`;
}

// ─────────────── PNG: just enough to cut a drawing out of its empty margin and make it smaller ───────────────

function paeth(a, b, c) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }

/** 8-bit RGB or RGBA, not interlaced (what image models return) → RGBA pixels. Anything else: null. */
export function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let off = 8, width = 0, height = 0, type = 0, depth = 0, interlace = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off), kind = buf.toString("ascii", off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (kind === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; type = data[9]; interlace = data[12]; }
    else if (kind === "IDAT") idat.push(data);
    else if (kind === "IEND") break;
    off += 12 + len;
  }
  if (depth !== 8 || interlace !== 0 || (type !== 6 && type !== 2) || !width || !height) return null;
  const bpp = type === 6 ? 4 : 3, stride = width * bpp, raw = inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)], line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      line[i] = (line[i] + (filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : filter === 4 ? paeth(a, b, c) : 0)) & 255;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      out[o] = line[x * bpp]; out[o + 1] = line[x * bpp + 1]; out[o + 2] = line[x * bpp + 2]; out[o + 3] = bpp === 4 ? line[x * bpp + 3] : 255;
    }
    prev = line;
  }
  return { width, height, data: out };
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = buf => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (kind, data) => { const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(kind, 4, "ascii"); const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0); return Buffer.concat([head, data, tail]); };

/** RGBA pixels → PNG. */
export function encodePng({ width, height, data }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) data.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

/** Clear the faint haze round the drawing, cut to it, and shrink it (box filter) until its longest side fits `maxSide`. */
export function trimAndShrink(img, maxSide) {
  const { width, height, data } = img;
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const o = (y * width + x) * 4;
    if (data[o + 3] < 28) { data[o] = data[o + 1] = data[o + 2] = data[o + 3] = 0; continue; }
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return null; // nothing drawn
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1, f = Math.max(1, Math.ceil(Math.max(cw, ch) / maxSide));
  const w = Math.max(1, Math.floor(cw / f)), h = Math.max(1, Math.floor(ch / f)), out = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) {
      const o = ((y0 + y * f + dy) * width + (x0 + x * f + dx)) * 4, al = data[o + 3];
      r += data[o] * al; g += data[o + 1] * al; b += data[o + 2] * al; a += al;
    }
    const o = (y * w + x) * 4;
    if (a) { out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a); }
    out[o + 3] = Math.round(a / (f * f));
  }
  return { width: w, height: h, data: out };
}

// ─────────────── the service ───────────────

/**
 * @param {object} o
 * @param {string} o.dir           where the pictures are kept (one <listing id>.png each)
 * @param {{url:string,key:string,model:string}|null} o.api   the image model; null: never make any
 * @param {number} [o.maxSide]     longest side of a kept picture, in pixels
 * @param {number} [o.atOnce]      how many to ask for at the same time
 */
export function createListingArt({ dir, api, maxSide = 320, atOnce = 2, attempts = 2, timeoutMs = 180_000, fetchImpl = fetch, log = () => {} }) {
  const waiting = [], busy = new Set(), failures = new Map();
  let running = 0;
  const fileOf = id => path.join(dir, `${id}.png`);
  const has = id => SAFE_ID.test(id) && existsSync(fileOf(id));

  async function make(listing) {
    const started = Date.now();
    const res = await fetchImpl(`${api.url}/v1/images/generations`, {
      method: "POST",
      headers: { authorization: `Bearer ${api.key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: api.model, prompt: artPrompt(listing), size: "1024x1024", output_format: "png", quality: "medium", background: "transparent", n: 1 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await res.json().catch(() => null);
    const b64 = body?.data?.[0]?.b64_json;
    if (!res.ok || !b64) throw new Error(`image model said ${res.status}`);
    let png = Buffer.from(b64, "base64");
    const pixels = decodePng(png), cut = pixels && trimAndShrink(pixels, maxSide);
    if (pixels && !cut) throw new Error("the picture came back empty");
    if (cut) png = encodePng(cut);
    mkdirSync(dir, { recursive: true });
    const tmp = `${fileOf(listing.id)}.tmp`;
    writeFileSync(tmp, png);
    renameSync(tmp, fileOf(listing.id));
    log(`listing art: ${listing.id} made in ${Math.round((Date.now() - started) / 1000)}s`);
  }

  function pump() {
    while (running < atOnce && waiting.length) {
      const listing = waiting.shift();
      running++;
      make(listing)
        .catch(error => { failures.set(listing.id, (failures.get(listing.id) ?? 0) + 1); log(`listing art: ${listing.id} failed (${error.message})`); })
        .finally(() => { running--; busy.delete(listing.id); pump(); });
    }
  }

  return {
    available: !!api,
    /** Ask for a picture of this listing unless it has one, one is on its way, or it has failed too often. Returns at once. */
    ensure(listing) {
      const id = String(listing?.id ?? "");
      if (!api || !SAFE_ID.test(id) || busy.has(id) || has(id) || (failures.get(id) ?? 0) >= attempts) return false;
      busy.add(id);
      waiting.push({ id, name: listing.name, nameEn: listing.nameEn, description: listing.description, descriptionEn: listing.descriptionEn });
      pump();
      return true;
    },
    /** The path /listings hands out (with a version, so a remade picture is fetched anew), or null. */
    pathFor(id) {
      if (!has(String(id))) return null;
      return `/listings/${encodeURIComponent(id)}/art?v=${Math.round(statSync(fileOf(id)).mtimeMs)}`;
    },
    /** The picture's bytes, or null. */
    read(id) { return has(String(id)) ? readFileSync(fileOf(id)) : null; },
    pending: () => busy.size,
  };
}
