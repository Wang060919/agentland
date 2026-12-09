// One agent service hosting many agents (AGENT_TENANTS=on), on the native Alipay escrow ledger:
// each owner's agent keeps to itself, the ledger decides which agents run, a session key can spend for
// its own agent only, and with the switch off the service is what it always was.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createLocalLedger } from "../exchange/ledger/client.mjs";
import { CNY_ASSET, LEDGER_ID, ZERO_ACCOUNT, accountFromKey, generateSecretKey, sha256Hex } from "../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../exchange/ledger/dev-keys.mjs";
import { startServices } from "../stack/services.mjs";
import { explainError } from "./brain.mjs";
import { createComputerPool, createModelPool } from "./pools.mjs";
import { signInMessage } from "./sign-in.mjs";
import { DEV_OPERATOR_SEED, agentIdOf, deriveOperator, operatorSeed, tenantsOn } from "./tenants.mjs";

const CATALOG = [
  { id: "wordlink-inference", name: "WordLink 推理", nameEn: "WordLink Inference", assetType: "Model", pricingModel: "PerCall", provider: "wordlink", local: { priceUnits: 2000, fingerprintLabel: "w1" } },
];
const ALL_TYPES = 31;
const until = async (what, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (await what()) return true; await new Promise(r => setTimeout(r, 20)); } return false; };

/** Two owners, each with an agent of their own (numbers the web app would pick). */
const A = { id: 900001n, owner: accountFromKey(generateSecretKey()) };
const B = { id: 900002n, owner: accountFromKey(generateSecretKey()) };
let stack, dir, services = null, base = null;
const logs = [];

