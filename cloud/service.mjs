// The model cloud's HTTP service. Sellers upload here; the gateway calls here after a buyer has paid.
//
// Public (the seller's browser):
//   GET  /health                      engines, capacity, upload limit
//   POST /models                      the file itself as the body (x-file-name header) → 201 { model } | 200 if already here
//   GET  /models/:id                  what the model is, and whether it is loaded (id = 0x + its SHA-256)
//   POST /models/:id/try  { input }   a free trial call before listing (a few per model)
// Internal (the gateway, Authorization: Bearer <token>):
//   POST /internal/models/:id/claim   { catalogId, ledgerListingId, exchange, owner }  a listing now uses it: keep it, warm it up
//   POST /internal/models/:id/invoke  { input, units, metering }  one paid call → { output, unitsUsed, counted, coldStart, ms }
//   GET  /internal/deployments        what is loaded, for the operator
//
// The cloud never sees money or keys: the gateway checks the order in the ledger first, and signs the receipt after.
import { timingSafeEqual } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { createDeployments } from "./deployments.mjs";
import { createLlamaEngine } from "./engines/llama.mjs";
import { createPythonEngine, PYTHON_DEFAULTS } from "./engines/python.mjs";
import { STORE_LIMITS, createModelStore, isModelId } from "./store.mjs";

const JSON_LIMIT = PYTHON_DEFAULTS.maxInputBytes + 100_000;

async function readJson(req, limit = JSON_LIMIT) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw Object.assign(new Error(`the request is larger than ${(limit / 1e6).toFixed(0)} MB`), { code: 413 });
  }
  try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error("the body is not valid JSON"), { code: 400 }); }
}

const sameToken = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };

/**
 * @param {object} cfg
 * @param {string} cfg.stateDir      models, records and scratch folders
 * @param {string} cfg.token         what the gateway presents on /internal/*
 * @param {object} [cfg.engines]     { llama, python }; default: both, with the best runtime this host has
 */
