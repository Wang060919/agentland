// The pixel office's own service: accounts, linked AgentLand accounts, live presence, and office
// plot rules. The plots and CNY settlements live in the Alipay escrow ledger: this service never
// holds anybody's money or plaintext key.
//
//   GET  /health   /config           which ledger and office plot registry this world uses, and the plot rules
//   POST /register /login /logout    an account: a name, a look, a stretched password (accounts.mjs)
//   GET  /me    POST /me             the signed-in account; change its name, look or locked demo vault
//   POST /wallets/challenge /wallets/link /wallets/unlink     link an AgentLand account by Ed25519 signature (sign-in.mjs)
//   POST /demo-credit                local demo mode only: credit demo CNY settlement funds for a linked account
//   GET  /presence   POST /presence  everybody walking the office, and which agents are at work
//   POST /agents/activity            an agent's own service says what the agent is working on (Ed25519-signed)
//   GET  /directory                  accountId → name and look, for plots owned by an office profile
//
//   WORLD_WEB_ORIGINS   more pages that may use the service, comma-separated (https://app.example.com)
//   WORLD_HOSTS         host names this service is reached by, when not localhost
import http from "node:http";
import { randomBytes } from "node:crypto";
import { CNY_ASSET, isAccountId, isSignature, normalizeAccountId, verifyMessage } from "../exchange/ledger/crypto.mjs";
import { REPORT_SLACK_MS, WORK_KINDS } from "./presence.mjs";
import { linkMessage, workMessage } from "./sign-in.mjs";

const PAGES = ["localhost", "127.0.0.1", "[::1]"].flatMap(host => [5180, 5181].map(port => `http://${host}:${port}`));
const THIS_MACHINE = ["localhost", "127.0.0.1", "[::1]"];
const CHALLENGE_MS = 2 * 60_000, MAX_CHALLENGES = 2000, MAX_BODY = 8 * 1024;
/** How long the ledger's answer about a mandate is cached: a revoked one stops being believed within minutes. */
const MANDATE_YES_MS = 5 * 60_000, MANDATE_NO_MS = 30_000;
const list = value => String(value ?? "").split(",").map(s => s.trim()).filter(Boolean);
const text = value => (typeof value === "bigint" ? value.toString() : value);

/** At most `max` in any `windowMs`, per key. */
function limiter(max, windowMs, now) {
  const hits = new Map();
  return key => {
    const t = now(), kept = (hits.get(key) ?? []).filter(at => t - at < windowMs);
    if (hits.size > 5000) for (const [k, v] of hits) if (!v.some(at => t - at < windowMs)) hits.delete(k);
    if (kept.length >= max) { hits.set(key, kept); return false; }
    kept.push(t);
    hits.set(key, kept);
    return true;
  };
}

/**
 * @param {object} p
 * @param {ReturnType<import("./accounts.mjs").createAccounts>} p.accounts
 * @param {ReturnType<import("./presence.mjs").createPresence>} p.presence
 * @param {{ network: string, ledgerId: string, settleAsset?: string, land: { id: string, rules: object } | null }} p.world
 * @param {((accountId: string) => Promise<object>) | null} [p.demoCredit]   local demo mode only
 * @param {ReturnType<import("./presence.mjs").createWorkBoard> | null} [p.work]   which agents are at work
 * @param {((agent: string, operator: string) => Promise<boolean>) | null} [p.speaksFor]
 */
