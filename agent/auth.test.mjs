// Who may use the agent service, tried the way somebody who may not would try it: over real HTTP, against the
// real service. (Ownership read from a real ledger is in manage.test.mjs.)
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { after, before, test } from "node:test";
import { LEDGER_ID, accountFromKey, generateSecretKey } from "../exchange/ledger/crypto.mjs";
import { createOwnerAuth } from "./auth.mjs";
import { createCredits } from "./credits.mjs";
import { createAgentService, listen } from "./service.mjs";
import { signInMessage } from "./sign-in.mjs";

const owner = accountFromKey(generateSecretKey()), stranger = accountFromKey(generateSecretKey());
const PAGE = "http://localhost:5180", DEVICE = "camera-key-0123456789abcdef";
const about = { agentId: "61", ledgerId: LEDGER_ID };
let svc, server, port, base, chainOwner, clock, calls, busyNow = [];

/** One HTTP request with exactly these headers. (fetch does not let a script choose Host or, in browsers, Origin.) */
function raw(method, path, { headers = {}, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: host ?? "127.0.0.1", port, method, path, headers, timeout: 5000, agent: false }, res => {
      let text = "";
      res.on("data", c => { text += c; if (text.includes('"ready"')) res.destroy(); });
      res.on("close", () => { let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("no answer")));
    req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  });
}
const post = (path, body, headers = {}) => raw("POST", path, { body, headers });
async function signIn(account, { origin = PAGE, change = {}, sign = account } = {}) {
  const headers = origin ? { origin } : {};
  const asked = (await post("/auth/challenge", { address: account.address }, headers)).json;
  const message = signInMessage({ ...asked, site: origin ?? base, ...change });
  const proof = { address: account.address, nonce: asked.nonce, signature: await sign.signMessage({ message }) };
  return { asked, message, proof, ...(await post("/auth/login", proof, headers)) };
}

before(async () => {
  chainOwner = async () => owner.address;
  clock = () => Date.now();
  calls = [];
  const brain = {
    config: { model: "m" }, attach() {}, isActive: () => false, busy: () => busyNow, close() {}, artifactsDir: os.tmpdir(),
    send: (...a) => { calls.push(["send", ...a]); return { ok: true }; }, answer: (...a) => { calls.push(["answer", ...a]); return { ok: true }; },
    stop: async () => { calls.push(["stop"]); return { ok: true }; }, reset: () => { calls.push(["reset"]); return { ok: true }; },
    subscribe: (s, f, fn) => { fn({ type: "user", text: "SECRET CONVERSATION", seq: 0 }); return () => {}; },
    conversations: () => [{ id: "owner", title: "SECRET title" }], create: () => { calls.push(["create"]); return { ok: true, id: "c-new" }; },
    rename: (id, title) => { calls.push(["rename", id, title]); return { ok: true, title }; }, remove: id => { calls.push(["remove", id]); return { ok: true }; },
    file: (id, rel) => { calls.push(["file", id, rel]); if (rel === "outputs/chart.png") return { body: Buffer.from("PNGDATA"), type: "image/png", name: "chart.png" }; if (rel === "outputs/page.html") return { body: Buffer.from("<script>steal()</script>"), type: null, name: "page.html" }; throw Object.assign(new Error("no file"), { code: "ENOENT" }); },
    workspaces: { describe: () => ({ runtime: "docker", python: "pandas" }) }, vision: { native: false, available: true, model: "v" },
  };
  const life = {
    snapshot: () => ({ name: "Dotti", buyerAgentId: "61", wallet: "al_" + "01".repeat(20), busy: false, stats: {}, discovered: { shop: {} }, activity: { type: "working", at: "shop", since: 1, line: { zh: "准备上架「机密」", en: "Preparing SECRET" } }, suggestions: [{ id: "SECRET suggestion" }], history: [{ id: "SECRET history" }], diary: [{ zh: "机密", en: "SECRET diary" }] }),
    accept: async (...a) => { calls.push(["accept", ...a]); return { ok: true }; }, dismiss: (...a) => { calls.push(["dismiss", ...a]); return { ok: true }; },
  };
  const studio = { profile: () => ({ name: "Dotti", avatar: false }), avatarPng: () => null, model: "x", save: b => { calls.push(["save", b]); return b; }, stylize: async () => { calls.push(["stylize"]); return {}; } };
  const agent = { runTask: async t => { calls.push(["task", t]); return {}; } };
  const auth = createOwnerAuth({ owner: () => chainOwner(), about, env: { AGENT_DEVICE_KEY: DEVICE, AGENT_WEB_ORIGINS: "https://app.example.com/, not a url", AGENT_HOSTS: "agent.example.com" }, now: () => clock(), log: () => {} });
  svc = createAgentService(agent, { brain: () => brain, life, studio, auth, recheckMs: 50 });
  server = await listen(svc.handler, 0);
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});
after(() => { svc.stop(); server.closeAllConnections(); server.close(); });

