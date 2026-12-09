// Asks an image model for the world's pictures (web/art/manifest.mjs), a few at a time, and keeps what it gets in
// web/art-src/raw/ (not in git). Run it again to fetch only the missing ones; name some to redo just those:
//   node web/art/generate.mjs [--force] [key …]
// Settings come from .env.art at the repository root (never committed):
//   IMAGE_API_URL   an OpenAI-compatible endpoint (…/v1/images/generations is added)
//   IMAGE_API_KEY   its key
//   IMAGE_MODEL     default gpt-image-2.5
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnvValue } from "../../exchange/ledger/env.mjs";
import { ASSETS } from "./manifest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const rawDir = path.join(repo, "web/art-src/raw");
const env = Object.fromEntries((existsSync(path.join(repo, ".env.art")) ? readFileSync(path.join(repo, ".env.art"), "utf8") : "")
  .split(/\r?\n/).map(line => line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/)).filter(Boolean).map(m => [m[1], parseEnvValue(m[2])]));
const URL_ = (process.env.IMAGE_API_URL || env.IMAGE_API_URL || "").replace(/\/$/, "");
const KEY = process.env.IMAGE_API_KEY || env.IMAGE_API_KEY;
const MODEL = process.env.IMAGE_MODEL || env.IMAGE_MODEL || "gpt-image-2.5";
const AT_ONCE = Number(process.env.IMAGE_AT_ONCE || 4);
if (!URL_ || !KEY) { console.error("Set IMAGE_API_URL and IMAGE_API_KEY in .env.art"); process.exit(1); }

const args = process.argv.slice(2);
const force = args.includes("--force");
const named = args.filter(a => !a.startsWith("--"));
const unknown = named.filter(k => !ASSETS[k]);
if (unknown.length) { console.error(`Not in the manifest: ${unknown.join(", ")}`); process.exit(1); }
mkdirSync(rawDir, { recursive: true });
const todo = (named.length ? named : Object.keys(ASSETS)).filter(key => force || named.length || !existsSync(path.join(rawDir, `${key}.png`)));

async function make(key, attempt = 1) {
  const a = ASSETS[key];
  const body = { model: MODEL, prompt: a.prompt, size: a.size || "1024x1024", output_format: "png", quality: "medium", n: 1, ...(a.kind === "sprite" && { background: "transparent" }) };
  const started = Date.now();
  try {
    const res = await fetch(`${URL_}/v1/images/generations`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(300_000) });
    const data = await res.json().catch(() => null);
    const b64 = data?.data?.[0]?.b64_json;
    if (!res.ok || !b64) throw new Error(`${res.status} ${JSON.stringify(data?.error ?? data)?.slice(0, 200)}`);
    writeFileSync(path.join(rawDir, `${key}.png`), Buffer.from(b64, "base64"));
    console.log(`ok    ${key}  ${Math.round((Date.now() - started) / 1000)}s`);
    return true;
  } catch (error) {
    if (attempt < 3) { console.log(`retry ${key}  (${String(error.message).slice(0, 120)})`); await new Promise(r => setTimeout(r, 4000 * attempt)); return make(key, attempt + 1); }
    console.log(`FAIL  ${key}  ${String(error.message).slice(0, 200)}`);
    return false;
  }
}

console.log(`${todo.length} to make with ${MODEL}, ${AT_ONCE} at a time`);
let failed = 0;
const queue = [...todo];
await Promise.all(Array.from({ length: AT_ONCE }, async () => { while (queue.length) if (!(await make(queue.shift()))) failed++; }));
console.log(failed ? `${failed} failed: run again to retry them` : "all there");
process.exit(failed ? 1 : 0);
