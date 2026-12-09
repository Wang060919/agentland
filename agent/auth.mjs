// Who may use the agent service. It can spend the owner's Alipay pre-auth budget, answers for the
// owner, and holds their conversation and files, so three things are checked:
//
//   1. Where the request comes from (Origin + Host allowlist).
//   2. Who is asking. The owner signs a one-time Ed25519 challenge. The owner is whoever holds the
//      agent's identity in the ledger, re-verified while the session lasts.
//   3. What they carry. Signing in issues a random Bearer token whose SHA-256 hash is kept in memory.
//
// Any other signed-in account may chat as a customer (bounded by agent/credits.mjs; disabled when
// AGENT_CUSTOMERS=off).
//
// Settings (.env): AGENT_WEB_ORIGINS  more pages that may use the service, comma-separated
//                  AGENT_CUSTOMERS    off = only the owner can sign in
//                  AGENT_HOSTS        host names this service is reached by, when not localhost
//                  AGENT_DEVICE_KEY   lets a camera or board send events without signing in (24+ chars)
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isAccountId, isSignature, normalizeAccountId, verifyMessage } from "../exchange/ledger/crypto.mjs";
import { signInMessage } from "./sign-in.mjs";

const PAGES = ["localhost", "127.0.0.1", "[::1]"].flatMap(host => [5180, 5181].map(port => `http://${host}:${port}`));
const THIS_MACHINE = ["localhost", "127.0.0.1", "[::1]"];
const CHALLENGE_MS = 2 * 60_000, MAX_CHALLENGES = 500;
const MAX_OWNER_SESSIONS = 20, MAX_CUSTOMER_SESSIONS = 200;
const MAX_WALLET_SESSIONS = 2000;
const OWNER_FRESH_MS = 15_000, OWNER_STALE_MS = 5 * 60_000;

const sha256 = text => createHash("sha256").update(text).digest();
const list = value => String(value ?? "").split(",").map(s => s.trim()).filter(Boolean);
const refuse = (status, error, hint) => ({ ok: false, status, body: { error, ...(hint && { hint }) } });

