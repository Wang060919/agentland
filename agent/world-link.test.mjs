// The agent's word to the pixel office about what it is working on (agent/world-link.mjs), with a world that is
// only a list of what it was asked. The real two ends are put together in stack/world-link.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LEDGER_ID, accountFromKey, generateSecretKey, verifyMessage } from "../exchange/ledger/crypto.mjs";
import { createWorldLink, workMessage } from "./world-link.mjs";

function setup({ config = { ledgerId: LEDGER_ID }, answer = () => ({ status: 200, body: { ok: true } }) } = {}) {
  const account = accountFromKey(generateSecretKey());
  const state = { t: 1_000_000, doing: null, asked: [], logs: [] };
  const fetch = async (url, init = {}) => {
    const at = new URL(url).pathname, body = init.body ? JSON.parse(init.body) : null;
    state.asked.push({ method: init.method ?? "GET", at, body });
    const out = at === "/config" ? (typeof config === "function" ? config() : { status: 200, body: config }) : answer(body);
    if (out instanceof Error) throw out;
    const { status, body: data } = "status" in out ? out : { status: 200, body: out };
    return { ok: status >= 200 && status < 300, status, json: async () => data };
  };
  const link = createWorldLink({ url: "http://world.test/", agent: { account, buyerAgentId: 61n, ledgerId: LEDGER_ID }, life: { activity: () => ({ type: "working", doing: state.doing }) }, fetch, now: () => state.t, everyMs: 6000, log: line => state.logs.push(line) });
  const said = () => state.asked.filter(a => a.at === "/agents/activity").map(a => a.body);
  return { account, state, link, said };
}

test("an agent that is not working says nothing at all", async () => {
  const { link, state } = setup();
  assert.equal(await link.beat(), null);
  state.t += 60_000; assert.equal(await link.beat(), null);
  assert.deepEqual(state.asked, []);
});

test("it says what kind of work it is on: when that changes, every few seconds while it lasts, and once when it ends", async () => {
  const { link, state, said, account } = setup();
  state.doing = "code";
  assert.deepEqual(await link.beat(), { doing: "code" });
  assert.deepEqual(state.asked.map(a => `${a.method} ${a.at}`), ["GET /config", "POST /agents/activity"]);
  const first = said()[0];
  assert.deepEqual({ agent: first.agent, operator: first.operator, doing: first.doing, at: first.at }, { agent: "61", operator: account.address, doing: "code", at: 1_000_000 });
  // signed by the agent's Ed25519 session key, over lines that name the agent, the kind, the moment, and the ledger
  assert.equal(await verifyMessage({ address: account.address, message: workMessage({ ledgerId: LEDGER_ID, agent: "61", doing: "code", at: first.at }), signature: first.signature }), true);
  assert.deepEqual(Object.keys(first).sort(), ["agent", "at", "doing", "operator", "signature"], "nothing else leaves: no file, no command, no address");

  state.t += 1500; assert.equal(await link.beat(), null, "the same work, said a moment ago");
  state.t += 1500; state.doing = "browse"; assert.deepEqual(await link.beat(), { doing: "browse" }, "a change is said at once");
  state.t += 6000; assert.deepEqual(await link.beat(), { doing: "browse" }, "still at it: said again so the world does not forget");
  state.doing = null; assert.deepEqual(await link.beat(), { doing: null });
  state.t += 60_000; assert.equal(await link.beat(), null);
  assert.deepEqual(said().map(w => w.doing), ["code", "browse", "browse", null]);
  assert.equal(state.asked.filter(a => a.at === "/config").length, 1, "the world is asked which ledger it is on once");
  // every word is dated later than the one before, even within one millisecond
  const stamps = said().map(w => w.at);
  assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b)); assert.equal(new Set(stamps).size, stamps.length);
});

test("a world on another ledger is never told", async () => {
  const { link, state, said } = setup({ config: { ledgerId: "other-ledger-v2" } });
  state.doing = "code";
  assert.equal(await link.beat(), null);
  state.t += 10_000; assert.equal(await link.beat(), null);
  assert.deepEqual(said(), []);
  assert.equal(state.asked.length, 1);
  assert.match(state.logs.join("\n"), /another ledger/);
});

test("a world that is down or refuses is asked again later, not at every look, and nothing breaks", async () => {
  let down = true;
  const { link, state, said } = setup({ answer: () => (down ? new Error("connect ECONNREFUSED") : { status: 200, body: { ok: true } }) });
  state.doing = "test";
  assert.equal(await link.beat(), null);
  state.t += 1500; assert.equal(await link.beat(), null);
  assert.equal(said().length, 1, "held back for a few seconds after a failure");
  assert.equal(state.logs.length, 1);
  state.t += 6000; assert.equal(await link.beat(), null);
  assert.equal(state.logs.length, 1, "said once that the world is not told, not every time");
  down = false;
  state.t += 6000; assert.deepEqual(await link.beat(), { doing: "test" });
  assert.match(state.logs.at(-1), /again/);

  // the owner named no key for the agent: the world refuses, and is asked again in a minute
  const b = setup({ answer: () => ({ status: 403, body: { error: "not_its_operator" } }) });
  b.state.doing = "code";
  assert.equal(await b.link.beat(), null);
  b.state.t += 30_000; assert.equal(await b.link.beat(), null);
  assert.equal(b.said().length, 1);
  b.state.t += 31_000; await b.link.beat();
  assert.equal(b.said().length, 2);
  assert.match(b.state.logs[0], /not_its_operator/);
});

test("work that ended while the world was away is still taken back once it answers", async () => {
  let down = false;
  const { link, state, said } = setup({ answer: () => (down ? { status: 503, body: { error: "ledger_unavailable" } } : { status: 200, body: { ok: true } }) });
  state.doing = "doc"; await link.beat();
  down = true; state.doing = null; state.t += 1500;
  assert.equal(await link.beat(), null);
  down = false; state.t += 6000;
  assert.deepEqual(await link.beat(), { doing: null });
  assert.deepEqual(said().map(w => w.doing), ["doc", null, null]);
});