/** Every route that is not public, and one that does not exist: new routes must be closed too. */
const PRIVATE = [
  ["POST", "/chat", { text: "buy everything" }], ["POST", "/chat/answer", { id: "x", allow: true }], ["POST", "/chat/stop", {}], ["POST", "/chat/reset", {}],
  ["GET", "/chat/events?session=owner&from=0"], ["POST", "/tasks", { task: "spend" }], ["POST", "/events", { type: "motion" }], ["GET", "/decisions"], ["GET", "/decisions/1"],
  ["POST", "/suggestions/a/accept", {}], ["POST", "/suggestions/a/dismiss", {}], ["POST", "/profile", { name: "Mallory" }], ["POST", "/profile/stylize", { image: "x" }],
  ["GET", "/artifacts/1/report.md"], ["GET", "/auth/me"], ["GET", "/something-added-later"], ["DELETE", "/chat"], ["POST", "/health", {}], ["POST", "/life", {}],
  ["GET", "/chat/sessions"], ["POST", "/chat/sessions", {}], ["POST", "/chat/sessions/rename", { session: "owner", title: "x" }], ["POST", "/chat/sessions/delete", { session: "owner" }],
  ["GET", "/chat/files?session=owner&path=outputs/chart.png"],
  ["GET", "/work/list?session=owner"], ["GET", "/work/file?session=owner&path=outputs/chart.png"], ["POST", "/work/write", { session: "owner", path: "a.txt", text: "x" }], ["POST", "/work/remove", { session: "owner", path: "a.txt" }],
  ["GET", "/computer?session=owner"], ["GET", "/computer/stream?session=owner&watch=term"], ["POST", "/computer/terminal", { session: "owner", data: "id\r" }], ["POST", "/computer/control", { session: "owner", who: "owner" }], ["POST", "/computer/preview", { session: "owner", port: 3000 }],
];

test("the service is only on this machine, unless it is told to be elsewhere", async () => {
  assert.equal(server.address().address, "127.0.0.1");
  const lan = Object.values(os.networkInterfaces()).flat().find(i => i.family === "IPv4" && !i.internal)?.address;
  if (lan) await assert.rejects(raw("GET", "/health", { host: lan, headers: { host: "localhost" } }), /ECONNREFUSED|no answer/, "the Wi-Fi address does not answer");
});

test("without signing in, every private route is closed, including ones that do not exist yet", async () => {
  for (const [method, path, body] of PRIVATE) {
    for (const headers of [{}, { origin: PAGE }, { authorization: "Bearer " }, { authorization: "Bearer undefined-undefined" }, { authorization: `Basic ${"a".repeat(40)}` }, { authorization: `Bearer ${"A".repeat(43)}` }]) {
      const r = await raw(method, path, { body, headers });
      assert.deepEqual([r.status, r.json?.error], [401, "sign_in_required"], `${method} ${path} ${JSON.stringify(headers)}`);
      assert.ok(!r.text.includes("SECRET"));
    }
  }
  const { json } = await signIn(owner);
  for (const path of [`/chat/events?token=${json.token}`, `/decisions?access_token=${json.token}&authorization=Bearer%20${json.token}`]) assert.equal((await raw("GET", path)).status, 401, "a token in an address does not count");
  assert.equal((await raw("GET", "/decisions", { headers: { cookie: `token=${json.token}; authorization=Bearer ${json.token}` } })).status, 401, "nor does one in a cookie");
  assert.deepEqual(calls, [], "nothing reached the agent");
});

