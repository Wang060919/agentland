import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { accountFromKey, generateSecretKey } from "../ledger/crypto.mjs";
import { loadNodeIdentity } from "../compute/identity.mjs";
import { nodeHelloMessage } from "../trust/receipt.mjs";
import { createNodeHub } from "./nodes.mjs";

const machine = accountFromKey(generateSecretKey()); // the node's own Ed25519 key
const other = accountFromKey(generateSecretKey());
const seller = accountFromKey(generateSecretKey()).accountId;
const LEDGER_ID = "agentland-alipay-test";
const id = machine.accountId;
const listing = { id: "compute-test", ledgerListingId: "7", custom: { kind: "node", nodeId: id } };
const chain = { ledgerId: LEDGER_ID, exchangeAddress: LEDGER_ID };

function hub(opts = {}) {
  let t = 1_000_000;
  const h = createNodeHub({ chain, now: () => t, pollMs: 60, ...opts });
  const join = async ({ nodeId = id, as = machine, owner = seller, signedOwner = owner, nonce = null, info } = {}) => {
    const n = nonce ?? h.challenge({ nodeId })[1].nonce;
    const signature = await as.signMessage({ message: nodeHelloMessage(LEDGER_ID, nodeId, signedOwner, n) });
    return h.register({ nodeId, owner, nonce: n, signature, info });
  };
  return { h, join, tick: ms => { t += ms; } };
}

test("a node proves it holds its own key, with a fresh challenge that works once", async () => {
  const { h, join, tick } = hub();
  assert.equal((await join({ as: other }))[0], 403, "somebody else's key cannot connect as this node");
  assert.equal((await join({ owner: other.accountId, signedOwner: seller }))[0], 403, "the owner is part of what the node signs");
  assert.equal((await join({ nonce: "made-up" }))[0], 401);
  assert.equal((await h.register({ nodeId: "node-a", owner: seller }))[0], 400);
  assert.equal((await h.register({ nodeId: id, owner: "me" }))[0], 400);

  const { nonce } = h.challenge({ nodeId: id })[1];
  const signature = await machine.signMessage({ message: nodeHelloMessage(LEDGER_ID, id, seller, nonce) });
  const [code, body] = await h.register({ nodeId: id, owner: seller, nonce, signature });
  assert.equal(code, 200);
  assert.match(body.token, /^[0-9a-f]{48}$/);
  assert.equal((await h.register({ nodeId: id, owner: seller, nonce, signature }))[0], 401, "a captured handshake cannot be replayed");

  const late = h.challenge({ nodeId: id })[1].nonce;
  tick(61_000);
  assert.equal((await join({ nonce: late }))[0], 401, "a challenge expires");
  assert.equal((await join())[1].token, body.token, "reconnecting keeps the same token");
});

test("a node works for the account it names and no other; what it says about itself is cut to size", async () => {
  const { h, join } = hub();
  assert.equal(h.status(id)[0], 404);
  await join({ info: { runtime: "docker", isolation: "container", cpus: 8, jobKinds: ["run"], harnesses: { builtin: { label: "x".repeat(200), protocol: "openai", verified: true } }, secretField: "dropped" } });
  assert.equal(h.ownerOf(id), seller.toLowerCase());
  assert.equal(h.serves(id, seller), true);
  assert.equal(h.serves(id, other.accountId), false);
  assert.equal(h.serves(id, null), false);
  const [, status] = h.status(machine.accountId.toUpperCase().replace("AL_", "al_"));
  assert.deepEqual(Object.keys(status).sort(), ["info", "nodeId", "online", "owner"], "no token, no network address");
  assert.deepEqual(Object.keys(status.info).sort(), ["cpus", "harnesses", "isolation", "jobKinds", "memoryMb", "platform", "runtime", "sellerModel"]);
  assert.equal(status.info.harnesses.builtin.label.length, 60);

  await join({ owner: other.accountId });
  assert.equal(h.serves(id, seller), false);
  assert.equal(h.serves(id, other.accountId), true);
});

