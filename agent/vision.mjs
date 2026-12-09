// Seeing the images the owner attaches, and the charts the agent's own code makes. The chat model may not take
// images (an Anthropic-compatible endpoint such as DeepSeek's does not), so a picture goes to a vision model and
// comes back as words, through the look_at_image tool (agent/workspace.mjs):
//
//   VISION_BASE_URL + VISION_API_KEY + VISION_MODEL   any OpenAI-compatible chat endpoint that takes images
//   otherwise GEMINI_API_KEY (or ~/.config/gemini/api_key, like the avatar studio); VISION_MODEL, default gemini-2.5-flash
//
// When the chat model is Claude (ANTHROPIC_API_KEY), images go to it directly instead (agent/brain.mjs).
import { geminiKey } from "./avatar.mjs";

const ASK = "Describe this image for someone who cannot see it: what it shows, every piece of text in it word for word, and any numbers, tables or chart values. Be precise; say when something is unclear.";

/**
 * @param {Record<string, string|undefined>} env
 * @param {object} [opts]
 * @param {typeof fetch} [opts.fetchImpl]  injectable for tests
 */
export function createVision(env = {}, { fetchImpl = fetch, timeoutMs = 90_000 } = {}) {
  const openai = env.VISION_BASE_URL && env.VISION_API_KEY && env.VISION_MODEL
    ? { base: String(env.VISION_BASE_URL).replace(/\/+$/, ""), key: env.VISION_API_KEY, model: env.VISION_MODEL } : null;
  const gkey = openai ? "" : geminiKey(env);
  const gemini = gkey ? { key: gkey, model: env.VISION_MODEL || "gemini-2.5-flash" } : null;

  async function call(url, init) {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const said = String(body?.error?.message ?? body?.error ?? "").slice(0, 200);
      // a refused key is the owner's to fix, and they need to know where
      if (res.status === 401 || res.status === 403 || /api.?key|credential|permission|unauthori[sz]ed/i.test(said)) throw Object.assign(new Error(`the vision model refused its key (${res.status}: ${said}). The owner can put a valid key in the agent service's .env: GEMINI_API_KEY, or VISION_BASE_URL, VISION_API_KEY and VISION_MODEL for another vision model; then restart it`), { code: "vision_key" });
      throw new Error(`the vision model answered ${res.status}: ${said}`);
    }
    return body;
  }

  /** What the model sees in the image, as text. */
  async function look({ mime, base64, question }) {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(String(mime))) throw new Error("only PNG, JPEG, GIF and WebP images can be looked at");
    const ask = String(question ?? "").trim() || ASK;
    if (openai) {
      const body = await call(`${openai.base}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${openai.key}` },
        body: JSON.stringify({ model: openai.model, messages: [{ role: "user", content: [{ type: "text", text: ask }, { type: "image_url", image_url: { url: `data:${mime};base64,${base64}` } }] }] }),
      });
      const text = body?.choices?.[0]?.message?.content;
      if (typeof text !== "string" || !text.trim()) throw new Error("the vision model returned no answer");
      return text.trim();
    }
    if (gemini) {
      const body = await call(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(gemini.model)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": gemini.key },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime, data: base64 } }, { text: ask }] }] }),
      });
      const text = (body?.candidates?.[0]?.content?.parts ?? []).map(p => p.text ?? "").join("").trim();
      if (!text) throw new Error(`the vision model returned no answer${body?.promptFeedback?.blockReason ? ` (${body.promptFeedback.blockReason})` : ""}`);
      return text;
    }
    throw Object.assign(new Error("no vision model is configured"), { code: "no_vision" });
  }

  return { available: !!(openai || gemini), model: openai?.model ?? gemini?.model ?? null, look };
}
