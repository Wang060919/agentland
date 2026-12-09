import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { existsSync } from "node:fs";
import { createCredits, customerCredits } from "./credits.mjs";
import { createAgentService, listen } from "./service.mjs";

const dir = mkdtempSync(path.join(os.tmpdir(), "al-credits-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const OWNER = "al_AbCdef0123456789aBcdef0123456789abcd0123";
const SAME = OWNER.toLowerCase();

test("a new wallet starts at the opening balance, and a turn that did not start is refunded", () => {
  const credits = createCredits({ opening: 2 });
  assert.equal(credits.view(OWNER).balance, 2);
  assert.equal(credits.view(SAME).balance, 2);
  assert.equal(credits.spend(OWNER).balance, 1);
  assert.equal(credits.spend(SAME).balance, 0);
  assert.equal(credits.spend(OWNER).error, "credits_exhausted");
  assert.equal(credits.view(OWNER).balance, 0);
  assert.equal(credits.refund(OWNER).balance, 1);
  assert.equal(credits.grant(OWNER, 5).balance, 6);
  assert.equal(credits.spend("not-a-wallet").error, "bad_account");
  assert.equal(credits.grant(OWNER, 0).error, "bad_amount");
});

test("customers: a few turns per wallet, and one daily total however many wallets there are", () => {
  const file = path.join(dir, "customers.json");
  let time = Date.parse("2026-12-03T10:00:00Z");
  const make = () => createCredits({ stateFile: file, opening: 100, customer: { opening: 2, daily: 5 }, now: () => time });
  const credits = make();
  const wallet = i => `al_${String(i).padStart(40, "0")}`, customer = { customer: true };
  // looking at a balance writes nothing down: signing in with a million wallets fills no file
  for (let i = 0; i < 50; i++) assert.equal(credits.view(wallet(i), customer).balance, 2);
  assert.equal(existsSync(file), false);
  // one wallet has its own small balance
  assert.equal(credits.spend(wallet(1), 1, customer).balance, 1);
  assert.equal(credits.spend(wallet(1), 1, customer).balance, 0);
  assert.equal(credits.spend(wallet(1), 1, customer).error, "credits_exhausted");
  // new wallets do not get around the day's total: 2 used, 3 more, then nobody
  for (const i of [2, 3, 4]) assert.equal(credits.spend(wallet(i), 1, customer).ok, true);
  assert.deepEqual([credits.spend(wallet(5), 1, customer).error, credits.view(wallet(5), customer).balance], ["customers_limit", 0]);
  // a turn that did not start gives its place back
  assert.equal(credits.refund(wallet(4), 1, customer).balance, 2);
  assert.equal(credits.spend(wallet(5), 1, customer).ok, true);
  // the owner's ledger is another one, and is not counted in the customers' day
  assert.equal(credits.spend(wallet(5)).balance, 99);
  assert.equal(credits.view(wallet(1)).balance, 100);
  // a restart forgets neither the wallets nor the day
  assert.equal(make().spend(wallet(6), 1, customer).error, "customers_limit");
  // the next day the total starts again; a used-up wallet stays used up
  time += 24 * 3600_000;
  const tomorrow = make();
  assert.equal(tomorrow.spend(wallet(6), 1, customer).ok, true);
  assert.equal(tomorrow.spend(wallet(1), 1, customer).error, "credits_exhausted");
});

test("customer settings are whole numbers, and 0 switches customers' chat off", () => {
  assert.deepEqual(customerCredits({}), { opening: 3, daily: 60 });
  assert.deepEqual(customerCredits({ AGENT_CUSTOMER_CREDITS: "5", AGENT_CUSTOMER_DAILY: "200  # all visitors together" }), { opening: 5, daily: 200 });
  const said = [];
  assert.deepEqual(customerCredits({ AGENT_CUSTOMER_CREDITS: "lots", AGENT_CUSTOMER_DAILY: "-1" }, t => said.push(t)), { opening: 3, daily: 60 });
  assert.equal(said.length, 2);
  const off = createCredits({ customer: { opening: 0, daily: 0 } });
  assert.equal(off.spend("al_" + "a".repeat(40), 1, { customer: true }).error, "credits_exhausted");
});

test("the balance is the same account after a restart", () => {
  const file = path.join(dir, "credits.json");
  const first = createCredits({ stateFile: file, opening: 100 });
  assert.equal(first.spend(OWNER, 3).balance, 97);
  const second = createCredits({ stateFile: file, opening: 100 });
  assert.equal(second.view(OWNER).balance, 97);
  assert.equal(second.view(OWNER).spent, 3);
});

test("talking spends one credit, a busy agent gives it back, and zero stops the model", async () => {
  let calls = 0;
  const brain = { send() { calls += 1; return calls === 1 ? { ok: false, error: "busy" } : { ok: true, turn: calls }; }, close() {} };
  const auth = {
    admit: () => ({ ok: true, headers: {} }),
    authorize: async req => (req.headers.authorization === "Bearer test"
      ? { ok: true, address: OWNER, expiresAt: "2099-01-01T00:00:00.000Z" }
      : { ok: false, status: 401, body: { error: "sign_in_required" } }),
    isDevice: () => false,
  };
  const svc = createAgentService({ buyerAgentId: 61 }, { brain: () => brain, auth, credits: createCredits({ opening: 1 }) });
  const server = await listen(svc.handler, 0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = body => fetch(`${base}/chat`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer test" }, body: JSON.stringify(body) });
  try {
    const busy = await post({ text: "hi" });
    assert.equal(busy.status, 409);
    assert.equal(calls, 1);
    const view = await (await fetch(`${base}/credits`, { headers: { authorization: "Bearer test" } })).json();
    assert.equal(view.balance, 1, "a turn that did not start is not charged");
    const ok = await post({ text: "hi" });
    assert.equal(ok.status, 202);
    assert.equal((await ok.json()).credits, 0);
    const no = await post({ text: "again" });
    assert.equal(no.status, 402);
    assert.equal((await no.json()).error, "credits_exhausted");
    assert.equal(calls, 2, "the model is not started once the balance is zero");
    const stranger = await fetch(`${base}/credits`);
    assert.equal(stranger.status, 401);
  } finally {
    svc.stop();
    server.close();
  }
});
