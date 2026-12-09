// What the gateway uses to reach the model cloud. The cloud may run in the same process (`npm run local`
// starts one) or on another machine with GPUs (`CLOUD_URL` + `CLOUD_TOKEN`): either way it is spoken to
// over HTTP, so the exchange never imports the cloud's code. stack/ creates this and hands it to the gateway.
export function createCloudClient({ url, token, publicUrl = url, fetchImpl = fetch, cacheMs = 5000, timeoutMs = 300_000 }) {
  const base = String(url).replace(/\/$/, "");
  const cache = new Map(); // id → { at, value }
  const auth = { authorization: `Bearer ${token}` };

  async function json(path, init = {}) {
    const res = await fetchImpl(`${base}${path}`, init);
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  return {
    available: true,
    /** Where sellers' browsers upload to (may differ from where the gateway reaches it). */
    publicUrl: String(publicUrl).replace(/\/$/, ""),

    async health() { return (await json("/health", { signal: AbortSignal.timeout(5000) })).body; },

    /** { model, deployment } or null when the cloud has no such model. Cached briefly: the catalog asks often. */
    async model(id, { fresh = false } = {}) {
      const hit = cache.get(id);
      if (!fresh && hit && Date.now() - hit.at < cacheMs) return hit.value;
      const r = await json(`/models/${id}`, { signal: AbortSignal.timeout(5000) });
      if (r.status !== 200 && r.status !== 404) throw new Error(`the model cloud answered ${r.status}`);
      const value = r.status === 200 ? r.body : null;
      cache.set(id, { at: Date.now(), value });
      return value;
    },

    /** A listing now uses this model (it is kept, and loaded ahead of the first buyer). */
    async claim(id, claim) {
      const r = await json(`/internal/models/${id}/claim`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify(claim), signal: AbortSignal.timeout(10_000) });
      if (r.status !== 200) throw new Error(r.body?.message ?? r.body?.error ?? `the model cloud answered ${r.status}`);
      cache.delete(id);
      return r.body.model;
    },

    /** One paid call. Throws when the model fails, so the gateway refunds the order. */
    async invoke(id, { input, units = 1, metering = "call" }, { signal = null } = {}) {
      const r = await json(`/internal/models/${id}/invoke`, {
        method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify({ input, units, metering }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if (r.status !== 200) throw new Error(r.body?.message ?? r.body?.error ?? `the model cloud answered ${r.status}`);
      return r.body;
    },
  };
}
