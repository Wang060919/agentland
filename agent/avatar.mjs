// The owner defines their personal agent: a name and a look made from a photo.
//
// AgentLand mascot avatar pipeline:
//   photo → image-to-image into a cute mascot on a flat #00FF00 screen → chroma key → saved.
// Here the image model call runs server-side (the key never reaches the browser) and the
// chroma key runs in the browser (web/src/agent/lib/profile.ts), which then saves the cut-out PNG.
//
//   GEMINI_API_KEY       Gemini key (falls back to ~/.config/gemini/api_key for local dev)
//   AVATAR_IMAGE_MODEL   default gemini-2.5-flash-image (≈ $0.039 per image)
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const STYLE_PROMPT =
  "Transform the dominant subject of this photo into a cute AgentLand mascot character: " +
  "flat pastel colors, bold clean outlines, simple rounded shapes, subtle pixel-art flavor, " +
  "full uncropped body centered with generous padding, front facing, friendly expression " +
  "(add simple dot eyes and a tiny smile if the subject is an object). " +
  "Keep the subject's original category and identity recognizable. " +
  "The background MUST be a single flat opaque chroma green #00FF00 with nothing else on it. " +
  "Exactly one subject, no text, no watermark.";

const PRICE_USD = { "gemini-2.5-flash-image": 0.039, "gemini-3.1-flash-image": 0.067 };
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;
export const DEFAULT_PROFILE = { name: "Dotti", avatar: false, updatedAt: null };

/** The Gemini key: GEMINI_API_KEY, or the local file a developer keeps it in. Also used to look at images (agent/vision.mjs). */
export function geminiKey(env) {
  if (env.GEMINI_API_KEY) return env.GEMINI_API_KEY.trim();
  const file = path.join(os.homedir(), ".config/gemini/api_key");
  return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

export function parseImage(dataUrl) {
  const m = DATA_URL.exec(String(dataUrl ?? ""));
  if (!m) throw new Error("image must be a base64 PNG / JPEG / WebP data URL");
  const bytes = Buffer.from(m[2], "base64");
  if (!bytes.length) throw new Error("empty image");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error("image too large (max 8 MB)");
  return { mime: m[1], bytes };
}

/**
 * @param {object} opts
 * @param {string} opts.stateDir  where profile.json and avatar.png live
 * @param {Record<string,string>} [opts.env]
 * @param {typeof fetch} [opts.fetchImpl]  injectable for tests
 * @param {string} [opts.name]  the name until the owner gives one (Dotti; another owner's agent: "Agent #<id>")
 */
export function createAvatarStudio({ stateDir, env = {}, fetchImpl = fetch, log = () => {}, name: defaultName = DEFAULT_PROFILE.name }) {
  mkdirSync(stateDir, { recursive: true });
  const DEFAULT = { ...DEFAULT_PROFILE, name: defaultName };
  const profileFile = path.join(stateDir, "profile.json");
  const avatarFile = path.join(stateDir, "avatar.png");
  const model = env.AVATAR_IMAGE_MODEL || "gemini-2.5-flash-image";

  function profile() {
    try { return { ...DEFAULT, ...JSON.parse(readFileSync(profileFile, "utf8")), avatar: existsSync(avatarFile) }; }
    catch { return { ...DEFAULT, avatar: existsSync(avatarFile) }; }
  }

  /** Photo → mascot on a green screen. Returns a data URL (not yet keyed). */
  async function stylize(photoDataUrl) {
    const { mime, bytes } = parseImage(photoDataUrl);
    const key = geminiKey(env);
    if (!key) throw Object.assign(new Error("no image model key: set GEMINI_API_KEY"), { code: "no_key" });
    const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ parts: [{ text: STYLE_PROMPT }, { inline_data: { mime_type: mime, data: bytes.toString("base64") } }] }],
        generationConfig: { responseModalities: ["IMAGE"] },
      }),
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) throw new Error(`image model HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    const part = data.candidates?.[0]?.content?.parts?.find(p => p.inlineData || p.inline_data);
    const img = part?.inlineData ?? part?.inline_data;
    if (!img?.data) throw new Error("image model returned no image, try another photo");
    log(`[avatar] stylized with ${model} (≈ $${PRICE_USD[model] ?? "?"})`);
    return { image: `data:${img.mimeType ?? img.mime_type ?? "image/png"};base64,${img.data}`, model, costUsd: PRICE_USD[model] ?? null };
  }

  /** Save name and (optionally) the keyed PNG the browser produced. */
  function save({ name, avatar } = {}) {
    const next = { ...profile() };
    if (name !== undefined) {
      const clean = String(name).trim().slice(0, 24);
      if (!clean) throw new Error("name is empty");
      next.name = clean;
    }
    if (avatar === null) rmSync(avatarFile, { force: true }); // back to the default Dotti look
    else if (avatar !== undefined) {
      const { mime, bytes } = parseImage(avatar);
      if (mime !== "image/png") throw new Error("avatar must be a PNG");
      writeFileSync(avatarFile, bytes);
    }
    next.updatedAt = new Date().toISOString();
    writeFileSync(profileFile, JSON.stringify({ name: next.name, updatedAt: next.updatedAt }, null, 2));
    return profile();
  }

  const avatarPng = () => (existsSync(avatarFile) ? readFileSync(avatarFile) : null);

  return { profile, stylize, save, avatarPng, model };
}