function createGate({ about, env, sessionMs, now, log }) {
  const origins = new Set(PAGES);
  for (const value of list(env.AGENT_WEB_ORIGINS)) {
    let origin = null;
    try { origin = new URL(value).origin; } catch { /* reported below */ }
    if (origin && origin !== "null") origins.add(origin);
    else log(`[auth] AGENT_WEB_ORIGINS: "${value}" is not an address like https://app.example.com, so it is ignored`);
  }
  const hosts = new Set([...THIS_MACHINE, ...list(env.AGENT_HOSTS).map(h => h.toLowerCase())]);
  const deviceKey = String(env.AGENT_DEVICE_KEY ?? "").trim();
  const deviceOk = /^[A-Za-z0-9_.~+/=-]{24,200}$/.test(deviceKey);
  if (deviceKey && !deviceOk) log("[auth] AGENT_DEVICE_KEY is not used: it needs 24 to 200 letters, digits or _ . ~ + / = - and no spaces (openssl rand -hex 24 makes one)");
  const deviceHash = deviceOk ? sha256(deviceKey) : null;
  const customers = !/^(off|no|false|0)$/i.test(String(env.AGENT_CUSTOMERS ?? "").trim().split(/\s/)[0]);

  const ledgerId = String(about.ledgerId ?? about.exchange ?? "agentland-alipay-v1").toLowerCase();
  const normalizedAbout = { ...about, ledgerId, exchange: ledgerId };

  const challenges = new Map();
  const sessions = new Map();
  const bearer = req => /^Bearer ([A-Za-z0-9_.~+/=-]{16,200})$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? null;
  const keyOf = token => sha256(token).toString("hex");
  const siteOf = req => req.headers.origin ?? `http://${req.headers.host}`;

  return {
    customers,
    pages: () => [...origins],
    admit(req) {
      const host = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.exec(String(req.headers.host ?? ""))?.[1].toLowerCase();
      if (!host || !hosts.has(host)) return { ...refuse(403, "host_not_allowed", "this service is not reached by that name; the operator can add it to AGENT_HOSTS"), headers: {} };
      const origin = req.headers.origin;
      if (origin === undefined) return { ok: true, headers: { vary: "Origin" } };
      if (!origins.has(origin)) return { ...refuse(403, "origin_not_allowed", "this site may not use the agent service; the operator can add it to AGENT_WEB_ORIGINS"), headers: { vary: "Origin" } };
      return { ok: true, headers: { vary: "Origin", "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, authorization", "access-control-allow-methods": "GET, POST", "access-control-max-age": "600" } };
    },

    challenge(req, { address } = {}, named = {}) {
      if (!isAccountId(address)) return refuse(400, "invalid_address");
      for (const [nonce, c] of challenges) if (c.until < now()) challenges.delete(nonce);
      while (challenges.size >= MAX_CHALLENGES) challenges.delete(challenges.keys().next().value);
      const nonce = randomBytes(16).toString("hex");
      const asked = {
        site: siteOf(req),
        address: normalizeAccountId(address),
        ...normalizedAbout,
        ...named,
        nonce,
        issuedAt: new Date(now()).toISOString(),
        expiresAt: new Date(now() + CHALLENGE_MS).toISOString(),
      };
      challenges.set(nonce, { asked, until: now() + CHALLENGE_MS });
      const { site, ...rest } = asked;
      return { ok: true, status: 200, body: rest };
    },

    async verify(req, { address, nonce, signature } = {}) {
      const c = challenges.get(String(nonce));
      challenges.delete(String(nonce));
      if (!c || c.until < now() || c.asked.site !== siteOf(req) || c.asked.address !== String(address ?? "").trim().toLowerCase()) {
        return refuse(401, "challenge_expired", "ask for a new challenge");
      }
      const signed = isSignature(signature) && verifyMessage({ address: c.asked.address, message: signInMessage(c.asked), signature });
      if (!signed) return refuse(401, "bad_signature");
      return { ok: true, asked: c.asked };
    },

    open(address, role, max) {
      for (const [key, s] of sessions) if (s.expires < now()) sessions.delete(key);
      const kept = [...sessions].filter(([, s]) => s.role === role);
      for (const [key] of kept.slice(0, Math.max(0, kept.length - max + 1))) sessions.delete(key);
      const token = randomBytes(32).toString("base64url"), expires = now() + sessionMs;
      sessions.set(keyOf(token), { address: normalizeAccountId(address), role, expires });
      return { token, expires };
    },

    sessionOf(req) {
      const token = bearer(req), key = token && keyOf(token), session = key && sessions.get(key);
      if (!session || session.expires < now()) {
        if (key) sessions.delete(key);
        return null;
      }
      return { key, session };
    },
    drop: key => sessions.delete(key),

    logout(req) {
      const token = bearer(req);
      if (token) sessions.delete(keyOf(token));
      return { ok: true, status: 200, body: { ok: true } };
    },

    isDevice(req) {
      const token = bearer(req);
      return !!deviceHash && !!token && timingSafeEqual(sha256(token), deviceHash);
    },
  };
}

function ownerCache(read, now) {
  const known = new Map();
  async function fresh(key) {
    const owner = String(await read(key)).trim().toLowerCase();
    known.delete(key);
    known.set(key, { owner, at: now() });
    while (known.size > 5000) known.delete(known.keys().next().value);
    return owner;
  }
  async function current(key) {
    const k = known.get(key);
    if (k && now() - k.at < OWNER_FRESH_MS) return k.owner;
    try { return await fresh(key); }
    catch (error) { if (!k || now() - k.at > OWNER_STALE_MS) throw error; return k.owner; }
  }
  return { current, fresh, last: key => known.get(key)?.owner ?? null };
}

/**
 * Sign-in for one agent: whoever holds its identity is the owner, any other account a customer.
 */