export function createWorldService({ accounts, presence, world, demoCredit = null, work = null, speaksFor = null, env = {}, now = () => Date.now(), log = console.warn }) {
  const origins = new Set(PAGES);
  for (const value of list(env.WORLD_WEB_ORIGINS)) {
    let origin = null;
    try { origin = new URL(value).origin; } catch { /* reported below */ }
    if (origin && origin !== "null") origins.add(origin);
    else log(`[world] WORLD_WEB_ORIGINS: "${value}" is not an address like https://app.example.com, so it is ignored`);
  }
  const hosts = new Set([...THIS_MACHINE, ...list(env.WORLD_HOSTS).map(h => h.toLowerCase())]);
  const openTest = /^(on|yes|true|1)$/i.test(String(env.WORLD_TEST_OPEN ?? env.AGENT_TEST_OPEN ?? "").trim().split(/\s/)[0]);
  const challenges = new Map(); // nonce → { user, asked, until }
  const mayRegister = limiter(openTest ? 500 : 10, 3600_000, now), mayTry = limiter(openTest ? 500 : 10, 10 * 60_000, now), mayDrip = limiter(openTest ? 120 : 1, 15_000, now);
  const mayKnock = limiter(600, 60_000, now), mayReport = limiter(90, 60_000, now);
  const mandates = new Map(); // "agent|operator" → { ok, until }
  const ledgerId = world.ledgerId;

  async function named(agent, operator) {
    const key = `${agent}|${operator.toLowerCase()}`, known = mandates.get(key);
    if (known && known.until > now()) return known.ok;
    if (mandates.size > 5000) for (const [k, v] of mandates) if (v.until <= now()) mandates.delete(k);
    const ok = !!(await speaksFor(agent, operator));
    mandates.set(key, { ok, until: now() + (ok ? MANDATE_YES_MS : MANDATE_NO_MS) });
    return ok;
  }
  const working = () => (work ? work.list() : []);

  const bearer = req => /^Bearer ([A-Za-z0-9_-]{16,200})$/.exec(String(req.headers.authorization ?? ""))?.[1] ?? null;
  const siteOf = req => req.headers.origin ?? `http://${req.headers.host}`;
  const ipOf = req => req.socket?.remoteAddress ?? "?";

  function admit(req) {
    const host = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.exec(String(req.headers.host ?? ""))?.[1].toLowerCase();
    if (!host || !hosts.has(host)) return { ok: false, status: 403, body: { error: "host_not_allowed", hint: "this service is not reached by that name; the operator can add it to WORLD_HOSTS" }, headers: {} };
    const origin = req.headers.origin;
    if (origin === undefined) return { ok: true, headers: { vary: "Origin" } };
    if (!origins.has(origin)) return { ok: false, status: 403, body: { error: "origin_not_allowed", hint: "this site may not use the world service; the operator can add it to WORLD_WEB_ORIGINS" }, headers: { vary: "Origin" } };
    return { ok: true, headers: { vary: "Origin", "access-control-allow-origin": origin, "access-control-allow-headers": "content-type, authorization", "access-control-allow-methods": "GET, POST", "access-control-max-age": "600" } };
  }

  async function body(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw Object.assign(new Error("too large"), { status: 413, code: "body_too_large" });
      chunks.push(chunk);
    }
    if (!size) return {};
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch { /* refused below */ }
    throw Object.assign(new Error("not JSON"), { status: 400, code: "invalid_json" });
  }

  const config = () => ({
    network: world.network,
    ledgerId,
    exchange: ledgerId,
    settleAsset: world.settleAsset ?? CNY_ASSET,
    land: world.land ? {
      id: world.land.id,
      address: world.land.id,
      rules: Object.fromEntries(Object.entries(world.land.rules).map(([k, v]) => [k, text(v)])),
    } : null,
    demoCredit: !!demoCredit,
    heroes: 8,
  });
  const signedIn = result => ({ status: 200, body: { ...accounts.open(result.user.id), user: accounts.own(result.user) } });
  const refused = r => ({ status: r.status, body: { error: r.error, ...(r.hint && { hint: r.hint }) } });

  async function route(req, url) {
    const method = req.method, at = url.pathname;
    if (method === "GET" && at === "/health") {
      return {
        status: 200,
        body: {
          ok: true,
          service: "agentland-world",
          network: world.network,
          ledgerId,
          land: world.land?.id ?? null,
          accounts: accounts.size,
          here: presence.size,
          working: work?.size ?? 0,
        },
      };
    }
    if (method === "GET" && at === "/config") return { status: 200, body: config() };
    if (method === "GET" && at === "/presence") return { status: 200, body: { people: presence.list(), agents: working() } };
    if (method === "GET" && at === "/directory") return { status: 200, body: { people: accounts.directory() } };

    if (method === "POST" && at === "/register") {
      if (!mayRegister(ipOf(req))) return { status: 429, body: { error: "too_many_tries", hint: "try again later" } };
      const made = await accounts.register(await body(req));
      return made.ok ? signedIn(made) : refused(made);
    }
    if (method === "POST" && at === "/login") {
      const input = await body(req);
      if (!mayTry(`${ipOf(req)}|${String(input.username ?? "").toLowerCase()}`)) return { status: 429, body: { error: "too_many_tries", hint: "try again in a few minutes" } };
      const found = await accounts.login(input);
      return found.ok ? signedIn(found) : refused(found);
    }

    // an agent's own service, about its agent: no account, an Ed25519 signature
    if (method === "POST" && at === "/agents/activity") {
      if (!work || !speaksFor) return { status: 503, body: { error: "no_ledger", hint: "this world cannot check who speaks for an agent" } };
      const { agent, operator, doing = null, at: stamp, signature } = await body(req);
      const id = String(agent ?? ""), key = String(operator ?? "");
      if (!/^(0|[1-9]\d{0,77})$/.test(id) || !isAccountId(key) || !(doing === null || WORK_KINDS.includes(doing)) || !Number.isSafeInteger(stamp) || !isSignature(signature)) {
        return { status: 400, body: { error: "invalid_report" } };
      }
      if (Math.abs(now() - stamp) > REPORT_SLACK_MS) return { status: 400, body: { error: "stale_report", hint: "the clocks of the two services are too far apart" } };
      if (!mayKnock(ipOf(req))) return { status: 429, body: { error: "too_many_reports" } };
      const address = normalizeAccountId(key);
      const signed = verifyMessage({ address, message: workMessage({ ledgerId, agent: id, doing, at: stamp }), signature });
      if (!signed) return { status: 401, body: { error: "bad_signature" } };
      let ok = false;
      try { ok = await named(id, address); } catch (error) { log(`[world] mandate of agent ${id}: ${error?.shortMessage ?? error?.message ?? error}`); return { status: 503, body: { error: "ledger_unavailable" } }; }
      if (!ok) return { status: 403, body: { error: "not_its_operator", hint: "the ledger holds no unrevoked mandate naming this key for this agent" } };
      if (!mayReport(id)) return { status: 429, body: { error: "too_many_reports" } };
      if (!work.put(id, doing, stamp)) return { status: 409, body: { error: "old_report" } };
      return { status: 200, body: { ok: true } };
    }

    // everything below is the signed-in account's own
    const token = bearer(req), user = accounts.who(token);
    if (method === "POST" && at === "/logout") {
      if (user) presence.drop(user.id);
      accounts.close(token);
      return { status: 200, body: { ok: true } };
    }
    const mine = ["/me", "/wallets/challenge", "/wallets/link", "/wallets/unlink", "/demo-credit", "/presence"];
    if (!mine.includes(at) || (method !== "POST" && !(method === "GET" && at === "/me"))) return { status: 404, body: { error: "not_found" } };
    if (!user) return { status: 401, body: { error: "sign_in_required" } };

    if (at === "/me") {
      if (method === "GET") return { status: 200, body: { user: accounts.own(user) } };
      const { name, hero, vault } = await body(req);
      const changed = accounts.update(user.id, { name, hero, vault });
      return changed.ok ? { status: 200, body: { user: accounts.own(changed.user) } } : refused(changed);
    }

    if (at === "/wallets/challenge") {
      const { address } = await body(req);
      if (!isAccountId(address)) return { status: 400, body: { error: "invalid_address" } };
      for (const [nonce, c] of challenges) if (c.until < now()) challenges.delete(nonce);
      while (challenges.size >= MAX_CHALLENGES) challenges.delete(challenges.keys().next().value);
      const nonce = randomBytes(16).toString("hex");
      const asked = {
        site: siteOf(req),
        address: normalizeAccountId(address),
        ledgerId,
        username: user.username,
        nonce,
        issuedAt: new Date(now()).toISOString(),
        expiresAt: new Date(now() + CHALLENGE_MS).toISOString(),
      };
      challenges.set(nonce, { user: user.id, asked, until: now() + CHALLENGE_MS });
      const { site, ...rest } = asked;
      return { status: 200, body: rest };
    }
    if (at === "/wallets/link") {
      const { address, nonce, signature, kind } = await body(req);
      const c = challenges.get(String(nonce));
      challenges.delete(String(nonce));
      if (!c || c.until < now() || c.user !== user.id || c.asked.site !== siteOf(req) || c.asked.address !== String(address ?? "").trim().toLowerCase()) {
        return { status: 401, body: { error: "challenge_expired", hint: "ask for a new challenge" } };
      }
      const signed = isSignature(signature) && verifyMessage({ address: c.asked.address, message: linkMessage(c.asked), signature });
      if (!signed) return { status: 401, body: { error: "bad_signature" } };
      const linked = accounts.link(user.id, c.asked.address, kind);
      return linked.ok ? { status: 200, body: { user: accounts.own(linked.user) } } : refused(linked);
    }
    if (at === "/wallets/unlink") {
      const { address } = await body(req);
      const left = accounts.unlink(user.id, address);
      return left.ok ? { status: 200, body: { user: accounts.own(left.user) } } : refused(left);
    }

    if (at === "/demo-credit") {
      if (!demoCredit) return { status: 404, body: { error: "no_demo_credit", hint: "only local demo mode hands out test CNY" } };
      const { address } = await body(req);
      const wallet = String(address ?? "").trim().toLowerCase();
      if (!isAccountId(wallet) || !user.wallets.some(w => w.address === wallet)) {
        return { status: 403, body: { error: "not_your_wallet", hint: "link this account to your profile first" } };
      }
      if (!mayDrip(user.id)) return { status: 429, body: { error: "too_many_tries", hint: "wait a few seconds" } };
      try { return { status: 200, body: { ok: true, ...(await demoCredit(wallet)) } }; }
      catch (error) { log(`[world] demoCredit: ${error?.shortMessage ?? error?.message ?? error}`); return { status: 503, body: { error: "demo_credit_failed", hint: "the ledger did not answer" } }; }
    }

    // POST /presence
    const where = await body(req);
    if (!presence.put(user, where)) return { status: 400, body: { error: "invalid_place" } };
    return { status: 200, body: { people: presence.list(user.id), agents: working() } };
  }

  async function handler(req, res) {
    const gate = admit(req);
    const send = (status, data) => {
      const out = data === undefined ? "" : JSON.stringify(data);
      res.writeHead(status, { ...gate.headers, "cache-control": "no-store", ...(out && { "content-type": "application/json; charset=utf-8" }) });
      res.end(out);
    };
    if (!gate.ok) return send(gate.status, gate.body);
    if (req.method === "OPTIONS") return send(204);
    try {
      const answer = await route(req, new URL(req.url ?? "/", "http://world.local"));
      send(answer.status, answer.body);
    } catch (error) {
      if (error?.status) return send(error.status, { error: error.code });
      log(`[world] ${req.method} ${req.url}: ${error?.stack ?? error}`);
      send(500, { error: "internal_error" });
    }
  }

  return { handler, config };
}

export function listen(handler, port, host = "127.0.0.1") {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, host, () => resolve(server)); });
}