test("a job reaches the node once, with the buyer's secrets; the result is metered in whole minutes", async () => {
  const { h, join } = hub();
  const { token } = (await join())[1];
  assert.equal((await h.next(id, "wrong"))[0], 401);
  assert.deepEqual(await h.next(id, token), [200, {}], "an idle poll ends empty");

  const steps = [];
  const waiting = h.next(id, token);
  const done = h.run({ listing, orderId: "42", input: { kind: "run", code: "print(1)" }, secrets: { apiKey: "sk-buyer" }, units: 3, metering: "minute", onStep: s => steps.push(s) });
  const [, { job }] = await waiting;
  assert.equal(job.orderId, "42");
  assert.deepEqual(job.secrets, { apiKey: "sk-buyer" });
  assert.equal(job.budgetMs, 180_000);
  assert.deepEqual(await h.next(id, token), [200, {}], "the job is handed out exactly once");

  assert.equal(h.progress(id, token, job.id, { step: { tool: "run", label: { zh: "运行", en: "Running" } } })[0], 200);
  assert.equal(h.progress(id, "wrong", job.id, {})[0], 401);
  assert.equal(h.result(id, token, "j-unknown", { ok: true })[0], 404);
  assert.equal(h.result(id, token, job.id, { ok: true, result: { kind: "run", stdout: "1" }, seconds: 61.2 })[0], 200);
  const out = await done;
  assert.equal(out.unitsUsed, 2, "61 seconds is two minutes");
  assert.deepEqual(out.result.metered, { metering: "minute", seconds: 61.2, unitsUsed: 2, unitsPaid: 3 });
  assert.equal(steps[0].label.zh, "运行");
  assert.equal(h.result(id, token, job.id, { ok: true })[0], 404, "a result cannot be posted twice");
});

test("usage never exceeds what was paid; per-call jobs are one unit; failures, leaving and silence stop new work", async () => {
  const { h, join, tick } = hub();
  const { token } = (await join())[1];
  const run = (units, metering, seconds, ok = true) => {
    const p = h.run({ listing, orderId: "1", input: {}, units, metering });
    return h.next(id, token).then(([, { job }]) => { h.result(id, token, job.id, ok ? { ok, result: {}, seconds } : { ok: false, error: "boom" }); return p; });
  };
  assert.equal((await run(2, "minute", 500)).unitsUsed, 2, "capped at the minutes paid for");
  assert.equal((await run(5, "minute", 0.2)).unitsUsed, 1, "a started minute is a minute");
  assert.equal((await run(1, "call", 30)).unitsUsed, 1);
  await assert.rejects(run(1, "minute", 1, false), /boom/);

  const abort = new AbortController();
  const cancelled = h.run({ listing, orderId: "2", input: {}, units: 1, metering: "minute", signal: abort.signal });
  const [, { job }] = await h.next(id, token);
  abort.abort();
  await assert.rejects(cancelled, /cancelled by the buyer/);
  assert.deepEqual((await h.next(id, token))[1], { cancel: [job.id] });

  assert.equal(h.leave(id, "wrong")[0], 401);
  assert.equal(h.leave(id, token)[0], 200);
  assert.equal(h.online(id), false);
  assert.equal(h.ownerOf(id), seller.toLowerCase(), "it is remembered, just offline");
  await join();
  assert.equal(h.online(id), true);
  tick(60_000);
  assert.equal(h.online(id), false);
  await assert.rejects(h.run({ listing, orderId: "3", input: {}, units: 1, metering: "minute" }), /offline/);
});

test("the machine's identity is created once, kept private, and is the node id", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "node-id-"));
  try {
    const file = path.join(dir, "sub/node.key.json");
    const first = loadNodeIdentity(file);
    assert.equal(first.created, true);
    assert.equal(first.nodeId, first.account.accountId);
    assert.equal(statSync(file).mode & 0o077, 0, "only its owner can read it");
    const again = loadNodeIdentity(file);
    assert.deepEqual([again.created, again.nodeId], [false, first.nodeId]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