export function createOwnerAuth({ owner, about, env = {}, sessionMs = 12 * 3600_000, now = () => Date.now(), log = console.warn }) {
  const gate = createGate({ about, env, sessionMs, now, log });
  const owners = ownerCache(() => owner(), now);
  const currentOwner = () => owners.current("agent");
  const readOwner = () => owners.fresh("agent");

  return {
    pages: gate.pages,
    admit: gate.admit,
    challenge: (req, body) => gate.challenge(req, body),
    async login(req, body = {}) {
      const v = await gate.verify(req, body);
      if (!v.ok) return v;
      let real;
      try { real = await readOwner(); } catch { return refuse(503, "owner_unknown", "the ledger cannot be read right now, so the owner cannot be checked"); }
      const role = real === v.asked.address.toLowerCase() ? "owner" : "customer";
      if (role === "customer" && !gate.customers) {
        return { ok: false, status: 403, body: { error: "not_the_owner", owner: isAccountId(real) ? normalizeAccountId(real) : real, hint: "only the agent's owner can sign in here" } };
      }
      const { token, expires } = gate.open(v.asked.address, role, role === "owner" ? MAX_OWNER_SESSIONS : MAX_CUSTOMER_SESSIONS);
      return { ok: true, status: 200, body: { token, address: v.asked.address, role, expiresAt: new Date(expires).toISOString() } };
    },
    logout: gate.logout,
    async authorize(req) {
      const found = gate.sessionOf(req);
      if (!found) return refuse(401, "sign_in_required", "sign in with your account");
      const { key, session } = found;
      if (session.role === "customer") return { ok: true, role: "customer", address: session.address, expiresAt: new Date(session.expires).toISOString() };
      let real;
      try { real = await currentOwner(); } catch { return refuse(503, "owner_unknown", "the ledger cannot be read right now, so the owner cannot be checked"); }
      if (real !== session.address) {
        gate.drop(key);
        return refuse(401, "sign_in_required", "this account no longer owns the agent");
      }
      return { ok: true, role: "owner", address: session.address, expiresAt: new Date(session.expires).toISOString() };
    },
    isDevice: gate.isDevice,
  };
}

/**
 * Sign-in for a multi-tenant service hosting many agents (agent/tenants.mjs).
 */
export function createWalletAuth({ home, ownerOf, about, env = {}, sessionMs = 12 * 3600_000, now = () => Date.now(), log = console.warn }) {
  const homeId = String(home.agentId);
  const gate = createGate({ about: { ...about, agentId: homeId }, env, sessionMs, now, log });
  const owners = ownerCache(id => (id === homeId ? home.owner() : ownerOf(id)), now);
  const signedIn = session => ({ address: session.address, expiresAt: new Date(session.expires).toISOString() });

  async function roleFor(req, agentId, { customers = false } = {}) {
    const found = gate.sessionOf(req);
    if (!found) return refuse(401, "sign_in_required", "sign in with your account");
    let real;
    try { real = await owners.current(String(agentId)); } catch { return refuse(503, "owner_unknown", "the ledger cannot be read right now, so the owner cannot be checked"); }
    const role = real === found.session.address ? "owner" : customers ? "customer" : null;
    return { ok: true, role, ...signedIn(found.session) };
  }

  function forAgent(agentId, { customers = false, devices = false } = {}) {
    const id = String(agentId);
    return {
      agentId: id,
      pages: gate.pages,
      admit: gate.admit,
      challenge: (req, body) => api.challenge(req, body),
      login: (req, body) => api.login(req, body),
      logout: gate.logout,
      async authorize(req) {
        const r = await roleFor(req, id, { customers });
        if (!r.ok || r.role) return r;
        return refuse(403, "owner_only", "only this agent's owner can use it");
      },
      isDevice: req => devices && gate.isDevice(req),
    };
  }

  const api = {
    customers: gate.customers,
    pages: gate.pages,
    admit: gate.admit,
    challenge(req, body = {}) {
      const named = body.agentId === undefined || body.agentId === null || body.agentId === "" ? {} : /^\d{1,30}$/.test(String(body.agentId)) ? { agentId: BigInt(body.agentId).toString() } : null;
      if (!named) return refuse(400, "invalid_agent");
      return gate.challenge(req, body, named);
    },
    async login(req, body = {}) {
      const v = await gate.verify(req, body);
      if (!v.ok) return v;
      let real;
      try { real = await owners.fresh(homeId); } catch { return refuse(503, "owner_unknown", "the ledger cannot be read right now, so the owner cannot be checked"); }
      const mine = real === v.asked.address.toLowerCase();
      const { token, expires } = gate.open(v.asked.address, mine ? "owner" : "wallet", mine ? MAX_OWNER_SESSIONS : MAX_WALLET_SESSIONS);
      return { ok: true, status: 200, body: { token, address: v.asked.address, role: mine ? "owner" : gate.customers ? "customer" : null, expiresAt: new Date(expires).toISOString() } };
    },
    logout: gate.logout,
    async me(req) {
      const r = await roleFor(req, homeId, { customers: gate.customers });
      return r.ok ? { ok: true, status: 200, body: { address: r.address, role: r.role, expiresAt: r.expiresAt } } : r;
    },
    roleFor,
    forAgent,
    knownOwner: agentId => owners.last(String(agentId)),
    isDevice: gate.isDevice,
  };
  return api;
}
