// Hosted agents are tasks: pay → 202 → follow → collect with the buyer's signature.
// A scripted runner stands in for the model so the lifecycle and the money can be checked exactly.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { AGENT_IDS, createLocalLedger } from "../ledger/client.mjs";
import { CNY_ASSET, ZERO_ACCOUNT } from "../ledger/crypto.mjs";
import { ASSET_TYPES, ORDER_STATUS } from "../ledger/types.mjs";
import { packFingerprint } from "../providers/hosted-agent.mjs";
import { taskAuthMessage } from "../trust/receipt.mjs";
import { createLedgerAdapter } from "./ledger-adapter.mjs";
import { createGateway, startServer } from "./gateway.mjs";
import { payAndInvoke } from "./client.mjs";

let stack, server, base, wallet;
const PACK = { instructions: "Check the resume with the script, then write out/report.md in the fixed structure.", references: [{ name: "rubric.md", text: "Quantified results are worth thirty points out of one hundred." }], scripts: [{ name: "score.mjs", code: "console.log(1)" }] };
const PRICE = 5000n;
const order = id => stack.client.getOrder(BigInt(id));
const statusOf = async id => ORDER_STATUS[Number((await order(id)).status)];
const budget = async () => (await stack.client.remainingBudget(AGENT_IDS.buyer, stack.accounts.operator.accountId))[0];
const post = async (path, body, headers = {}) => { const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

const runner = {
  async run({ input, units, onStep, signal }) {
    onStep({ at: 1, tool: "read_file", label: { zh: "读取 in/resume.txt", en: "Reading in/resume.txt" } });
    if (input.task === "slow") await new Promise((resolve, reject) => { const t = setTimeout(resolve, 8000); signal.addEventListener("abort", () => { clearTimeout(t); reject(new Error("cancelled by the buyer")); }); });
    if (input.task === "over") throw new Error(`not finished within the ${units}-step budget`);
    if (input.task === "boom") throw new Error("the hosted agent stopped (script crashed)");
    onStep({ at: 2, tool: "write_file", label: { zh: "写入 out/report.md", en: "Writing out/report.md" } });
    return { result: { text: `done: ${input.task}`, artifacts: [{ name: "report.md", bytes: 4, sha256: "0".repeat(64), text: "# ok" }], usage: { steps: 2, maxSteps: units } }, unitsUsed: 2 };
  },
};

before(async () => {
  stack = createLocalLedger({ listings: [{ id: "seed", name: "Seed", assetType: "Skill", pricingModel: "PerCall", provider: "echo", local: { priceUnits: 1000 } }] });
  const chain = createLedgerAdapter(stack.client);
  const signers = { [stack.accounts.provider.accountId]: stack.accounts.provider };
  server = await startServer(createGateway({ listings: [...stack.listings], chain, providers: { echo: async input => ({ result: { echo: input }, unitsUsed: 1 }) }, signers, runner }), 0);
  base = `http://127.0.0.1:${server.address().port}`;
  wallet = { ledger: stack.client, account: stack.accounts.operator };
  const { result: listingId } = await stack.client.write(stack.accounts.provider, "publishListing", [AGENT_IDS.provider, ASSET_TYPES.indexOf("Skill"), 0, 0, packFingerprint(PACK), CNY_ASSET, PRICE, 0, ZERO_ACCOUNT, "custom://resume-agent", "data:,"]);
  await stack.client.write(stack.accounts.provider, "depositStake", [listingId, 1_000_000n]);
  const entry = { id: "resume-agent", name: "简历体检", nameEn: "Resume Check-up", ledgerListingId: listingId.toString() };
  assert.equal((await post("/listings/register", { ...entry, custom: { kind: "agent", pack: { ...PACK, instructions: "tampered" } } })).body.error, "content_does_not_match_fingerprint");
  assert.equal((await post("/listings/register", { ...entry, custom: { kind: "agent", pack: { ...PACK, scripts: [{ name: "x.sh", code: "ls" }] } } })).body.error, "invalid_pack");
  assert.equal((await post("/listings/register", { ...entry, custom: { kind: "agent", pack: PACK, defaultUnits: 6 } })).status, 201);
});
after(async () => { server?.close(); await stack?.stop(); });

test("the catalog says a hosted agent is behind the listing and nothing about its pack", async () => {
  const raw = await (await fetch(`${base}/listings`)).text();
  const listed = JSON.parse(raw).listings.find(l => l.id === "resume-agent");
  assert.deepEqual(listed.custom, { kind: "agent", references: 1, scripts: 1, defaultUnits: 6 });
  assert.equal(listed.unit, "step");
  assert.ok(!raw.includes("fixed structure") && !raw.includes("thirty points") && !raw.includes("console.log"));
  const quote = await post("/invoke/resume-agent", { buyerAgentId: String(AGENT_IDS.buyer), input: { task: "x" } });
  assert.equal(quote.status, 402);
  assert.equal(quote.body.quote.units, 6);
  assert.equal(quote.body.quote.amount, String(PRICE * 6n));
});

test("task runs to completion: progress is public, the result needs the buyer's signature, only used steps are charged", async () => {
  const before = await budget();
  const seen = [];
  const out = await payAndInvoke({ gatewayUrl: base, listingId: "resume-agent", buyerAgentId: AGENT_IDS.buyer, input: { task: "check my resume" }, units: 5, nonce: "a", wallet, onProgress: t => seen.push(t.status) });
  assert.equal(out.verified, true);
  assert.equal(out.result.text, "done: check my resume");
  assert.equal(out.result.artifacts[0].name, "report.md");
  assert.equal(out.unitsUsed, 2);
  assert.equal(seen.at(-1), "completed");

  const pub = await (await fetch(`${base}/tasks/${out.orderId}`)).json();
  assert.equal(pub.status, "completed");
  assert.deepEqual(pub.steps.map(s => s.tool), ["read_file", "write_file"]);
  assert.equal(pub.stepsUsed, 2);
  assert.ok(!JSON.stringify(pub).includes("done: check"));

  const stranger = await stack.accounts.fakeProvider.signMessage({ message: taskAuthMessage(stack.ledgerId, out.orderId) });
  assert.equal((await post(`/tasks/${out.orderId}/result`, { signature: stranger })).status, 403);
  assert.equal((await post(`/tasks/${out.orderId}/result`, {})).status, 403);
  const replay = await post("/invoke/resume-agent", { buyerAgentId: String(AGENT_IDS.buyer), input: { task: "check my resume" }, units: 5, nonce: "a" }, { "x-payment-order": String(out.orderId) });
  assert.equal(replay.body.result, undefined);

  assert.equal(Number((await order(out.orderId)).unitsUsed), 2);
  assert.equal(await budget(), before - PRICE * 5n);
  await stack.client.confirmDelivery(out.orderId, stack.accounts.operator);
  assert.equal(await budget(), before - PRICE * 2n);
});

test("cancel: the buyer stops a running task and is refunded in full", async () => {
  const before = await budget();
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 400);
  const out = await payAndInvoke({ gatewayUrl: base, listingId: "resume-agent", buyerAgentId: AGENT_IDS.buyer, input: { task: "slow" }, units: 4, nonce: "b", wallet, signal: stop.signal });
  assert.equal(out.failed, true);
  assert.equal(out.task.status, "cancelled");
  assert.equal(out.refunded, true);
  assert.equal(await statusOf(out.orderId), "Rejected");
  assert.equal(await budget(), before);
});