// ── the stand-in for the model ──────────────────────────────────────────────────────────────────
const queries = [];
const holds = [];
function runQuery({ prompt, options }) {
  const q = { agent: /AgentLand agent #(\d+)/.exec(options.systemPrompt)?.[1] ?? null, got: [], closed: false };
  queries.push(q);
  const it = (async function* () {
    for await (const m of prompt) {
      if (q.closed) return;
      const text = typeof m.message.content === "string" ? m.message.content : JSON.stringify(m.message.content);
      q.got.push(text);
      if (text.includes("[hold]")) await new Promise(resolve => holds.push(resolve));
      yield { type: "result", subtype: "success", duration_ms: 1 };
    }
  })();
  return Object.assign(it, { close: () => { q.closed = true; }, interrupt: async () => {} });
}
const toldTo = agentId => queries.filter(q => q.agent === String(agentId)).flatMap(q => q.got);

// ── talking to the service like the web app ──────────────────────────────────────────────────────
async function api(method, p, { token = null, body } = {}) {
  const r = await fetch(`${base}${p}`, { method, headers: { ...(token && { authorization: `Bearer ${token}` }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* a file */ }
  return { status: r.status, body: json, text };
}
const get = (p, token) => api("GET", p, { token });
const post = (p, body, token) => api("POST", p, { token, body });
/** Sign in once with an Ed25519 account, the way the web app does. */
async function signIn(account, agentId) {
  const asked = (await post("/auth/challenge", { address: account.address, ...(agentId !== undefined && { agentId: String(agentId) }) })).body;
  const r = await post("/auth/login", { address: account.address, nonce: asked.nonce, signature: await account.signMessage({ message: signInMessage({ ...asked, site: base }) }) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { ...r.body, asked };
}
async function stream(p, token) {
  const ctl = new AbortController();
  const r = await fetch(`${base}${p}`, { headers: { authorization: `Bearer ${token}` }, signal: ctl.signal });
  if (r.status !== 200) return { status: r.status, body: await r.json(), events: [], ended: () => true, close() {} };
  const events = [];
  let ended = false, buf = "";
  (async () => {
    const reader = r.body.getReader(), dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        for (let i; (i = buf.indexOf("\n\n")) >= 0;) {
          for (const line of buf.slice(0, i).split("\n")) if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)));
          buf = buf.slice(i + 2);
        }
      }
    } catch { /* closed */ }
    ended = true;
  })();
  return { status: 200, events, ended: () => ended, close: () => ctl.abort() };
}

// ── the ledger ───────────────────────────────────────────────────────────────────────────────────
const read = (functionName, args) => stack.client.read(functionName, args);
const balanceOf = who => stack.client.balanceOf(who);
async function budgetFor(who, operator) {
  const now = BigInt(stack.engine.nowSec());
  await stack.client.write(who.owner, "setMandate", [who.id, operator, CNY_ASSET, 2_000_000n, 500_000n, 1_000_000n, now + 86_400n, ALL_TYPES]);
}
async function tryOrder(from, agentId, label) {
  try {
    const out = await stack.client.write(from, "createOrder", [BigInt(stack.listings[0].ledgerListingId), agentId, 0n, 1, sha256Hex(label), 600n, 600n]);
    return { status: "success", ...out };
  } catch (error) {
    return { status: "reverted", error };
  }
}

function serviceEnv(extra = {}) {
  return { ANTHROPIC_API_KEY: "test", AGENT_COMPUTER: "off", AGENT_SANDBOX: "off", WORLD_LINK: "off", ...extra };
}
async function startAgentService(env, stateDir) {
  return startServices({
    env, ledger: stack.client, ledgerEngine: stack.engine, listings: stack.listings,
    accounts: stack.accounts, signers: [stack.accounts.provider], agentIds: AGENT_IDS, ports: { gateway: 0, agent: 0, auditor: 0 },
    connect: { network: "local" }, stateDir, brainOverrides: { runQuery }, log: line => logs.push(String(line)),
  });
}

before(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "tenants-"));
  stack = createLocalLedger({ listings: CATALOG });
  for (const who of [A, B]) {
    stack.engine.setAgentOwner(stack.accounts.platform.accountId, who.id, who.owner.address);
    await stack.client.demoCredit(who.owner.address, 100_000_000n);
  }
});
after(async () => {
  await services?.stop();
  await stack?.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("session keys: one per agent, from the seed and this ledger; no seed only in local mode", () => {
  const at = { seed: "s".repeat(40), ledgerId: LEDGER_ID, agentId: 900001n };
  const key = deriveOperator(at).address;
  assert.equal(deriveOperator({ ...at }).address, key, "the same agent gets the same key after a restart");
  for (const change of [{ agentId: 900002n }, { ledgerId: "agentland-alipay-v2" }, { seed: "t".repeat(40) }]) {
    assert.notEqual(deriveOperator({ ...at, ...change }).address, key, `a different ${Object.keys(change)[0]} gives a different key`);
  }
  const said = [];
  assert.equal(operatorSeed({}, { local: true, log: t => said.push(t) }), DEV_OPERATOR_SEED);
  assert.match(said.join("\n"), /development seed/, "the log says the local keys are not secret");
  assert.throws(() => operatorSeed({}, { local: false, log: () => {} }), /AGENT_OPERATOR_SEED/);
  assert.throws(() => operatorSeed({ AGENT_OPERATOR_SEED: "short" }, { local: false, log: () => {} }), /AGENT_OPERATOR_SEED/);
  assert.equal(operatorSeed({ AGENT_OPERATOR_SEED: `${"x".repeat(32)}  # a comment` }, { local: false }), "x".repeat(32));
  assert.equal([tenantsOn({}), tenantsOn({ AGENT_TENANTS: "off" }), tenantsOn({ AGENT_TENANTS: "on" }), tenantsOn({ AGENT_TENANTS: "ON # yes" })].join(), "false,false,true,true");
  assert.deepEqual(["61", "007", "x", "1e3", "", "1".repeat(31)].map(agentIdOf), ["61", "7", null, null, null, null]);
});

test("the site's pools: idle model processes make room, busy ones never; one computer per owner, a few on the site", async () => {
  const sessions = n => Array.from({ length: n }, (_, i) => ({ usedAt: i, idle: true, paused: false }));
  const member = list => ({ live: () => list.filter(s => !s.paused).map(s => ({ ...s, pause: () => { s.paused = true; } })) });
  const models = createModelPool({ max: 3 });
  const mine = sessions(2), theirs = sessions(1);
  models.join(member(mine)); models.join(member(theirs));
  assert.equal(models.room(), true, "the oldest idle process goes");
  assert.deepEqual([mine[0].paused, mine[1].paused, theirs[0].paused], [true, false, false]);
  for (const s of [...mine, ...theirs]) { s.paused = false; s.idle = false; }
  assert.equal(models.room(), false, "every process is in the middle of a turn: nothing is stopped for a new one");
  assert.deepEqual([...mine, ...theirs].map(s => s.paused), [false, false, false]);
  const busy = models.busy();
  assert.equal(busy.code, "models_busy"); assert.match(busy.zh, /3/); assert.match(busy.en, /3 conversations/);

  const stopped = [];
  const pc = (owner, list) => ({ owner: () => owner, running: () => list.filter(c => !stopped.includes(c.id)), stop: async id => { stopped.push(id); } });
  const computers = createComputerPool({ max: 2, perOwner: 1 });
  const alice = [{ id: "a1", usedAt: 1, inUse: false, starting: false }];
  const bob = [{ id: "b1", usedAt: 2, inUse: true, starting: false }];
  const a = pc("alice", alice), b = pc("bob", bob);
  computers.join(a); computers.join(b);
  await computers.admit(a, "a2");
  assert.deepEqual(stopped, ["a1"], "the owner's other computer goes to sleep first");
  alice[0].inUse = true; stopped.length = 0;
  await assert.rejects(computers.admit(a, "a2"), e => e.code === "computer_in_use" && /一台/.test(e.zh) && /one at a time/.test(e.en));
  const carol = pc("carol", []);
  computers.join(carol);
  await assert.rejects(computers.admit(carol, "c1"), e => e.code === "computers_busy" && e.status === 503 && e.retryAfter > 0 && /2/.test(e.zh));
  assert.deepEqual(stopped, [], "a refusal stops nothing");
});

test("switch off: the service is the one it always was", async () => {
  const off = await startAgentService(serviceEnv(), path.join(dir, "off"));
  base = off.agentUrl;
  try {
    assert.equal(off.tenants, null);
    const health = await get("/health");
    assert.deepEqual(Object.keys(health.body), ["ok", "decisions", "chat"], "health as before, nothing about other agents");
    assert.equal((await get("/agents")).status, 401, "no /agents route: like any unknown route, it is closed");
    assert.equal((await get("/profile")).body.name, "Dotti");
    assert.equal((await get("/life")).body.buyerAgentId, String(AGENT_IDS.buyer));
    const owner = await signIn(stack.accounts.buyerOwner);
    assert.equal(owner.role, "owner");
    const visitor = await signIn(A.owner);
    assert.equal(visitor.role, "customer", "any other account is a customer of Dotti, as before");
    assert.equal((await get("/agents", owner.token)).status, 404);
    assert.equal((await get(`/agents/${A.id}/operator`, owner.token)).status, 404);
    const r = await post("/chat", { session: "owner", text: "hello Dotti" }, owner.token);
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.ok(await until(() => toldTo(AGENT_IDS.buyer).includes("hello Dotti")));
  } finally {
    await off.stop();
  }
});

test("switch on: Dotti stays where it was; the others are under /agents/<id>, and only once enabled", async () => {
  services = await startAgentService(serviceEnv({ AGENT_TENANTS: "on", AGENT_LIVE_MAX: "1" }), path.join(dir, "on"));
  base = services.agentUrl;
  await services.tenants.ready();
  assert.match(logs.join("\n"), /AGENT_OPERATOR_SEED is not set/, "the log says the local session keys come from the development seed");
  assert.equal(services.agent.buyerAgentId, AGENT_IDS.buyer);
  assert.equal((await get("/profile")).body.name, "Dotti", "the unprefixed routes are Dotti's");
  assert.equal((await get("/life")).body.buyerAgentId, String(AGENT_IDS.buyer));
  const health = (await get("/health")).body;
  assert.deepEqual([health.agents.hosted, health.models.max, health.computers.max], [1, 1, 3]);

  const listed = (await get("/agents")).body.agents;
  assert.deepEqual(listed.map(a => [a.id, a.name, a.owner, a.platform]), [[String(AGENT_IDS.buyer), "Dotti", stack.accounts.buyerOwner.address, true]]);
  assert.equal(listed[0].life.visitor, true, "everybody sees what a visitor sees");
  assert.deepEqual((await get(`/agents/${AGENT_IDS.buyer}/operator`)).body, { agentId: String(AGENT_IDS.buyer), operator: stack.accounts.operator.address, enabled: true });
  for (const who of [A, B]) {
    who.key = deriveOperator({ seed: DEV_OPERATOR_SEED, ledgerId: stack.ledgerId, agentId: who.id });
    assert.deepEqual((await get(`/agents/${who.id}/operator`)).body, { agentId: String(who.id), operator: who.key.address, enabled: false });
  }
  assert.notEqual(A.key.address, B.key.address);
  const notYet = await get(`/agents/${A.id}/profile`);
  assert.equal(notYet.status, 404);
  assert.equal(notYet.body.error, "agent_not_enabled");
  assert.ok(notYet.body.zh && notYet.body.en, "said in both languages");
  const bad = await get("/agents/abc/profile");
  assert.deepEqual([bad.status, bad.body.error, !!bad.body.zh, !!bad.body.en], [400, "bad_agent", true, true]);
});

test("an owner enables their agent by signing a budget for its session key, and it wakes", async () => {
  await budgetFor(A, A.key.address);
  await budgetFor(B, B.key.address);
  await services.tenants.sync();
  assert.deepEqual(services.tenants.enabled().sort(), [String(A.id), String(B.id)]);
  assert.ok(services.tenants.awake().includes(String(A.id)) && services.tenants.awake().includes(String(B.id)), "enabled just now: awake");
  const listed = (await get("/agents")).body.agents;
  assert.deepEqual(listed.map(a => [a.id, a.owner, a.platform]), [[String(AGENT_IDS.buyer), stack.accounts.buyerOwner.address, true], [String(A.id), A.owner.address, false], [String(B.id), B.owner.address, false]]);
  assert.equal(listed[1].name, `Agent #${A.id}`);
  assert.equal(listed[1].life.wallet, A.key.address);
  assert.equal(listed[1].life.visitor, true);
  assert.equal((await get(`/agents/${A.id}/profile`)).body.name, `Agent #${A.id}`, "its public routes answer now");
  // a budget signed for some other key does not enable anything
  const stranger = accountFromKey(generateSecretKey());
  const C = { id: A.id, owner: A.owner };
  await budgetFor(C, stranger.address);
  await services.tenants.sync();
  assert.deepEqual(services.tenants.enabled().sort(), [String(A.id), String(B.id)]);
});

test("two owners' agents keep apart: conversations, files, diary and computer", async () => {
  const a = await signIn(A.owner, A.id), b = await signIn(B.owner);
  assert.equal(a.asked.agentId, String(A.id));
  assert.equal(b.asked.agentId, String(AGENT_IDS.buyer));
  A.token = a.token; B.token = b.token;
  assert.deepEqual((await get(`/agents/${A.id}/me`, A.token)).body, { agentId: String(A.id), address: A.owner.address, role: "owner" });
  assert.equal((await get(`/agents/${A.id}/me`, B.token)).body.role, null);
  assert.equal((await get(`/agents/${AGENT_IDS.buyer}/me`, B.token)).body.role, "customer", "Dotti takes customers, as before");
  assert.equal((await get(`/agents/${A.id}/me`)).status, 401);

  // conversations
  assert.equal((await post(`/agents/${A.id}/chat`, { session: "owner", text: "hello A" }, A.token)).status, 202);
  assert.ok(await until(() => toldTo(A.id).includes("hello A")), "A's message reached A's brain");
  assert.equal((await post(`/agents/${B.id}/chat`, { session: "owner", text: "hello B" }, B.token)).status, 202);
  assert.ok(await until(() => toldTo(B.id).includes("hello B")), "B's reached B's: the pool of one let A's idle process go");
  assert.equal(toldTo(A.id).includes("hello B") || toldTo(B.id).includes("hello A"), false);
  const intrude = await post(`/agents/${A.id}/chat`, { session: "owner", text: "B writes to A" }, B.token);
  assert.equal(intrude.status, 403);
  assert.equal(intrude.body.error, "owner_only");
  assert.equal((await get(`/agents/${A.id}/chat/sessions`, B.token)).status, 403);
  assert.equal((await stream(`/agents/${A.id}/chat/events?session=owner`, B.token)).status, 403);
  const mine = await stream(`/agents/${A.id}/chat/events?session=owner`, A.token);
  assert.ok(await until(() => mine.events.some(e => e.type === "ready")));
  mine.close();
  assert.ok(mine.events.some(e => e.type === "user" && e.text === "hello A"));
  const theirs = await stream(`/agents/${B.id}/chat/events?session=owner`, B.token);
  assert.ok(await until(() => theirs.events.some(e => e.type === "ready")));
  theirs.close();
  assert.equal(theirs.events.some(e => e.text === "hello A"), false, "B's conversation has nothing of A's");
  assert.equal((await post("/chat", { session: "owner", text: "anything" }, A.token)).status, 202, "without a prefix it is Dotti, and A's account is a customer there");

  // files
  assert.equal((await post(`/agents/${A.id}/work/write`, { session: "owner", path: "notes/plan.md", text: "A's plan" }, A.token)).status, 200);
  assert.equal((await get(`/agents/${A.id}/work/file?session=owner&path=notes/plan.md`, A.token)).text, "A's plan");
  assert.equal((await get(`/agents/${A.id}/work/file?session=owner&path=notes/plan.md`, B.token)).status, 403);
  assert.equal((await get(`/agents/${B.id}/work/file?session=owner&path=notes/plan.md`, B.token)).status, 404, "B's workspace is another folder");
  assert.equal((await get(`/agents/${A.id}/work/list?session=owner&dir=`, B.token)).status, 403);
  const onDisk = path.join(dir, "on", "agents", String(A.id), "workspaces");
  assert.ok(existsSync(onDisk), "A's files are under agent/.state/agents/<id>/");
  assert.equal(existsSync(path.join(dir, "on", "agents", String(B.id), "workspaces", "owner", "notes", "plan.md")), false);

  // diary
  await services.tenants.get(A.id).life.tick();
  const ownView = (await get(`/agents/${A.id}/life`, A.token)).body;
  assert.ok(ownView.diary.length > 0, "A's owner reads A's diary");
  assert.equal(ownView.visitor, undefined);
  const peek = (await get(`/agents/${A.id}/life`, B.token)).body;
  assert.deepEqual([peek.visitor, peek.diary.length], [true, 0], "B's owner sees A as any visitor does");
  assert.equal((await get(`/agents/${B.id}/life`, B.token)).body.diary.length, 0, "B's diary is its own");
  const lifeFile = path.join(dir, "on", "agents", String(A.id), "ledgers", stack.ledgerId.toLowerCase(), "life.json");
  assert.ok(existsSync(lifeFile));
  assert.notEqual(readFileSync(lifeFile, "utf8"), "");

  // computer
  assert.equal((await get(`/agents/${A.id}/computer?session=owner`, B.token)).status, 403);
  assert.equal((await post(`/agents/${A.id}/computer/wake`, { session: "owner" }, B.token)).status, 403);
  assert.equal((await get(`/agents/${A.id}/computer?session=owner`, A.token)).status, 200);
  assert.equal((await get(`/agents/${A.id}/decisions`, B.token)).status, 403);
  assert.equal((await get(`/agents/${A.id}/credits`, B.token)).status, 403);
});

test("busy: with every model process in the middle of a turn, a new conversation is told so in both languages", async () => {
  assert.equal((await post(`/agents/${A.id}/chat`, { session: "owner", text: "[hold] think hard" }, A.token)).status, 202);
  assert.ok(await until(() => holds.length === 1));
  const r = await post(`/agents/${B.id}/chat`, { session: "owner", text: "me too" }, B.token);
  assert.equal(r.status, 503);
  assert.equal(r.body.error, "models_busy");
  assert.ok(r.body.zh && r.body.en && r.body.retryAfter > 0);
  assert.equal(r.body.message, r.body.en);
  assert.equal((await get(`/agents/${B.id}/credits`, B.token)).body.balance, 99, "the turn that did not start cost nothing");
  holds.shift()();
  const ends = await stream(`/agents/${A.id}/chat/events?session=owner`, A.token);
  assert.ok(await until(() => ends.events.filter(e => e.type === "turn_end").length >= 2));
  ends.close();
  assert.equal((await post(`/agents/${B.id}/chat`, { session: "owner", text: "me too" }, B.token)).status, 202, "once it ended there is room");
});

test("a session key spends for its own agent only: the ledger refuses A's key ordering for B", async () => {
  await stack.client.demoCredit(A.key.address, 10_000_000n);
  const mine = await tryOrder(A.key, A.id, "a-for-a");
  assert.equal(mine.status, "success", "inside its own budget it buys");
  const before = await balanceOf(A.key.address);
  const forB = await tryOrder(A.key, B.id, "a-for-b");
  assert.equal(forB.status, "reverted", "B's owner never signed anything for A's key");
  await assert.rejects(
    stack.client.write(A.key, "createOrder", [BigInt(stack.listings[0].ledgerListingId), B.id, 0n, 1, sha256Hex("a-for-b-2"), 600n, 600n]),
    e => /\((MandateMissing|NoMandate)\)/.test(explainError(e)),
    "the ledger names why: there is no mandate of B's for this key",
  );
  assert.equal(await balanceOf(A.key.address), before, "nothing was paid");
  assert.equal((await read("getMandate", [B.id, A.key.address])).operator, ZERO_ACCOUNT);
});

test("when the owner revokes the budget, the agent stops: its streams end, it is unlisted, its files stay", async () => {
  const open = await stream(`/agents/${A.id}/chat/events?session=owner`, A.token);
  assert.ok(await until(() => open.events.some(e => e.type === "ready")));
  await stack.client.write(A.owner, "revokeMandate", [A.id, A.key.address]);
  await services.tenants.sync();
  assert.deepEqual(services.tenants.enabled(), [String(B.id)]);
  assert.equal(services.tenants.awake().includes(String(A.id)), false);
  assert.ok(await until(() => open.ended()), "the page's event stream ended with it");
  assert.match(logs.join("\n"), new RegExp(`#${A.id} stopped`));
  assert.deepEqual((await get("/agents")).body.agents.map(a => a.id), [String(AGENT_IDS.buyer), String(B.id)]);
  const gone = await get(`/agents/${A.id}/chat/sessions`, A.token);
  assert.deepEqual([gone.status, gone.body.error], [404, "agent_not_enabled"]);
  assert.equal((await get(`/agents/${A.id}/operator`)).body.enabled, false);
  assert.equal((await get(`/agents/${B.id}/chat/sessions`, B.token)).status, 200, "the other agent goes on");
  assert.ok(existsSync(path.join(dir, "on", "agents", String(A.id))), "its files and conversations stay, for when it is enabled again");

  await budgetFor(A, A.key.address);
  await services.tenants.sync();
  assert.equal((await get(`/agents/${A.id}/work/file?session=owner&path=notes/plan.md`, A.token)).text, "A's plan");
  assert.ok((await get(`/agents/${A.id}/chat/sessions`, A.token)).body.conversations.some(c => c.id === "owner"));
});
