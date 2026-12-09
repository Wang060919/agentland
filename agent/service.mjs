// HTTP front for the agent. Only our own pages may call it, and everything except the routes marked
// "public" needs the owner to be signed in (agent/auth.mjs). A new route is closed unless it is added to them.
//   POST /auth/challenge   { address }                    public: a one-time number to sign
//   POST /auth/login       { address, nonce, signature }  public → { token }, then "authorization: Bearer <token>"
//   GET  /auth/me · POST /auth/logout
//   GET  /health           public
//   GET  /profile | /profile/avatar.png   public: the owner-defined name and look (agent/avatar.mjs)
//   GET  /life             Dotti's life in the town. Public: where it is and which shops it knows.
//                          Signed in: also what it is doing, its diary and its suggestions
//   POST /tasks            { task }  → { id }   (runs in the background, one task at a time)
//   POST /events           { type: "motion", exercise?, reps?, lang? }  a camera or board starts a purchase;
//                          a device can use AGENT_DEVICE_KEY as its Bearer token instead of signing in
//   GET  /decisions        latest decisions (newest first)
//   GET  /decisions/:id    one decision with live progress
//   POST /suggestions/:id/accept | /dismiss     the owner answers a suggestion
//   GET  /credits          model credits left (not the ledger budget). A new owner starts at 100; customers
//                          share a small daily total (agent/credits.mjs)
//   POST /credits/alipay/claim  { outTradeNo }  owner verifies a paid Alipay credits trade with gateway and claims credits idempotently
//   POST /chat             { session, text, files?, page?, client? }   the owner talks to Dotti (agent/brain.mjs)
//                          one credit per turn that actually starts; 402 credits_exhausted when none remain
//                          files: agent/attachments.mjs · page: where they are on the site · client: which tab
//   GET  /chat/events      ?session=&from=             event stream: replay, { type: "ready" }, then live
//   POST /chat/answer      { session, id, allow, result? }   approve / decline / wallet action done
//   POST /chat/stop | /chat/reset   { session }
//   GET  /artifacts/:orderId/:name   a file a hosted agent delivered for one of the owner's orders
//   /work/… · /computer/…  the conversation's files and the agent's computer, for the workbench (agent/workbench.mjs)
//   p-<token>.<preview host>  a web app the agent's computer serves, at an address of its own (same file)
//   POST /profile          { name?, avatar? }      save (avatar: keyed PNG data URL, or null to reset)
//   POST /profile/stylize  { image }               photo → mascot on a green screen (image model)
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseAttachments } from "./attachments.mjs";
import { createOwnerAuth } from "./auth.mjs";
import { createBooks } from "./books.mjs";
import { accountId, createCredits, customerCredits, openingCredits, testOpen } from "./credits.mjs";
import { eventToTask } from "./events.mjs";
import { BUSY_TEXT } from "./pools.mjs";
import { createWorkbench, previewOptions } from "./workbench.mjs";
import { isConversationId } from "./workspace.mjs";

const CHAT_BODY_LIMIT = 17_000_000; // 12 MB of attachments, as base64 inside JSON
const PHOTO_BODY_LIMIT = 12_000_000; // an 8 MB photo or look, as base64 inside JSON
const BODY_LIMIT = 64_000;
/** A customer's message is a question about the shop: short, without files, and only a few are answered at once. */
const CUSTOMER_TEXT = 1000, CUSTOMERS_AT_ONCE = 2;
const isCustomerSession = id => /^c[0-9a-f]{40}$/.test(String(id));
/** Open to anybody on one of our pages. /life is too, but a visitor gets less of it. */
const PUBLIC = new Set(["/health", "/profile", "/profile/avatar.png", "/life"]);