export function createCloud({ stateDir, token, engines = null, maxBytes, memoryBudgetMb, idleMs, ttlMs, sweepMs = 30_000, log = () => {} }) {
  if (!token || String(token).length < 16) throw new Error("the cloud needs a token of at least 16 characters for the gateway");
  const store = createModelStore({ dir: path.join(stateDir, "models"), ...(maxBytes && { maxBytes }), ...(ttlMs && { ttlMs }), log });
  const engineSet = engines ?? { llama: createLlamaEngine({ runtime: process.env.CLOUD_LLAMA_RUNTIME || undefined, log }), python: createPythonEngine({ runtime: process.env.CLOUD_PYTHON_RUNTIME || undefined, log }) };
  const deployments = createDeployments({ store, engines: engineSet, scratchDir: path.join(stateDir, "scratch"), ...(memoryBudgetMb && { memoryBudgetMb }), ...(idleMs && { idleMs }), log });
  const sweeper = setInterval(() => { deployments.sweep().catch(() => {}); for (const id of store.sweep()) deployments.stop(id, "removed").catch(() => {}); }, sweepMs);
  sweeper.unref();

  const engineInfo = () => Object.fromEntries(Object.entries(engineSet).map(([k, e]) => [k, { available: e.available, runtime: e.runtime, isolation: e.isolation, ...(e.problem && { problem: e.problem }) }]));
  const view = id => { const model = store.get(id); return model && { model, deployment: deployments.status(id) }; };

  /**
   * One call. `metering` is how the listing bills it: "call" (one unit) or "verified-rep" (the actions the model
   * counted, at least one, at most the units paid for). A model that counted nothing earns nothing: the call fails
   * and the gateway refunds the order.
   */
  async function invoke(id, input, { units = 1, metering = "call", signal = null } = {}) {
    const record = store.record(id);
    if (!record) throw Object.assign(new Error("no such model"), { code: 404 });
    if (!["call", "verified-rep"].includes(metering)) throw Object.assign(new Error(`unknown metering ${metering}`), { code: 400 });
    if (metering === "verified-rep" && record.manifest?.metering !== "verified-rep") throw Object.assign(new Error("this model does not count verified actions, so it can only be billed per call"), { code: 400 });
    const r = await deployments.call(id, input, { signal });
    let unitsUsed = 1;
    if (metering === "verified-rep") {
      if (!(r.counted >= 1)) throw Object.assign(new Error("the model counted no verified actions, so there is nothing to charge"), { code: 422, output: r.output });
      unitsUsed = Math.min(r.counted, Math.max(1, Number(units) || 1));
    }
    return { output: r.output, unitsUsed, counted: r.counted, metering, coldStart: r.coldStart, startMs: r.startMs, ms: r.ms };
  }

  async function handler(req, res) {
    const send = (code, payload, extra = {}) => {
      res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*", ...extra });
      res.end(JSON.stringify(payload));
    };
    try {
      const url = new URL(req.url, "http://cloud");
      if (req.method === "OPTIONS") return send(204, {}, { "access-control-allow-headers": "content-type, authorization, x-file-name", "access-control-allow-methods": "GET, POST" });
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true, engines: engineInfo(), capacity: deployments.capacity(), limits: { maxBytes: maxBytes ?? STORE_LIMITS.maxBytes, trialCalls: STORE_LIMITS.trialCalls } });

      if (req.method === "POST" && url.pathname === "/models") {
        const declared = req.headers["content-length"] === undefined ? null : Number(req.headers["content-length"]);
        const fileName = (() => { try { return decodeURIComponent(String(req.headers["x-file-name"] ?? "model")); } catch { return "model"; } })();
        try {
          const { created, model } = await store.receive(req, { fileName, declaredBytes: declared });
          return send(created ? 201 : 200, { created, model, deployment: deployments.status(model.id) });
        } catch (error) {
          res.setHeader("connection", "close"); // the rest of a refused upload is not read
          return send([400, 413, 422, 429, 507].includes(error.code) ? error.code : 500, { error: { 413: "too_large", 422: "not_a_model", 429: "busy", 507: "insufficient_storage", 400: "upload_failed" }[error.code] ?? "internal_error", message: error.message });
        }
      }

      const modelMatch = url.pathname.match(/^\/models\/(0x[0-9a-fA-F]{64})(?:\/(try))?$/);
      if (modelMatch) {
        const id = modelMatch[1].toLowerCase();
        if (req.method === "GET" && !modelMatch[2]) { const v = view(id); return v ? send(200, v) : send(404, { error: "model_not_found" }); }
        if (req.method === "POST" && modelMatch[2] === "try") {
          if (!store.record(id)) return send(404, { error: "model_not_found" });
          const body = await readJson(req);
          if (!store.spendTrial(id)) return send(429, { error: "no_trials_left", message: "the free trial calls for this model are used up; list it and buy a call to test it further" });
          try {
            const r = await invoke(id, body.input ?? {}); // a trial is never billed, whatever it counts
            return send(200, { ...r, trialCallsLeft: store.get(id).trialCallsLeft });
          } catch (error) { return send(error.code && error.code < 600 ? error.code : 502, { error: "model_failed", message: error.message, ...(error.output && { output: error.output }), deployment: deployments.status(id) }); }
        }
      }

      if (url.pathname.startsWith("/internal/")) {
        if (!sameToken(String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""), token)) return send(401, { error: "unauthorised" });
        if (req.method === "GET" && url.pathname === "/internal/deployments") return send(200, { deployments: deployments.list().map(d => ({ ...d, model: store.get(d.id)?.model?.name ?? store.get(d.id)?.package?.name ?? null })), capacity: deployments.capacity() });
        const m = url.pathname.match(/^\/internal\/models\/(0x[0-9a-fA-F]{64})\/(claim|invoke)$/);
        if (req.method === "POST" && m) {
          const id = m[1].toLowerCase();
          if (!isModelId(id) || !store.record(id)) return send(404, { error: "model_not_found" });
          const body = await readJson(req);
          if (m[2] === "claim") {
            const model = store.claim(id, body);
            deployments.ensure(id).catch(error => log(`warm-up of ${id.slice(0, 10)}… failed: ${error.message}`)); // the first buyer should not wait for the load
            return send(200, { model, deployment: deployments.status(id) });
          }
          const abort = new AbortController();
          res.on("close", () => { if (!res.writableFinished) abort.abort(); });
          try { return send(200, await invoke(id, body.input ?? {}, { units: body.units, metering: body.metering, signal: abort.signal })); }
          catch (error) { return send(error.code && error.code < 600 ? error.code : 502, { error: "model_failed", message: error.message }); }
        }
      }
      return send(404, { error: "not_found" });
    } catch (error) {
      return send(error.code === 413 ? 413 : error.code === 400 ? 400 : 500, { error: error.code === 413 ? "payload_too_large" : error.code === 400 ? "bad_request" : "internal_error", message: error.message });
    }
  }

  return {
    handler, store, deployments, engines: engineSet,
    async close() { clearInterval(sweeper); await deployments.stopAll(); },
  };
}

export function listen(handler, port, host) {
  const server = http.createServer(handler);
  server.requestTimeout = 0; // uploads of several GB take a while
  return new Promise(resolve => server.listen(port, host, () => resolve(server)));
}
