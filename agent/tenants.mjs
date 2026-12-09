// Multi-tenant agent host (AGENT_TENANTS=on; off hosts Dotti alone).
//
// Every owner who enables their agent gets an isolated runtime here: its own deterministic Ed25519
// session identity, conversations, standing rules, workspace files, cloud computer, office life,
// avatar and decision queue. They share model/computer pools (agent/pools.mjs), one ledger event
// cache (agent/ledger-cache.mjs), model credits (agent/credits.mjs), and one Ed25519 sign-in (agent/auth.mjs).
import { readFileSync } from "node:fs";
import path from "node:path";
import { LEDGER_ID, ZERO_ACCOUNT, accountFromKey, normalizeAccountId, sha256Hex } from "../exchange/ledger/crypto.mjs";
import { createAgent } from "./agent.mjs";
import { createWalletAuth } from "./auth.mjs";
import { createAvatarStudio } from "./avatar.mjs";
import { same } from "./books.mjs";
import { brainOptions, createBrain } from "./brain.mjs";
import { createLedgerCache } from "./ledger-cache.mjs";
import { computerOptions, createComputers } from "./computer.mjs";
import { createCredits, customerCredits, openingCredits, testOpen } from "./credits.mjs";
import { createLife } from "./life.mjs";
import { busyError, createComputerPool, createModelPool, wholeSetting } from "./pools.mjs";
import { createAgentService, visitorLife } from "./service.mjs";
import { previewOptions, previewTokenOf } from "./workbench.mjs";
import { createWorkspaces } from "./workspace.mjs";
import { createWorldLink } from "./world-link.mjs";

const word = v => String(v ?? "").trim().split(/\s/)[0];
/** AGENT_TENANTS=on: one service hosts every enabled agent. */
export const tenantsOn = env => /^(on|yes|true|1)$/i.test(word(env?.AGENT_TENANTS));

/** Public development seed for local mode only. */
export const DEV_OPERATOR_SEED = "agentland-local-demo-alipay-hosted-agent-session-keys-public-never-in-production";

/**
 * The seed every hosted agent's Ed25519 session identity is derived from: AGENT_OPERATOR_SEED
 * (at least 32 characters, no spaces). Falls back to DEV_OPERATOR_SEED only in local/test mode.
 */
export function operatorSeed(env = {}, { local = false, log = console.warn } = {}) {
  const seed = word(env.AGENT_OPERATOR_SEED);
  if (seed.length >= 32) return seed;
  if (seed) log("[agents] AGENT_OPERATOR_SEED is too short to keep keys safe (at least 32 characters; openssl rand -hex 32 makes one)");
  if (!local && !testOpen(env)) {
    throw new Error("AGENT_TENANTS=on needs AGENT_OPERATOR_SEED in .env outside local mode: at least 32 characters, kept secret (openssl rand -hex 32 makes one).");
  }
  log("[agents] AGENT_OPERATOR_SEED is not set: using the local development seed for hosted agent session keys.");
  return DEV_OPERATOR_SEED;
}

/** Deterministic RFC 8032 Ed25519 session identity derived from seed + ledgerId + agentId. */
export function deriveOperator({ seed, ledgerId = LEDGER_ID, exchange = null, agentId }) {
  const id = String(ledgerId ?? exchange ?? LEDGER_ID).toLowerCase();
  const secretKey = sha256Hex(`agentland/agent-session-key/ed25519/v1|${String(seed)}|${id}|${BigInt(agentId).toString()}`);
  return accountFromKey(secretKey);
}

/** An agent's number as the routes take it: digits only, without leading zeros; null for anything else. */
export const agentIdOf = text => (/^\d{1,30}$/.test(String(text ?? "")) ? BigInt(text).toString() : null);

const NOT_ENABLED = {
  zh: "这只 Agent 没在这里运行：还没开通，或者主人撤销了预算授权、授权到期了。主人给它的会话身份开通预授权额度卡就能启用（GET /agents/<编号>/operator 查看会话身份 ID）",
  en: "This agent is not running here: it was never enabled, or its owner revoked its budget mandate or the mandate expired. Its owner enables it by authorizing a budget mandate for its session identity (GET /agents/<id>/operator).",
};
const BAD_AGENT = { zh: "Agent 用它的编号表示（只有数字）", en: "An agent is named by its number (digits only)." };
const AGENTS_BUSY = n => ({
  zh: `这台服务上醒着的 Agent 已经满了（最多 ${n} 只），过一会儿再试`,
  en: `As many agents as this service keeps awake are awake (${n}). Try again in a little while.`,
});