const DOING = { resting: { zh: "在休息", en: "Resting" }, thinking: { zh: "在想事情", en: "Thinking" }, looking: { zh: "在逛店", en: "Visiting a shop" }, working: { zh: "在办事", en: "Working" }, walking: { zh: "在路上", en: "On its way" } };
/** What a visitor may see of the agent's life: enough to draw the town, nothing the owner asked for or was told. */
export const visitorLife = ({ name, buyerAgentId, wallet, activity, busy, stats, discovered }) => ({
  name, buyerAgentId, wallet, busy, stats, discovered, visitor: true,
  // the kind of work it is on (code, browse, test …) is for everybody to see; what exactly, only for its owner
  activity: { type: activity.type, at: activity.at, since: activity.since, line: DOING[activity.type] ?? DOING.thinking, ...(activity.doing && { doing: activity.doing }),
    // that it talks with a shop, everybody sees; what was said, only its owner
    ...(activity.talk && { talk: { shop: activity.talk.shop, answered: !!activity.talk.a } }) },
  suggestions: [], history: [], diary: [],
});

/**
 * The body as text, or null when it is larger than `limit`. A body that is too large is still read to its end
 * (and thrown away): answering with the rest unread would leave it on the kept-alive connection, and whatever
 * the browser sends next on it would hang. One that just keeps coming is cut off.
 */
export async function readLimited(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
    else if (size > limit * 10) { req.destroy(); return null; }
  }
  return size > limit ? null : Buffer.concat(chunks).toString("utf8");
}

/**
 * @param {object} [opts]
 * @param {(enqueue) => object} [opts.brain]  factory for the conversational agent; it receives the
 *        wallet queue so chat purchases never race tasks or the life loop for a nonce
 * @param {Record<string, string|undefined>} [opts.env]  settings for agent/auth.mjs
 * @param {object} [opts.auth]  tests may pass their own; there is no way to run without one. A service hosting many
 *        agents passes the view of its sign-in for this one (agent/auth.mjs createWalletAuth().forAgent)
 * @param {object} [opts.chain]  agent/ledger-cache.mjs, shared by every agent of a service that hosts many
 */
