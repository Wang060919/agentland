// The two ends of "what my agent is working on", put together: the agent's link (agent/world-link.mjs) speaking to
// the world's real service (world/service.mjs) over HTTP. Each end has its own tests; this one is about the two
// agreeing on what is signed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LEDGER_ID, accountFromKey, generateSecretKey } from "../exchange/ledger/crypto.mjs";
import { createWorldLink, workMessage as agentSays } from "../agent/world-link.mjs";
import { createAccounts } from "../world/accounts.mjs";
import { createPresence, createWorkBoard, WORK_KINDS } from "../world/presence.mjs";
import { createWorldService, listen } from "../world/service.mjs";
import { workMessage as worldReads } from "../world/sign-in.mjs";
import { DOING, doingOf } from "../agent/coding.mjs";

test("两边签的是同一段话 / both ends put the same lines together", () => {
  for (const doing of [...WORK_KINDS, null]) {
    const p = { ledgerId: LEDGER_ID, agent: "61", doing, at: 1_764_748_800_000 };
    assert.equal(agentSays(p), worldReads(p));
  }
  assert.match(agentSays({ ledgerId: "AgentLand-Test", agent: "7", doing: null, at: 5 }), /Doing: nothing\nAt: 5\nLedger: agentland-test$/);
});

test("Agent 说得出的每一种活，世界都认 / every kind of work the agent can name is one the world shows", () => {
  const named = new Set([...Object.values(DOING), doingOf("browser_click"), doingOf("run_command", { command: "npm test" }), doingOf("write_file", { path: "路演.pptx" }), "helper"]);
  for (const kind of named) assert.ok(WORK_KINDS.includes(kind), kind);
  assert.deepEqual([...named].sort(), [...WORK_KINDS].sort(), "and the world shows no kind that no agent ever names");
});

test("Agent 一开工，世界里就看得到；收工就熄灯 / the agent starts working and the world shows it; it stops and the light goes out", async () => {
  const operator = accountFromKey(generateSecretKey());
  const world = { network: "local", ledgerId: LEDGER_ID, settleAsset: "CNY", land: null };
  const service = createWorldService({ accounts: createAccounts({ stateDir: null }), presence: createPresence(), world, work: createWorkBoard(), speaksFor: async (agent, key) => agent === "61" && key.toLowerCase() === operator.address.toLowerCase(), log: () => {} });
  const server = await listen(service.handler, 0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const working = async () => (await (await fetch(`${url}/presence`)).json()).agents.map(a => [a.id, a.doing]);
  try {
    let doing = null;
    const link = createWorldLink({ url, agent: { account: operator, buyerAgentId: 61n, ledgerId: LEDGER_ID }, life: { activity: () => ({ doing }) } });
    assert.equal(await link.beat(), null);
    assert.deepEqual(await working(), []);
    doing = "code"; assert.deepEqual(await link.beat(), { doing: "code" });
    assert.deepEqual(await working(), [["61", "code"]]);
    doing = "browse"; assert.deepEqual(await link.beat(), { doing: "browse" });
    assert.deepEqual(await working(), [["61", "browse"]]);
    doing = null; assert.deepEqual(await link.beat(), { doing: null });
    assert.deepEqual(await working(), []);

    // an agent whose owner named another key: the world does not show it, and its service carries on
    const stranger = createWorldLink({ url, agent: { account: accountFromKey(generateSecretKey()), buyerAgentId: 61n, ledgerId: LEDGER_ID }, life: { activity: () => ({ doing: "test" }) } });
    assert.equal(await stranger.beat(), null);
    assert.deepEqual(await working(), []);
  } finally { await new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }); }
});