test("a visitor sees enough to draw the town, and nothing private", async () => {
  for (const path of ["/health", "/profile", "/life"]) assert.equal((await raw("GET", path)).status, 200, path);
  const life = (await raw("GET", "/life")).json;
  assert.deepEqual([life.visitor, life.activity.at, life.activity.line.en, Object.keys(life.discovered)], [true, "shop", "Working", ["shop"]]);
  assert.ok(!JSON.stringify(life).match(/SECRET|机密/));
  const { json } = await signIn(owner);
  assert.match(JSON.stringify((await raw("GET", "/life", { headers: { authorization: `Bearer ${json.token}` } })).json), /SECRET diary/);
});

test("another website can neither read nor do anything, even while the owner is signed in", async () => {
  const { json } = await signIn(owner);
  const other = ["https://evil.example", "null", "http://localhost:3000", "http://127.0.0.1:8788", "https://localhost:5180", "http://localhost:5180.evil.example", "http://evil.example:5180", "http://localhost:5180@evil.example", "file://", "http://LOCALHOST:5180", ""];
  for (const origin of other) {
    for (const [method, path, body] of [...PRIVATE, ["GET", "/health"], ["GET", "/life"], ["POST", "/auth/challenge", { address: owner.address }], ["POST", "/auth/login", {}]]) {
      const r = await raw(method, path, { body, headers: { origin, "content-type": "text/plain", authorization: `Bearer ${json.token}` } });
      assert.deepEqual([r.status, r.json?.error, r.headers["access-control-allow-origin"]], [403, "origin_not_allowed", undefined], `${origin} ${method} ${path}`);
    }
    const pre = await raw("OPTIONS", "/chat", { headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization" } });
    assert.deepEqual([pre.status, pre.headers["access-control-allow-origin"]], [403, undefined]);
  }
  assert.deepEqual(calls, []);
  for (const origin of [PAGE, "http://127.0.0.1:5181", "https://app.example.com"]) {
    const pre = await raw("OPTIONS", "/chat", { headers: { origin } });
    assert.deepEqual([pre.status, pre.headers["access-control-allow-origin"], pre.headers.vary], [204, origin, "Origin"], "our own pages, each by name and never *");
  }
});

test("a site that points its own domain at this computer is turned away", async () => {
  const { json } = await signIn(owner);
  for (const host of ["evil.example", `evil.example:${port}`, "127.0.0.1.evil.example", "localhost.evil.example", "evil.example@127.0.0.1", "0.0.0.0", "127.0.0.1:80@evil.example", "127.1"]) {
    for (const path of ["/health", "/life", "/decisions"]) {
      const r = await raw("GET", path, { headers: { host, authorization: `Bearer ${json.token}` } }).catch(e => ({ status: 400, text: String(e) }));
      assert.ok(r.status === 403 || r.status === 400, `${JSON.stringify(host)} ${path} → ${r.status}`);
      assert.ok(!r.text.includes("SECRET") && !r.text.includes('"ok":true'));
    }
  }
  for (const lines of ["GET /health HTTP/1.1\r\nHost: \r\n", "GET /health HTTP/1.1\r\n", "GET /health HTTP/1.0\r\n", "GET http://localhost/health HTTP/1.1\r\nHost: evil.example\r\n", "GET /health HTTP/1.1\r\nHost: evil.example\r\nHost: localhost\r\n"]) {
    const answer = await new Promise((resolve, reject) => {
      let text = "";
      const s = net.connect(port, "127.0.0.1", () => s.write(`${lines}Connection: close\r\n\r\n`));
      s.on("data", c => { text += c; }).on("close", () => resolve(text)).on("error", reject);
    });
    assert.match(answer, /^HTTP\/1\.1 40[03]/, JSON.stringify([lines, answer.slice(0, 120)]));
    assert.ok(!answer.includes('"ok":true'));
  }
  for (const host of ["localhost", `[::1]:${port}`, "agent.example.com", "AGENT.example.com:443"]) assert.equal((await raw("GET", "/health", { headers: { host } })).status, 200, host);
});

test("the owner signs an Ed25519 challenge message and can then use everything", async () => {
  const r = await signIn(owner);
  assert.equal(r.status, 200);
  assert.match(r.message, /^localhost:5180 wants you to sign in with your AgentLand account:/);
  assert.ok(r.message.includes(owner.address));
  assert.match(r.message, /moves no money and gives no permission to spend/);
  assert.ok(r.message.includes(`URI: ${PAGE}`));
  assert.ok(r.message.includes("Version: 1"));
  assert.ok(r.message.includes(`Ledger: ${LEDGER_ID}`));
  assert.ok(r.message.includes(`- agentland:agent:${LEDGER_ID}:61`));
  assert.match(r.json.token, /^[A-Za-z0-9_-]{43}$/);
  const headers = { authorization: `Bearer ${r.json.token}`, origin: PAGE };
  assert.deepEqual((await raw("GET", "/auth/me", { headers })).json, { address: owner.address, role: "owner", expiresAt: r.json.expiresAt });
  assert.equal((await post("/chat", { text: "hi" }, headers)).status, 202);
  assert.equal((await post("/chat/answer", { id: "a", allow: true }, headers)).status, 200);
  assert.deepEqual(calls.splice(0).map(c => c[0]), ["send", "answer"]);
  const stream = await raw("GET", "/chat/events", { headers });
  assert.match(stream.text, /SECRET CONVERSATION/);
  assert.equal(stream.headers["access-control-allow-origin"], PAGE);
  for (const bad of ["{", "[]", "null", '"x"']) assert.deepEqual([(await post("/tasks", bad, headers)).status, calls.length], [400, 0], bad);
  assert.equal((await post("/tasks", { task: "x".repeat(70_000) }, headers)).status, 413);

  assert.equal((await post("/auth/logout", undefined, headers)).status, 200);
  assert.equal((await raw("GET", "/auth/me", { headers })).status, 401, "signing out ends it at once");
});

test("the owner's conversations and their files: listed, created, renamed, deleted; a picture is shown, anything else only downloaded", async () => {
  const { json } = await signIn(owner);
  const headers = { authorization: `Bearer ${json.token}`, origin: PAGE };
  calls.splice(0);
  const list = (await raw("GET", "/chat/sessions", { headers })).json;
  assert.deepEqual([list.conversations[0].title, list.workspace.runtime, list.vision.available], ["SECRET title", "docker", true]);
  assert.deepEqual((await post("/chat/sessions", {}, headers)).json, { ok: true, id: "c-new" });
  assert.equal((await post("/chat/sessions/rename", { session: "c-new", title: "销售分析" }, headers)).status, 200);
  assert.equal((await post("/chat/sessions/delete", { session: "c-new" }, headers)).status, 200);
  for (const bad of ["../owner", "a/b", "x".repeat(65), "owner?x=1"]) {
    assert.equal((await post("/chat/sessions/delete", { session: bad }, headers)).status, 400, bad);
    assert.equal((await raw("GET", `/chat/events?session=${encodeURIComponent(bad)}`, { headers })).status, 400, bad);
  }
  const pic = await raw("GET", "/chat/files?session=owner&path=outputs/chart.png", { headers });
  assert.deepEqual([pic.status, pic.headers["content-type"], pic.headers["content-disposition"], pic.text], [200, "image/png", undefined, "PNGDATA"]);
  assert.match(pic.headers["content-security-policy"], /sandbox/);
  const page = await raw("GET", "/chat/files?session=owner&path=outputs/page.html", { headers });
  assert.deepEqual([page.headers["content-type"], page.headers["content-disposition"]], ["application/octet-stream", "attachment; filename*=UTF-8''page.html"], "never rendered as a page of this site");
  assert.equal((await raw("GET", "/chat/files?session=owner&path=nothing", { headers })).status, 404);
  assert.deepEqual(calls.splice(0).map(c => c[0]), ["create", "rename", "remove", "file", "file", "file"]);
});

test("a customer signs in with their own account and can talk, but cannot spend or read the owner's town", async () => {
  const other = await signIn(stranger);
  assert.equal(other.status, 200);
  assert.equal(other.json.role, "customer");
  const headers = { authorization: `Bearer ${other.json.token}`, origin: PAGE };
  assert.equal((await raw("GET", "/life", { headers })).json.visitor, true);
  assert.equal((await post("/tasks", { task: "spend" }, headers)).status, 403);
  calls.splice(0);
  const chat = await post("/chat", { text: "hello", session: "owner" }, headers);
  assert.equal(chat.status, 202);
  assert.equal(calls.at(-1)[1], `c${stranger.address.replace(/^al_/i, "").toLowerCase()}`);
  assert.equal(calls.at(-1)[3].customer, true);
  calls.splice(0);
});

test("customers are bounded: a few turns each, no files, a few at a time, and never at the owner's expense", async () => {
  const mine = { authorization: `Bearer ${(await signIn(owner)).json.token}`, origin: PAGE };
  const visitor = accountFromKey(generateSecretKey());
  const headers = { authorization: `Bearer ${(await signIn(visitor)).json.token}`, origin: PAGE };
  assert.equal((await raw("GET", "/auth/me", { headers })).json.role, "customer");
  const before = (await raw("GET", "/credits", { headers })).json;
  assert.deepEqual([before.balance, before.opening, before.customer], [3, 3, true]);
  assert.equal((await post("/chat", { text: "see this", files: [{ path: "a.txt", text: "x" }] }, headers)).json.error, "customers_cannot_attach");
  assert.equal((await post("/chat", { text: "x".repeat(1001) }, headers)).json.error, "text_too_long");
  busyNow = [`c${"1".repeat(40)}`, `c${"2".repeat(40)}`];
  const waits = await post("/chat", { text: "hi" }, headers);
  assert.deepEqual([waits.status, waits.json.error], [429, "customers_busy"]);
  assert.equal((await post("/chat", { text: "hi" }, mine)).status, 202, "the owner is never asked to wait for customers");
  busyNow = ["owner", "c-owners-other-chat", `c${"1".repeat(40)}`];
  calls.splice(0);
  for (let i = 0; i < 3; i++) assert.equal((await post("/chat", { text: "hi" }, headers)).status, 202);
  const out = await post("/chat", { text: "hi" }, headers);
  assert.deepEqual([out.status, out.json.error, calls.length], [402, "credits_exhausted", 3], "the model is not started for a customer with nothing left");
  busyNow = [];
  const own = (await raw("GET", "/credits", { headers: mine })).json;
  assert.deepEqual([own.opening, own.customer, own.balance > 90], [100, undefined, true]);

  for (let i = 0; i < 205; i++) assert.equal((await signIn(accountFromKey(generateSecretKey()))).json.role, "customer");
  assert.equal((await raw("GET", "/auth/me", { headers: mine })).status, 200, "the owner is still signed in");
  assert.equal((await raw("GET", "/auth/me", { headers })).status, 401, "the earliest customer made room");
  calls.splice(0);
});

test("the operator can turn customers away altogether", async () => {
  const closed = createOwnerAuth({ owner: async () => owner.address, about, env: { AGENT_CUSTOMERS: "off # owner only" }, log: () => {} });
  const req = { headers: { host: "127.0.0.1:1", origin: PAGE } };
  const tryAs = async account => {
    const asked = closed.challenge(req, { address: account.address }).body;
    return closed.login(req, { address: account.address, nonce: asked.nonce, signature: await account.signMessage({ message: signInMessage({ ...asked, site: PAGE }) }) });
  };
  const no = await tryAs(stranger);
  assert.deepEqual([no.status, no.body.error, no.body.owner, no.body.token], [403, "not_the_owner", owner.address, undefined]);
  assert.equal((await tryAs(owner)).body.role, "owner");
});

test("nobody else can sign in as the owner: wrong signature, replays, and messages signed for another site", async () => {
  assert.equal((await signIn(owner, { sign: stranger })).json.error, "bad_signature", "claiming the owner's address");

  const good = await signIn(owner);
  assert.deepEqual([(await post("/auth/login", good.proof, { origin: PAGE })).json.error, good.status], ["challenge_expired", 200], "a captured signature does not work twice");
  const spent = await signIn(owner, { sign: stranger });
  const retry = { ...spent.proof, signature: await owner.signMessage({ message: spent.message }) };
  assert.equal((await post("/auth/login", retry, { origin: PAGE })).json.error, "challenge_expired", "one try per challenge, so guesses do not add up");

  for (const change of [{ site: "https://evil.example" }, { site: "http://localhost:3000" }, { agentId: "62" }, { ledgerId: "other-ledger" }, { nonce: "0".repeat(32) }, { expiresAt: "2099-01-01T00:00:00.000Z" }]) {
    assert.equal((await signIn(owner, { change })).json.error, "bad_signature", JSON.stringify(change));
  }
  const asked = (await post("/auth/challenge", { address: owner.address }, { origin: PAGE })).json;
  const proof = { address: owner.address, nonce: asked.nonce, signature: await owner.signMessage({ message: signInMessage({ ...asked, site: PAGE }) }) };
  assert.equal((await post("/auth/login", proof, { origin: "http://127.0.0.1:5181" })).json.error, "challenge_expired");
  const theirs = (await post("/auth/challenge", { address: stranger.address }, { origin: PAGE })).json;
  assert.equal((await post("/auth/login", { address: owner.address, nonce: theirs.nonce, signature: await owner.signMessage({ message: signInMessage({ ...theirs, address: owner.address, site: PAGE }) }) }, { origin: PAGE })).json.error, "challenge_expired");

  for (const body of [{}, { address: owner.address }, { address: "al_", nonce: "constructor", signature: "ed25519:" }, { address: [owner.address], nonce: { a: 1 }, signature: 5 }, { address: owner.address, nonce: "__proto__", signature: `ed25519:${"0".repeat(64)}:${"0".repeat(128)}` }]) assert.equal((await post("/auth/login", body, { origin: PAGE })).status, 401, JSON.stringify(body));
  for (const address of [undefined, "", "al_12", "owner", { x: 1 }]) assert.equal((await post("/auth/challenge", { address }, { origin: PAGE })).status, 400);
});

test("sessions and challenges run out, and the ledger decides who the owner is", async () => {
  const real = clock;
  try {
    const { json } = await signIn(owner);
    const headers = { authorization: `Bearer ${json.token}` }, me = () => raw("GET", "/auth/me", { headers });
    const asked = (await post("/auth/challenge", { address: owner.address }, { origin: PAGE })).json;
    const late = { address: owner.address, nonce: asked.nonce, signature: await owner.signMessage({ message: signInMessage({ ...asked, site: PAGE }) }) };
    clock = () => real() + 121_000;
    assert.equal((await post("/auth/login", late, { origin: PAGE })).json.error, "challenge_expired", "two minutes to sign");
    assert.equal((await me()).status, 200);

    chainOwner = async () => { throw new Error("ledger down"); };
    clock = () => real() + 121_000 + 60_000;
    assert.equal((await me()).status, 200, "a short outage does not sign the owner out");
    assert.deepEqual([(await signIn(stranger)).status, (await signIn(owner)).json.error], [503, "owner_unknown"], "but nobody new is let in");
    assert.equal((await me()).status, 200, "and a stranger trying does not lock the owner out");
    clock = () => real() + 121_000 + 6 * 60_000;
    assert.deepEqual([(await me()).status, (await me()).json.error], [503, "owner_unknown"]);

    chainOwner = async () => stranger.address;
    assert.equal((await me()).status, 401);
    chainOwner = async () => owner.address.toLowerCase();
    clock = () => real() + 121_000 + 7 * 60_000;
    assert.equal((await me()).status, 401, "and that session does not come back");

    const again = await signIn(owner);
    clock = () => real() + 121_000 + 7 * 60_000 + 12 * 3600_000 + 1000;
    assert.equal((await raw("GET", "/auth/me", { headers: { authorization: `Bearer ${again.json.token}` } })).status, 401, "twelve hours");
  } finally { clock = real; chainOwner = async () => owner.address; }
});

test("an open conversation ends when the session does", async () => {
  const { json } = await signIn(owner);
  const headers = { authorization: `Bearer ${json.token}` };
  const abort = new AbortController();
  const reader = (await fetch(`${base}/chat/events`, { headers, signal: abort.signal })).body.getReader();
  let text = "";
  while (!text.includes(": ping")) text += new TextDecoder().decode((await reader.read()).value);
  await post("/auth/logout", undefined, headers);
  const ended = await Promise.race([(async () => { for (;;) if ((await reader.read()).done) return true; })(), new Promise(r => setTimeout(() => r(false), 2000))]);
  abort.abort();
  assert.equal(ended, true);
});

test("the example settings file switches on no device key and lets in no extra site", () => {
  const told = [], read = text => Object.fromEntries(text.split(/\r?\n/).map(l => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)).filter(Boolean).map(m => [m[1], m[2]])); // as exchange/ledger/env.mjs reads it
  const env = read(readFileSync(new URL("../.env.example", import.meta.url), "utf8"));
  assert.deepEqual([env.AGENT_DEVICE_KEY, env.AGENT_WEB_ORIGINS, env.AGENT_HOSTS], ["", "", ""]);
  createOwnerAuth({ owner: async () => owner.address, about, env, log: t => told.push(t) });
  assert.deepEqual(told, []);
});

test("a device key can report events, and that is all", async () => {
  const headers = { authorization: `Bearer ${DEVICE}` };
  assert.equal((await post("/events", { type: "motion", reps: 3 }, headers)).status, 202);
  await svc.idle();
  assert.deepEqual(calls.splice(0).map(c => c[0]), ["task"]);
  for (const [method, path, body] of PRIVATE) if (path !== "/events") assert.equal((await raw(method, path, { body, headers })).status, 401, `${method} ${path}`);
  assert.equal((await raw("GET", "/events", { headers })).status, 401);
  for (const wrong of [`${DEVICE}x`, DEVICE.slice(0, -1), DEVICE.toUpperCase()]) assert.equal((await post("/events", { type: "motion" }, { authorization: `Bearer ${wrong}` })).status, 401);
  assert.equal((await post("/events", { type: "motion" }, { ...headers, origin: "https://evil.example" })).status, 403);
  assert.deepEqual(calls, []);

  const notes = [];
  const weak = createOwnerAuth({ owner: async () => owner.address, about, env: { AGENT_DEVICE_KEY: "short" }, log: t => notes.push(t) });
  assert.equal(weak.isDevice({ headers: { authorization: `Bearer ${"short".padEnd(16, "t")}` } }), false);
  assert.match(notes.join(), /is not used/);
  const comment = "# lets a camera or board POST /events; 24+ characters (openssl rand -hex 24)";
  for (const value of [comment, `${DEVICE} # my camera`, `${DEVICE}\t`.padEnd(40, " x")]) {
    const told = [], fooled = createOwnerAuth({ owner: async () => owner.address, about, env: { AGENT_DEVICE_KEY: value }, log: t => told.push(t) });
    for (const tried of [value, value.trim(), DEVICE, comment.replace(/ /g, "_")]) assert.equal(fooled.isDevice({ headers: { authorization: `Bearer ${tried}` } }), false, value);
    assert.match(told.join(), /is not used/, "and the operator is told why");
  }
  const none = createOwnerAuth({ owner: async () => owner.address, about });
  assert.equal(none.isDevice({ headers: { authorization: "Bearer undefined-undefined-undefined" } }), false, "no key set means no device gets in");
});

test("being turned away with a large body does not jam the connection", async () => {
  const body = "x".repeat(3_000_000);
  for (const headers of [{}, { origin: "https://evil.example" }]) {
    for (let i = 0; i < 3; i++) assert.ok([401, 403].includes((await fetch(`${base}/chat`, { method: "POST", body, headers })).status));
    const next = await Promise.race([fetch(`${base}/health`).then(r => r.status), new Promise(r => setTimeout(() => r("hung"), 3000))]);
    assert.equal(next, 200);
  }
});

test("POST /credits/alipay/claim ignores client meta.credits, rejects < 10 fen, and never evicts dedup records", async () => {
  const trades = new Map([
    ["TR_SPOOF_CREDITS", { outTradeNo: "TR_SPOOF_CREDITS", status: "PAID", kind: "credits", paidFen: 100, tradeNo: "ALI_100", meta: { credits: 999_999 } }],
    ["TR_TOO_SMALL", { outTradeNo: "TR_TOO_SMALL", status: "PAID", kind: "credits", paidFen: 5, tradeNo: "ALI_5", meta: { credits: 500 } }],
  ]);
  const gwServer = http.createServer((req, res) => {
    const m = req.url?.match(/^\/payments\/alipay\/status\/([^/?]+)/);
    const t = m ? trades.get(decodeURIComponent(m[1])) : null;
    res.writeHead(t ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(t ?? { error: "trade_not_found" }));
  });
  await new Promise(resolve => gwServer.listen(0, "127.0.0.1", resolve));
  const gwUrl = `http://127.0.0.1:${gwServer.address().port}`;
  const auth = createOwnerAuth({ owner: async () => owner.address, about, log: () => {} });
  const credits = createCredits({ stateFile: null });
  const testSvc = createAgentService({ gatewayUrl: gwUrl, runTask: async () => ({}) }, { auth, credits, recheckMs: 50 });
  const testSrv = await listen(testSvc.handler, 0);
  const testBase = `http://127.0.0.1:${testSrv.address().port}`;
  try {
    const ask = await fetch(`${testBase}/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: PAGE },
      body: JSON.stringify({ address: owner.address }),
    }).then(r => r.json());
    const sig = await owner.signMessage({ message: signInMessage({ ...ask, site: PAGE }) });
    const logged = await fetch(`${testBase}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: PAGE },
      body: JSON.stringify({ address: owner.address, nonce: ask.nonce, signature: sig }),
    }).then(r => r.json());
    const authHeaders = { "content-type": "application/json", authorization: `Bearer ${logged.token}`, origin: PAGE };

    const claimRes = await fetch(`${testBase}/credits/alipay/claim`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ outTradeNo: "TR_SPOOF_CREDITS" }),
    });
    assert.equal(claimRes.status, 200);
    const claimBody = await claimRes.json();
    assert.equal(claimBody.granted, 10);
    assert.equal(claimBody.balance, 110);

    const replayRes = await fetch(`${testBase}/credits/alipay/claim`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ outTradeNo: "TR_SPOOF_CREDITS" }),
    });
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json();
    assert.equal(replayBody.granted, 0);
    assert.equal(replayBody.alreadyGranted, true);
    assert.equal(replayBody.balance, 110);

    const smallRes = await fetch(`${testBase}/credits/alipay/claim`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ outTradeNo: "TR_TOO_SMALL" }),
    });
    assert.equal(smallRes.status, 400);
    assert.equal((await smallRes.json()).error, "amount_too_small");

    const store = createCredits({ stateFile: null });
    for (let i = 0; i < 10_005; i++) {
      const r = store.grantAlipay(owner.address, `TR_BULK_${i}`, 10);
      assert.equal(r.ok, true);
      assert.equal(r.granted, 10);
    }
    assert.equal(store.hasTradeGrant("TR_BULK_0"), true);
    const repeatFirst = store.grantAlipay(owner.address, "TR_BULK_0", 10);
    assert.equal(repeatFirst.idempotent, true);
    assert.equal(repeatFirst.alreadyGranted, true);
    assert.equal(repeatFirst.granted, 0);
  } finally {
    testSvc.stop();
    testSrv.closeAllConnections();
    testSrv.close();
    gwServer.closeAllConnections();
    gwServer.close();
  }
});