export function createAgentService(agent, { maxDecisions = 50, life = null, lifeTickMs = 0, brain: makeBrain = null, studio = null, env = {}, auth = null, recheckMs = 20_000, credits = null, creditsFile = null, chain = null } = {}) {
  const books = createBooks({ agent, chain });
  const openTest = testOpen(env);
  credits ??= createCredits({ stateFile: creditsFile, opening: openingCredits(env), customer: customerCredits(env), unlimited: openTest });
  auth ??= createOwnerAuth({ owner: () => books.owner(), about: { agentId: String(agent.buyerAgentId), ledgerId: String(agent.ledgerId ?? agent.exchange) }, env });
  const decisions = new Map();
  let queue = Promise.resolve();
  let pending = 0; // jobs using the session wallet; the life loop pauses while > 0
  let seq = 0;
  /** Everything that signs with the session wallet goes through one queue (nonces must not race). */
  const enqueue = fn => {
    pending += 1;
    const run = queue.then(fn);
    queue = run.catch(() => {}).finally(() => { pending -= 1; });
    return run;
  };
  let timer = null;
  const brain = makeBrain ? makeBrain(enqueue) : null;
  brain?.attach?.({ studio });
  const bench = createWorkbench({ brain, auth, preview: previewOptions(env), recheckMs });
  // Dotti wanders on its own only when nobody is talking to it and nothing is signing.
  if (life && lifeTickMs > 0) timer = setInterval(() => { if (pending === 0 && !brain?.isActive()) life.tick().catch(() => {}); }, lifeTickMs);
  const problem = (status, error, message) => Object.assign(new Error(message ?? error), { status, code: error });
  async function readJson(req, limit = BODY_LIMIT) {
    const raw = await readLimited(req, limit);
    if (raw === null) throw problem(413, "too_large", limit === CHAT_BODY_LIMIT ? "attachments are limited to about 12 MB per message" : "the request is too large");
    let body;
    try { body = JSON.parse(raw || "{}"); } catch { throw problem(400, "invalid_json"); }
    if (!body || typeof body !== "object" || Array.isArray(body)) throw problem(400, "invalid_json");
    return body;
  }

  function submit(task) {
    const id = String(++seq);
    decisions.set(id, { id, task, status: "queued", queuedAt: Date.now(), steps: [], log: [] });
    while (decisions.size > maxDecisions) decisions.delete(decisions.keys().next().value);
    enqueue(() => agent.runTask(task, d => decisions.set(id, { ...structuredClone(d), id }))).catch(() => {});
    return id;
  }

  const handler = async (req, res) => {
    // a web app the agent's computer serves has an address of its own: no page of ours, and nothing of the owner's, is behind it
    const previewed = bench.previewToken(req);
    if (previewed) return bench.servePreview(req, res, previewed);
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

      // ── signing in
      if (url.pathname === "/auth/challenge" && req.method === "POST") { const r = auth.challenge(req, await readJson(req)); return send(r.status, r.body); }
      if (url.pathname === "/auth/login" && req.method === "POST") { const r = await auth.login(req, await readJson(req)); return send(r.status, r.body); }
      if (url.pathname === "/auth/logout" && req.method === "POST") { const r = auth.logout(req); return send(r.status, r.body); }

      // ── the gate: past here it is the owner, or one of the few things anybody may read
      const open = req.method === "GET" && PUBLIC.has(url.pathname);
      const device = req.method === "POST" && url.pathname === "/events" && auth.isDevice(req);
      const owner = open && url.pathname !== "/life" ? null : device ? null : await auth.authorize(req);
      if (!open && !device && !owner.ok) return send(owner.status, owner.body);
      // A customer may talk and look at the town. The owner's budget, files and orders stay closed (in test-open mode, artifacts of chat orders may also be downloaded).
      if (owner?.role === "customer" && !url.pathname.startsWith("/chat") && url.pathname !== "/auth/me" && url.pathname !== "/credits" && !(req.method === "GET" && url.pathname === "/life") && !(openTest && req.method === "GET" && url.pathname.startsWith("/artifacts/"))) return send(403, { error: "owner_only" });

      if (await bench.route({ req, res, url, owner, common, send, readJson })) return;
      if (url.pathname === "/auth/me" && req.method === "GET") return send(200, { address: owner.address, role: owner.role, expiresAt: owner.expiresAt });
      if (url.pathname === "/credits" && req.method === "GET") {
        const view = credits.view(owner.address, { customer: owner.role === "customer" });
        return send(view.ok ? 200 : 400, view);
      }
      if (url.pathname === "/credits/alipay/claim" && req.method === "POST") {
        const body = await readJson(req);
        const outTradeNo = String(body.outTradeNo ?? "").trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/.test(outTradeNo)) {
          return send(400, { ok: false, error: "bad_trade_ref" });
        }
        const gw = String(agent.gatewayUrl ?? "").trim().replace(/\/+$/, "");
        if (!gw) return send(503, { ok: false, error: "gateway_not_configured" });
        let resp;
        try {
          resp = await fetch(`${gw}/payments/alipay/status/${encodeURIComponent(outTradeNo)}`, { signal: AbortSignal.timeout(10_000) });
        } catch (err) {
          return send(502, { ok: false, error: "gateway_unreachable", message: err?.message ?? "gateway unreachable" });
        }
        if (resp.status === 404) return send(404, { ok: false, error: "trade_not_found", outTradeNo });
        const trade = await resp.json().catch(() => null);
        if (!resp.ok || !trade || typeof trade !== "object") {
          return send(502, { ok: false, error: "gateway_error", status: resp.status });
        }
        const tradeStatus = String(trade.status ?? "").toUpperCase();
        if (!["PAID", "TRADE_SUCCESS", "TRADE_FINISHED"].includes(tradeStatus)) {
          return send(402, { ok: false, error: "alipay_not_paid", outTradeNo, status: trade.status ?? "UNKNOWN" });
        }
        if (trade.kind !== "credits") {
          return send(400, { ok: false, error: "trade_wrong_kind", outTradeNo, kind: trade.kind ?? null });
        }
        const authAccount = accountId(owner.address);
        if (!authAccount) return send(400, { ok: false, error: "bad_account" });
        if (trade.meta?.accountId !== undefined && trade.meta?.accountId !== null && String(trade.meta.accountId).trim() !== "") {
          const rawTarget = String(trade.meta.accountId).trim();
          const targetAccount = accountId(rawTarget) ?? rawTarget.toLowerCase();
          if (targetAccount !== authAccount) {
            return send(403, { ok: false, error: "account_mismatch", outTradeNo });
          }
        }
        const paidFen = Number(trade.paidFen || 0);
        if (!Number.isInteger(paidFen) || paidFen < 10) {
          return send(400, { ok: false, error: "amount_too_small", outTradeNo });
        }
        const amount = Math.floor(paidFen / 10);
        if (!Number.isInteger(amount) || amount < 1 || amount > 1_000_000) {
          return send(400, { ok: false, error: "bad_amount", outTradeNo });
        }
        const granted = credits.grantAlipay(authAccount, outTradeNo, amount, {
          tradeNo: trade.tradeNo ?? null,
          paidFen: trade.paidFen ?? null,
        });
        if (!granted.ok) {
          return send(granted.error === "trade_already_claimed" ? 409 : 400, { ok: false, error: granted.error, outTradeNo });
        }
        return send(200, {
          ok: true,
          outTradeNo,
          granted: granted.granted,
          alreadyGranted: Boolean(granted.alreadyGranted),
          balance: granted.balance,
        });
      }
      if (req.method === "GET" && url.pathname === "/health") return send(200, { ok: true, decisions: decisions.size, chat: brain ? { model: brain.config.model } : null });
      const art = url.pathname.match(/^\/artifacts\/(\d+)\/([^/]+)$/);
      if (req.method === "GET" && art && brain?.artifactsDir) {
        const name = path.basename(decodeURIComponent(art[2]));
        const file = path.join(brain.artifactsDir, art[1], name);
        if (!existsSync(file)) return send(404, { error: "not_found" });
        const imgMime = /\.png$/i.test(name) ? "image/png" : /\.jpe?g$/i.test(name) ? "image/jpeg" : /\.webp$/i.test(name) ? "image/webp" : /\.gif$/i.test(name) ? "image/gif" : /\.svg$/i.test(name) ? "image/svg+xml" : null;
        const mime = imgMime ?? (/\.(md|txt|json|csv|ts|tsx|js|jsx|py|html?)$/i.test(name) ? "text/plain; charset=utf-8" : "application/octet-stream");
        res.writeHead(200, { ...common, "content-type": mime, "content-security-policy": "default-src 'none'; sandbox", "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`, "cache-control": "no-store" });
        return res.end(readFileSync(file));
      }
      if (studio && url.pathname.startsWith("/profile")) {
        if (req.method === "GET" && url.pathname === "/profile") return send(200, { ...studio.profile(), model: studio.model });
        if (req.method === "GET" && url.pathname === "/profile/avatar.png") {
          const png = studio.avatarPng();
          if (!png) return send(404, { error: "not_found" });
          res.writeHead(200, { ...common, "content-type": "image/png", "cache-control": "no-cache" });
          return res.end(png);
        }
        if (req.method !== "POST") return send(404, { error: "not_found" });
        const body = await readJson(req, PHOTO_BODY_LIMIT);
        if (url.pathname === "/profile") return send(200, studio.save(body));
        if (url.pathname === "/profile/stylize") {
          try { return send(200, await studio.stylize(body.image)); }
          catch (e) { return send(e.code === "no_key" ? 503 : 400, { error: e.code ?? "stylize_failed", message: e.message }); }
        }
        return send(404, { error: "not_found" });
      }
      if (url.pathname.startsWith("/chat")) {
        if (!brain) return send(503, { error: "chat_unavailable", message: "no model key configured for the agent" });
        // A customer has one conversation of their own. They never see or name the owner's.
        const scope = owner?.role === "customer" ? `c${owner.address.replace(/^al_/i, "").toLowerCase()}` : null;
        // the owner's conversations (agent/chat-index.mjs), and the files in each one's workspace (agent/workspace.mjs)
        if (req.method === "GET" && url.pathname === "/chat/sessions") {
          const conversations = brain.conversations().filter(c => !scope || c.id === scope);
          return send(200, { conversations, workspace: scope ? null : brain.workspaces?.describe() ?? null, computer: scope ? null : brain.computers?.describe() ?? null, limits: scope ? null : brain.limits ?? null, vision: brain.vision });
        }
        if (req.method === "GET" && url.pathname === "/chat/files") {
          const session = scope || url.searchParams.get("session") || "owner";
          if (!isConversationId(session)) return send(400, { error: "bad_session" });
          let file;
          try { file = brain.file(session, url.searchParams.get("path") ?? ""); }
          catch (error) { return send(error.code === "ENOENT" ? 404 : error.code === "EFBIG" ? 413 : 403, { error: error.code === "ENOENT" ? "not_found" : "not_allowed", message: error.message }); }
          // pictures are shown; anything else is only ever downloaded, never opened by the browser as a page
          res.writeHead(200, { ...common, "content-type": file.type ?? "application/octet-stream", "cache-control": "no-store", "content-security-policy": "default-src 'none'; sandbox", ...(file.type ? {} : { "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}` }) });
          return res.end(file.body);
        }
        if (req.method === "GET" && url.pathname === "/chat/events") {
          const session = scope || url.searchParams.get("session") || "owner";
          if (!isConversationId(session)) return send(400, { error: "bad_session" });
          res.writeHead(200, { ...common, "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" });
          res.write(": connected\n\n");
          const off = brain.subscribe(session, Number(url.searchParams.get("from") || 0), e => res.write(`data: ${JSON.stringify(e)}\n\n`));
          // Everything before this line already happened. Without it a page would have to guess, and could act on old events again.
          res.write(`data: ${JSON.stringify({ type: "ready", seq: -1, at: Date.now() })}\n\n`);
          // This stays open for hours, so it is checked again as it goes. It ends after signing out, once somebody
          // else owns the agent, or when that can no longer be checked.
          const stop = () => { clearInterval(beat); off(); };
          const beat = setInterval(async () => {
            const still = await auth.authorize(req).catch(() => ({ ok: false }));
            // the same wallet, as the same role: an owner who became a customer does not go on reading the owner's conversation
            if (still.ok && still.role === owner.role) return void res.write(": ping\n\n");
            stop(); // first, so nothing is written to a closed stream
            res.end();
          }, recheckMs);
          res.on("close", stop);
          return;
        }
        if (req.method !== "POST") return send(404, { error: "not_found" });
        const body = await readJson(req, CHAT_BODY_LIMIT);
        if (url.pathname === "/chat/sessions") return send(201, scope ? { ok: true, id: scope } : brain.create());
        const session = scope || String(body.session || "owner");
        if (!isConversationId(session)) return send(400, { error: "bad_session" });
        if (url.pathname === "/chat/sessions/rename") { const r = brain.rename(session, String(body.title ?? "")); return send(r.ok ? 200 : 404, r); }
        if (url.pathname === "/chat/sessions/delete") { const r = brain.remove(session); return send(r.ok ? 200 : 404, r); }
        if (url.pathname === "/chat") {
          const text = String(body.text ?? "").trim();
          if (!text) return send(400, { error: "text_required" });
          if (text.length > (openTest ? 16_000 : scope ? CUSTOMER_TEXT : 4000)) return send(400, { error: "text_too_long" });
          let files;
          try { files = parseAttachments(body.files); }
          catch (error) { return send(error.code === 413 ? 413 : 400, { error: error.code === 413 ? "too_large" : "invalid_files", message: error.message }); }
          // A customer costs the operator a model turn and nothing else: no files kept for them, and never more
          // than a few of them answered at the same time, however many wallets are signed in (relaxed when AGENT_TEST_OPEN=on).
          if (scope && files.length && !openTest) return send(400, { error: "customers_cannot_attach", message: "files can only be sent by the agent's owner" });
          if (scope && (brain.busy?.() ?? []).filter(id => isCustomerSession(id) && id !== scope).length >= (openTest ? 30 : CUSTOMERS_AT_ONCE)) return send(429, { error: "customers_busy", message: "the agent is answering other visitors; try again in a moment" });
          const who = { customer: !!scope };
          const held = credits.spend(owner.address, 1, who);
          if (!held.ok) return send(held.error === "credits_exhausted" ? 402 : held.error === "customers_limit" ? 429 : 400, { error: held.error, balance: held.balance ?? 0, message: held.error === "customers_limit" ? "the agent has answered as many visitors as it does in a day; its owner can still talk to it" : scope ? "you have used the turns a visitor gets; the agent's owner can still talk to it" : "model credits are used up; purchases still come out of your Alipay pre-auth budget" });
          let r;
          try { r = brain.send(session, text, { files, page: body.page, client: body.client, customer: !!scope }); }
          catch (error) { credits.refund(owner.address, 1, who); throw error; }
          if (!r.ok) credits.refund(owner.address, 1, who);
          // only a service hosting many agents has a pool of model processes to be out of (agent/pools.mjs)
          if (r.error === "models_busy") { const t = BUSY_TEXT.models(brain.poolMax); return send(503, { error: "models_busy", message: t.en, zh: t.zh, en: t.en, retryAfter: 30 }); }
          return send(r.ok ? 202 : 409, r.ok ? { ...r, credits: held.balance } : r);
        }
        if (url.pathname === "/chat/answer") return send(200, brain.answer(session, String(body.id), !!body.allow, body.result));
        if (url.pathname === "/chat/stop") return send(200, await brain.stop(session));
        if (url.pathname === "/chat/reset") return send(200, brain.reset(session));
        return send(404, { error: "not_found" });
      }
      if (req.method === "GET" && url.pathname === "/decisions") return send(200, { decisions: [...decisions.values()].reverse() });
      const one = url.pathname.match(/^\/decisions\/(\d+)$/);
      if (req.method === "GET" && one) return decisions.has(one[1]) ? send(200, decisions.get(one[1])) : send(404, { error: "not_found" });
      if (life && req.method === "GET" && url.pathname === "/life") return send(200, owner?.role === "owner" ? life.snapshot() : visitorLife(life.snapshot()));
      const sug = url.pathname.match(/^\/suggestions\/(.+)\/(accept|dismiss)$/);
      if (life && req.method === "POST" && sug) {
        const id = decodeURIComponent(sug[1]);
        if (sug[2] === "dismiss") return send(200, life.dismiss(id));
        const body = await readJson(req);
        return send(200, await enqueue(() => life.accept(id, body)));
      }
      if (req.method === "POST" && url.pathname === "/events") {
        const mapped = eventToTask(await readJson(req));
        if (!mapped.ok) return send(400, mapped);
        return send(202, { id: submit(mapped.task), task: mapped.task });
      }
      if (req.method === "POST" && url.pathname === "/tasks") {
        const task = String((await readJson(req)).task ?? "").trim();
        if (!task) return send(400, { error: "task_required" });
        if (task.length > 500) return send(400, { error: "task_too_long" });
        return send(202, { id: submit(task) });
      }
      return send(404, { error: "not_found" });
    } catch (error) {
      if (res.headersSent) return res.end();
      return send(error.status ?? 500, { error: error.code && error.status ? error.code : error.message, ...(error.status && { message: error.message }) });
    }
  };
  return {
    handler, upgrade: bench.upgrade, submit, decisions, brain, life, studio, books, auth, idle: () => queue,
    /** Whether the life may take a step now: nothing is signing and nobody is talking to the agent. */
    lifeOk: () => pending === 0 && !brain?.isActive(),
    /** Whether anything is under way: a job with the session wallet, or a conversation in the middle of a turn. */
    active: () => pending > 0 || !!brain?.isActive(),
    stop: () => { if (timer) clearInterval(timer); brain?.close(); },
  };
}

/**
 * On this machine only, unless told otherwise: on every network is something to choose, not to find out.
 * @param {(req, socket, head) => void} [upgrade]  WebSockets (a previewed dev server's hot reload); without it they are closed
 */
export function listen(handler, port, host = "127.0.0.1", { upgrade = null } = {}) {
  const server = http.createServer(handler);
  server.on("upgrade", upgrade ?? ((req, socket) => socket.destroy()));
  return new Promise(resolve => server.listen(port, host, () => resolve(server)));
}
