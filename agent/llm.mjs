// Minimal OpenAI-compatible chat client (DeepSeek by default) that returns parsed JSON.
//   LLM_API_KEY, LLM_BASE_URL (https://api.deepseek.com), LLM_MODEL (deepseek-flash)

export function createLLM(env = {}) {
  const key = env.LLM_API_KEY;
  if (!key) return null;
  const base = (env.LLM_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const model = env.LLM_MODEL || "deepseek-flash";
  return {
    model,
    async json({ system, user, timeoutMs = 30_000 }) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, {
          method: "POST",
          signal: controller.signal,
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({
            model,
            temperature: 0,
            response_format: { type: "json_object" },
            messages: [{ role: "system", content: system }, { role: "user", content: user }],
          }),
        });
        if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const data = await res.json();
        const text = data.choices?.[0]?.message?.content ?? "";
        return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ""));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