test("over budget or crashed: the task ends expired / failed and nothing is charged", async () => {
  const before = await budget();
  const over = await payAndInvoke({ gatewayUrl: base, listingId: "resume-agent", buyerAgentId: AGENT_IDS.buyer, input: { task: "over" }, units: 3, nonce: "c", wallet });
  assert.equal(over.task.status, "expired");
  assert.match(over.message, /3-step budget/);
  const boom = await payAndInvoke({ gatewayUrl: base, listingId: "resume-agent", buyerAgentId: AGENT_IDS.buyer, input: { task: "boom" }, units: 3, nonce: "d", wallet });
  assert.equal(boom.task.status, "failed");
  assert.equal(await statusOf(boom.orderId), "Rejected");
  assert.equal(await budget(), before);
});

test("an ordinary call cannot be replayed with a different request to read someone else's result", async () => {
  const out = await payAndInvoke({ gatewayUrl: base, listingId: "seed", buyerAgentId: AGENT_IDS.buyer, input: { q: "mine" }, nonce: "e", wallet });
  assert.equal(out.verified, true);
  const same = await post("/invoke/seed", { buyerAgentId: String(AGENT_IDS.buyer), input: { q: "mine" }, units: 1, nonce: "e" }, { "x-payment-order": String(out.orderId) });
  assert.equal(same.body.idempotentReplay, true);
  const other = await post("/invoke/seed", { buyerAgentId: String(AGENT_IDS.buyer), input: { q: "guess" }, units: 1, nonce: "e" }, { "x-payment-order": String(out.orderId) });
  assert.equal(other.status, 409);
});
