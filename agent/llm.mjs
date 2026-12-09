// Minimal OpenAI-compatible chat client (DeepSeek by default) that returns parsed JSON.
//   LLM_API_KEY, LLM_BASE_URL (https://api.deepseek.com), LLM_MODEL (deepseek-flash)

function parseJsonContent(text) {
  const cleaned = String(text ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first >= 0 && last > first) return JSON.parse(cleaned.slice(first, last + 1));
    throw err;
  }
}

export function createLLM(env = {}) {
  const key = env.LLM_API_KEY;
  if (!key) return null;
  const base = (env.LLM_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const model = env.LLM_MODEL || "deepseek-flash";
  const isDeepSeek = /deepseek/i.test(url) || /deepseek/i.test(model);
  return {
    model,
    async json({ system, user, timeoutMs = 30_000, maxTokens = 4096 }) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const post = withThinking => fetch(url, {
          method: "POST",
          signal: controller.signal,
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({
            model,
            temperature: 0,
            max_tokens: maxTokens,
            response_format: { type: "json_object" },
            ...(withThinking ? { thinking: { type: "disabled" } } : {}),
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
          }),
        });
        let res = await post(isDeepSeek);
        if (res.status === 400 && isDeepSeek) res = await post(false);
        if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const data = await res.json();
        return parseJsonContent(data.choices?.[0]?.message?.content);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