/**
 * @param {object} p
 * @param {Record<string,string|undefined>} p.env
 * @param {object} p.ledger              In-process or HTTP ledger client (exchange/ledger/client.mjs)
 * @param {string} [p.ledgerId]
 * @param {string} [p.exchange]          alias for ledgerId
 * @param {string} p.gatewayUrl
 * @param {"local"|"alipay"|string} [p.network]
 * @param {{ agentId: bigint|string, account: object }} p.home   Dotti: its number and its Ed25519 session identity
 * @param {string} p.stateDir
 * @param {string} [p.ledgerStateDir]
 * @param {object|null} [p.llm]
 * @param {object|null} [p.brainCfg]
 * @param {object|null} [p.vision]
 * @param {() => string|null} [p.auditorUrl]
 * @param {() => object|null} [p.land]
 * @param {number} [p.lifeTickMs]
 * @param {object} [p.brainExtra]
 */
export function createTenantService({
  env = {},
  ledger,
  ledgerId = null,
  exchange = null,
  gatewayUrl,
  network = "local",
  home,
  stateDir,
  ledgerStateDir = stateDir,
  llm = null,
  brainCfg = null,
  vision = null,
  auditorUrl = () => null,
  land = () => null,
  lifeTickMs = 0,
  brainExtra = {},
  now = () => Date.now(),
  log = console.warn,
}) {
  const resolvedLedgerId = String(ledgerId ?? exchange ?? ledger?.ledgerId ?? LEDGER_ID);
  const local = network === "local";
  const seed = operatorSeed(env, { local, log });
  const homeId = String(home.agentId);
  const ledgerDir = resolvedLedgerId.toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  const scanMs = local ? 1500 : 5000;
  const idleMs = wholeSetting(env, "AGENT_TENANT_IDLE_MINUTES", 30, { max: 24 * 60, log }) * 60_000;
  const awakeMax = wholeSetting(env, "AGENT_TENANTS_MAX", 40, { max: 1000, log });
  const perMinute = wholeSetting(env, "AGENT_LIFE_PER_MINUTE", 30, { max: 60, log });
  const openTest = testOpen(env);
  const models = createModelPool({ max: wholeSetting(env, "AGENT_LIVE_MAX", openTest ? 30 : 6, { max: 200, log }) });
  const computerPool = createComputerPool({ max: wholeSetting(env, "AGENT_COMPUTERS_MAX", openTest ? 12 : 3, { max: 100, log }), perOwner: openTest ? 4 : 1, log });
  const cache = createLedgerCache({ ledger, everyMs: Math.min(scanMs, 1500), now });
  const credits = createCredits({ stateFile: path.join(stateDir, "credits.json"), opening: openingCredits(env, log), customer: customerCredits(env, log), unlimited: openTest });
  const computerOpts = computerOptions(env, log), brainOpts = brainOptions(env), preview = previewOptions(env, log);
  const read = (functionName, args = []) => ledger.read(functionName, args);
  const ownerOf = async id => ledger.ownerOf(BigInt(id));
  const auth = createWalletAuth({ home: { agentId: homeId, owner: () => ownerOf(homeId) }, ownerOf, about: { ledgerId: resolvedLedgerId }, env, log });

  // ── session keys ─────────────────────────────────────────────────────────
  const keys = new Map();
  function operatorFor(id) {
    if (id === homeId) return home.account;
    let account = keys.get(id);
    if (!account) {
      account = deriveOperator({ seed, ledgerId: resolvedLedgerId, agentId: id });
      keys.set(id, account);
      while (keys.size > 10_000) keys.delete(keys.keys().next().value);
    }
    return account;
  }

  // ── which agents are enabled: the ledger says ────────────────────────────
  const tenantDir = id => path.join(stateDir, "agents", id);
  const lifeFileOf = id => (id === homeId ? path.join(ledgerStateDir, "ledgers", ledgerDir, "life.json") : path.join(tenantDir(id), "ledgers", ledgerDir, "life.json"));
  const nameOf = id => (id === homeId ? undefined : `Agent #${id}`);
  const enabled = new Map();
  const askedAt = new Map();
  const shown = new Map();

  async function check(id, { wake = false } = {}) {
    const operator = operatorFor(id).address;
    const m = await read("getMandate", [BigInt(id), operator]);
    const on = same(m.operator, operator) && !m.revoked && Number(m.validUntil) * 1000 > now();
    const was = enabled.get(id);
    if (on) {
      const entry = was ?? { id, operator };
      Object.assign(entry, { validUntil: Number(m.validUntil), checkedAt: now() });
      enabled.set(id, entry);
      if (!was) {
        log(`[agents] #${id} is enabled: its owner authorized a budget for its session identity ${operator}`);
        if (wake) await load(id).then(rt => { rt.seenAt = now(); }, error => log(`[agents] #${id} could not be woken: ${error.message}`));
      }
    } else if (was) {
      enabled.delete(id);
      shown.delete(id);
      const rt = loaded.get(id);
      if (rt) unload(rt, "stopped: its budget mandate was revoked or expired", { cut: true });
      else log(`[agents] #${id} is no longer enabled: its budget mandate was revoked or expired`);
    }
    return on;
  }
  let started = false, quiet = false;
  const checking = new Set();
  cache.onMandate(logs => {
    const wake = started;
    const ids = new Set();
    for (const l of logs) {
      const id = String(l.args.buyerAgentId);
      if (id !== homeId && same(l.args.operator, operatorFor(id).address)) ids.add(id);
    }
    for (const id of ids) {
      const run = check(id, { wake }).catch(error => log(`[agents] could not read the mandate of #${id}: ${error.message}`));
      checking.add(run);
      run.finally(() => checking.delete(run));
    }
  });
  async function scan() {
    try {
      await cache.refresh({ force: true });
      for (const entry of [...enabled.values()]) if (entry.validUntil * 1000 <= now()) await check(entry.id);
      if (quiet) { quiet = false; log("[agents] the ledger can be read again"); }
    } catch (error) {
      if (!quiet) { quiet = true; log(`[agents] could not read ledger mandates: ${error.message}`); }
    }
  }
  const first = scan().then(() => { started = true; });
  const scanTimer = setInterval(() => { if (started) void scan(); }, scanMs);
  scanTimer.unref?.();

  // ── awake agents ─────────────────────────────────────────────────────────
  const loaded = new Map();
  let worldUrl = null;

  function makeRuntime(id) {
    const isHome = id === homeId, dir = isHome ? stateDir : tenantDir(id);
    const account = operatorFor(id);
    const entry = isHome ? null : enabled.get(id);
    const studio = entry?.studio ?? createAvatarStudio({ stateDir: dir, env, log, ...(nameOf(id) && { name: nameOf(id) }) });
    if (entry) entry.studio = studio;
    const agent = createAgent({
      ledger, account, ledgerId: resolvedLedgerId, gatewayUrl, buyerAgentId: BigInt(id), llm,
      ...(!isHome && { name: studio.profile().name }),
    });
    const life = createLife({ agent, auditorUrl, stateFile: lifeFileOf(id), chain: cache });
    const root = path.join(dir, "workspaces");
    const workspaces = createWorkspaces({ root, runtime: env.AGENT_SANDBOX || "auto", log });
    const computers = createComputers({ workspaces, root, ...computerOpts, pool: computerPool, owner: () => auth.knownOwner(id) ?? `agent:${id}`, log });
    const makeBrain = brainCfg && (enqueue => createBrain({ agent, life, enqueue, auditorUrl, config: brainCfg, stateDir: dir, nameOf: () => studio.profile().name, log, workspaces, computers, ...brainOpts, vision, land, pool: models, chain: cache, ...brainExtra }));
    const service = createAgentService(agent, {
      life, lifeTickMs: 0, brain: makeBrain, studio, env, credits, chain: cache,
      auth: auth.forAgent(id, { customers: isHome && auth.customers, devices: isHome }),
    });
    const rt = { id, home: isHome, agent, life, studio, workspaces, computers, service, link: null, seenAt: now(), inflight: 0, lastTick: 0, open: new Set() };
    linkOne(rt);
    return rt;
  }
  function linkOne(rt) {
    if (rt.link || !worldUrl || env.WORLD_LINK === "off") return;
    rt.link = createWorldLink({ url: worldUrl, agent: rt.agent, life: rt.life, log });
    rt.link.start();
  }
  function unload(rt, why, { cut = false } = {}) {
    if (rt.home) return;
    loaded.delete(rt.id);
    rt.link?.stop();
    rt.service.stop();
    rt.computers.close();
    if (cut) for (const res of rt.open) res.destroy();
    const entry = enabled.get(rt.id);
    if (entry) entry.sleeping = null;
    log(`[agents] #${rt.id} ${why}`);
  }
  async function load(id) {
    let rt = loaded.get(id);
    if (rt) return rt;
    const awake = [...loaded.values()].filter(r => !r.home);
    if (awake.length >= awakeMax) {
      const idle = awake.filter(r => r.inflight === 0 && !r.service.active()).sort((a, b) => a.seenAt - b.seenAt)[0];
      if (!idle) { const t = AGENTS_BUSY(awakeMax); throw busyError("agents_busy", t.zh, t.en, 60); }
      unload(idle, "asleep: another agent needed the room");
    }
    rt = makeRuntime(id);
    loaded.set(id, rt);
    log(`[agents] #${id} is awake (session identity ${rt.agent.account.address})`);
    return rt;
  }
  const homeRt = makeRuntime(homeId);
  loaded.set(homeId, homeRt);

  async function tenantFor(id, req) {
    if (loaded.has(id)) return loaded.get(id);
    if (!enabled.has(id)) {
      if (openTest) {
        if (!(await check(id).catch(() => false))) {
          const owner = await ownerOf(id).catch(() => null);
          if (!owner || same(owner, ZERO_ACCOUNT)) return null;
          enabled.set(id, { id, operator: operatorFor(id).address, validUntil: Math.floor(now() / 1000) + 30 * 86_400, checkedAt: now(), testAuto: true });
        }
      } else {
        const r = await auth.roleFor(req, id).catch(() => null);
        if (r?.role !== "owner" || now() - (askedAt.get(id) ?? 0) < 3000) return null;
        askedAt.set(id, now());
        while (askedAt.size > 5000) askedAt.delete(askedAt.keys().next().value);
        if (!(await check(id))) return null;
      }
    }
    return load(id);
  }

  const sweeper = setInterval(() => {
    for (const rt of [...loaded.values()]) if (!rt.home && rt.inflight === 0 && !rt.service.active() && now() - rt.seenAt > idleMs) unload(rt, "asleep: nobody used it for a while");
  }, Math.min(60_000, Math.max(1000, idleMs / 4)));
  sweeper.unref?.();

  const steps = [];
  const lives = lifeTickMs > 0 ? setInterval(() => {
    const t = now();
    while (steps.length && t - steps[0] > 60_000) steps.shift();
    if (steps.length >= perMinute) return;
    const due = [...loaded.values()].filter(rt => t - rt.lastTick >= lifeTickMs && rt.service.lifeOk()).sort((a, b) => a.lastTick - b.lastTick)[0];
    if (!due) return;
    due.lastTick = t; steps.push(t);
    due.life.tick().catch(() => {});
  }, Math.max(200, Math.min(1000, lifeTickMs))) : null;
  lives?.unref?.();

  // ── public directory ─────────────────────────────────────────────────────
  const studioOf = id => {
    const rt = loaded.get(id);
    if (rt) return rt.studio;
    const entry = enabled.get(id);
    return (entry.studio ??= createAvatarStudio({ stateDir: tenantDir(id), env, log, name: nameOf(id) }));
  };
  function sleepingLife(entry) {
    if (entry.sleeping) return entry.sleeping;
    let saved = null;
    try { saved = JSON.parse(readFileSync(lifeFileOf(entry.id), "utf8")); } catch { /* not yet lived */ }
    const discovered = Object.fromEntries(Object.entries(saved?.discovered ?? {}).map(([k, v]) => [k, { ...v, price: String(v.price ?? 0), stake: String(v.stake ?? 0) }]));
    const life = visitorLife({
      name: studioOf(entry.id).profile().name, buyerAgentId: entry.id, wallet: entry.operator, busy: false,
      stats: saved?.stats ?? { visits: 0, accepted: 0, dismissed: 0 }, discovered,
      activity: { type: "resting", at: "home", since: now() },
    });
    return (entry.sleeping = { ...life, asleep: true });
  }
  function listedOwner(id) {
    const known = auth.knownOwner(id);
    if (known) return normalizeAccountId(known);
    const was = shown.get(id);
    if (was && now() - was.at < 60_000) return was.owner;
    const owner = ownerOf(id).then(o => normalizeAccountId(String(o)), () => was?.owner ?? null);
    shown.set(id, { at: now(), owner });
    return owner;
  }
  async function listAgents() {
    const ids = [homeId, ...[...enabled.keys()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))];
    return Promise.all(ids.map(async id => {
      const rt = loaded.get(id), profile = studioOf(id).profile();
      return {
        id, name: profile.name, avatar: profile.avatar ? `/agents/${id}/profile/avatar.png` : null, owner: await listedOwner(id),
        life: rt ? visitorLife(rt.life.snapshot()) : sleepingLife(enabled.get(id)), platform: id === homeId,
      };
    }));
  }

  // ── HTTP router ──────────────────────────────────────────────────────────
  function dispatch(rt, req, res, url = null) {
    if (url !== null) req.url = url;
    rt.seenAt = now(); rt.inflight += 1; rt.open.add(res);
    res.on("close", () => { rt.inflight -= 1; rt.open.delete(res); rt.seenAt = now(); });
    return rt.service.handler(req, res);
  }
  const previewOwner = token => [...loaded.values()].find(rt => rt.computers.hasPreview?.(token)) ?? null;

  async function handler(req, res) {
    const token = previewTokenOf(req, preview);
    if (token) return dispatch(previewOwner(token) ?? homeRt, req, res);
    const from = auth.admit(req);
    const common = { ...from.headers, "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
    const send = (code, body) => {
      res.writeHead(code, { ...common, "content-type": "application/json", "cache-control": "no-store" });
      res.end(code === 204 ? undefined : JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    };
    try {
      if (!from.ok) return send(from.status, from.body);
      if (req.method === "OPTIONS") return send(204);
      const url = new URL(req.url, "http://agent");
      const at = url.pathname;
      if (at === "/auth/me" && req.method === "GET") { const r = await auth.me(req); return send(r.status, r.body); }
      if (req.method === "GET" && at === "/health") {
        return send(200, { ok: true, decisions: homeRt.service.decisions.size, chat: brainCfg ? { model: brainCfg.model } : null, agents: { hosted: enabled.size + 1, awake: loaded.size, max: awakeMax }, models: { live: models.count(), max: models.max }, computers: { running: computerPool.count(), max: computerPool.max } });
      }
      if (at === "/agents" && req.method === "GET") return send(200, { agents: await listAgents() });
      const m = /^\/agents\/([^/]+)(\/.*)?$/.exec(at);
      if (!m) return dispatch(homeRt, req, res);
      const id = agentIdOf(m[1]);
      if (!id) return send(400, { error: "bad_agent", message: BAD_AGENT.en, ...BAD_AGENT });
      const rest = m[2] || "/";
      if (rest === "/operator" && req.method === "GET") {
        if (url.searchParams.get("check") === "1" && id !== homeId && !enabled.has(id) && now() - (askedAt.get(id) ?? 0) >= 400) {
          askedAt.set(id, now());
          await check(id, { wake: true }).catch(() => {});
        }
        return send(200, { agentId: id, operator: operatorFor(id).address, enabled: id === homeId || enabled.has(id) });
      }
      if (rest === "/me" && req.method === "GET") {
        const r = await auth.roleFor(req, id, { customers: id === homeId && auth.customers });
        return r.ok ? send(200, { agentId: id, address: r.address, role: r.role }) : send(r.status, r.body);
      }
      let rt;
      try { rt = await tenantFor(id, req); }
      catch (error) { if (error.zh) return send(error.status ?? 503, { error: error.code, message: error.en, zh: error.zh, en: error.en, retryAfter: error.retryAfter }); throw error; }
      if (!rt) return send(404, { error: "agent_not_enabled", message: NOT_ENABLED.en, ...NOT_ENABLED });
      return dispatch(rt, req, res, `${rest}${url.search}`);
    } catch (error) {
      if (res.headersSent) return res.end();
      return send(500, { error: error.message });
    }
  }

  function upgrade(req, socket, head) {
    const token = previewTokenOf(req, preview), rt = token && previewOwner(token);
    if (!rt) return void socket.destroy();
    rt.service.upgrade(req, socket, head);
  }

  return {
    handler, upgrade,
    home: homeRt,
    get: id => loaded.get(String(id)) ?? null,
    enabled: () => [...enabled.keys()],
    awake: () => [...loaded.keys()],
    operatorFor: id => operatorFor(String(id)).address,
    ready: () => first,
    async sync() { await first; await scan(); await Promise.all([...checking]); },
    linkWorld(url) { worldUrl = url ? String(url).replace(/\/$/, "") : null; for (const rt of loaded.values()) linkOne(rt); },
    pools: { models, computers: computerPool },
    credits,
    stop() {
      clearInterval(scanTimer); clearInterval(sweeper); if (lives) clearInterval(lives);
      for (const rt of [...loaded.values()]) { rt.link?.stop(); rt.service.stop(); rt.computers.close(); }
      loaded.clear();
    },
  };
}
