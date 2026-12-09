// Deployments: which models are loaded right now, and keeping that within the machine's means.
//
//   cold  ──call──►  starting  ──loaded──►  ready  ──idle for idleMs──►  cold
//                        │                    │
//                        └──failed──► cold ◄──┴── crashed / stopped to make room (least recently used first)
//
// A model starts on its first call (or a seller's trial) and stops after it has been idle for a while, so a
// machine can offer many models with only the busy ones in memory. Calls to one model are queued in order.
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEPLOY_DEFAULTS = { idleMs: 10 * 60_000, queue: 8, failuresBeforePause: 3, pauseMs: 60_000 };

/** How much memory a model is expected to need while loaded, in MB. */
export function memoryOf(record) {
  if (record.kind === "gguf") return Math.ceil((record.bytes * 1.15) / 1e6) + 768; // weights + KV cache and compute buffers
  return record.manifest?.resources?.memoryMb ?? 2048;
}

/**
 * @param {object} deps
 * @param {object} deps.store        cloud/store.mjs
 * @param {Record<string, object>} deps.engines   { llama, python } from cloud/engines/*
 * @param {number} [deps.memoryBudgetMb]          what all loaded models together may use
 * @param {string} deps.scratchDir   each running model gets a private writable folder under it
 */
export function createDeployments({ store, engines, scratchDir, memoryBudgetMb = Math.max(2048, Math.floor((os.totalmem() / 1e6) * 0.5)), idleMs = DEPLOY_DEFAULTS.idleMs, now = () => Date.now(), log = () => {} }) {
  const live = new Map(); // id → { state, handle, starting, lastUsed, since, queue, calls, failures, coldStarts, lastError, memoryMb, pausedUntil }
  mkdirSync(scratchDir, { recursive: true });
  const entry = id => {
    let d = live.get(id);
    if (!d) { d = { state: "cold", handle: null, starting: null, lastUsed: 0, since: now(), busy: 0, calls: 0, failures: 0, streak: 0, coldStarts: 0, lastError: null, memoryMb: 0, pausedUntil: 0, tail: Promise.resolve() }; live.set(id, d); }
    return d;
  };
  const used = () => [...live.values()].filter(d => d.state === "ready" || d.state === "starting").reduce((n, d) => n + d.memoryMb, 0);

  async function stop(id, why = "stopped") {
    const d = live.get(id);
    if (!d?.handle) return;
    const handle = d.handle;
    d.handle = null; d.state = "cold"; d.since = now();
    await handle.stop().catch(() => {});
    rmSync(path.join(scratchDir, id.slice(2, 18)), { recursive: true, force: true });
    log(`deployment ${id.slice(0, 10)}… ${why}`);
  }

  /** Make room for `need` MB by stopping idle models, least recently used first. */
  async function makeRoom(need, except) {
    if (need > memoryBudgetMb) throw Object.assign(new Error(`this model needs about ${need} MB, more than this machine gives its models (${memoryBudgetMb} MB)`), { code: 507 });
    const idle = [...live.entries()].filter(([id, d]) => id !== except && d.state === "ready" && d.busy === 0).sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    while (used() + need > memoryBudgetMb && idle.length) await stop(idle.shift()[0], "stopped to make room");
    if (used() + need > memoryBudgetMb) throw Object.assign(new Error("every loaded model is busy; try again in a moment"), { code: 503 });
  }

  /** Loaded and ready, starting it first if needed. Concurrent callers share one start. */
  async function ensure(id) {
    const d = entry(id);
    if (d.state === "ready" && d.handle) return d;
    if (d.starting) { await d.starting; return d; }
    if (d.pausedUntil > now()) throw Object.assign(new Error(`this model failed to start ${d.failures} times in a row; it is paused for a minute (${d.lastError ?? ""})`.slice(0, 600)), { code: 503 });
    const record = store.record(id);
    if (!record) throw Object.assign(new Error("no such model"), { code: 404 });
    const engine = engines[record.engine];
    if (!engine?.available) throw Object.assign(new Error(`this cloud cannot run ${record.engine} models right now: ${engine?.problem ?? "engine missing"}`), { code: 503 });
    d.memoryMb = memoryOf(record);
    d.starting = (async () => {
      await makeRoom(d.memoryMb, id);
      d.state = "starting"; d.since = now();
      const scratch = path.join(scratchDir, id.slice(2, 18));
      rmSync(scratch, { recursive: true, force: true });
      mkdirSync(scratch, { recursive: true, mode: 0o700 });
      const t0 = now();
      try {
        d.handle = await engine.start(record.kind === "gguf"
          ? { id, file: store.fileOf(id), info: record.info, scratch }
          : { id, dir: store.packageDirOf(id), manifest: record.manifest, scratch });
      } catch (error) {
        d.state = "cold"; d.since = now(); d.lastError = error.message; d.streak += 1; d.failures += 1;
        if (d.streak >= DEPLOY_DEFAULTS.failuresBeforePause) d.pausedUntil = now() + DEPLOY_DEFAULTS.pauseMs;
        rmSync(scratch, { recursive: true, force: true });
        throw Object.assign(error, { code: error.code ?? 502 });
      }
      d.state = "ready"; d.since = now(); d.coldStarts += 1; d.streak = 0; d.lastUsed = now(); d.startMs = now() - t0;
      const handle = d.handle;
      handle.exited.then(e => { if (d.handle === handle) { d.handle = null; d.state = "cold"; d.since = now(); d.lastError = `the model stopped unexpectedly (${e.signal ?? `exit ${e.code}`})`; rmSync(scratch, { recursive: true, force: true }); log(`deployment ${id.slice(0, 10)}… ${d.lastError}`); } });
    })();
    try { await d.starting; } finally { d.starting = null; }
    return d;
  }

  /**
   * Run one request on a model, starting it if needed. Requests to one model run one after another.
   * @returns {Promise<{ output, unitsUsed, ms, coldStart: boolean, startMs: number|null }>}
   */
  async function call(id, input, { signal = null, timeoutMs } = {}) {
    const d = entry(id);
    if (d.busy >= DEPLOY_DEFAULTS.queue) throw Object.assign(new Error("this model has too many requests waiting; try again in a moment"), { code: 429 });
    d.busy += 1;
    const turn = d.tail.then(async () => {
      const wasCold = !(d.state === "ready" && d.handle);
      await ensure(id);
      if (signal?.aborted) throw new Error("cancelled");
      const r = await d.handle.call(input, { signal, ...(timeoutMs && { timeoutMs }) });
      d.calls += 1; d.lastUsed = now();
      return { ...r, coldStart: wasCold, startMs: wasCold ? d.startMs ?? null : null };
    });
    d.tail = turn.catch(() => {});
    try { return await turn; } finally { d.busy -= 1; d.lastUsed = now(); }
  }

  /** Stop models nobody has called for `idleMs`. */
  async function sweep() {
    for (const [id, d] of [...live.entries()]) if (d.state === "ready" && d.busy === 0 && now() - d.lastUsed > idleMs) await stop(id, "idle, stopped");
  }

  const status = id => {
    const d = live.get(id);
    if (!d) return { state: "cold", calls: 0, coldStarts: 0 };
    return { state: d.state, since: d.since, lastUsed: d.lastUsed || null, waiting: Math.max(0, d.busy - (d.state === "ready" ? 1 : 0)), calls: d.calls, coldStarts: d.coldStarts, startMs: d.startMs ?? null, memoryMb: d.memoryMb, lastError: d.lastError, runtime: d.handle?.runtime ?? null, paused: d.pausedUntil > now() };
  };

  return {
    call, ensure, stop, sweep, status,
    list: () => [...live.keys()].map(id => ({ id, ...status(id) })),
    capacity: () => ({ memoryBudgetMb, memoryUsedMb: used(), loaded: [...live.values()].filter(d => d.state === "ready").length }),
    async stopAll() { await Promise.all([...live.keys()].map(id => stop(id, "shut down"))); },
  };
}
