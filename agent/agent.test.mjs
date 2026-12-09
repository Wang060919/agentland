import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createLocalLedger } from "../exchange/ledger/client.mjs";
import { CNY_ASSET } from "../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../exchange/ledger/dev-keys.mjs";
import { ORDER_STATUS } from "../exchange/ledger/types.mjs";
import { createLedgerAdapter } from "../exchange/gateway/ledger-adapter.mjs";
import { createGateway, startServer } from "../exchange/gateway/gateway.mjs";
import { createProviders } from "../exchange/providers/index.mjs";
import { createAgent } from "./agent.mjs";
import { planWithRules, planTask } from "./planner.mjs";
import { scoreCandidates } from "./scorer.mjs";

const ALL = 0b11111;
const item = (id, name, price, rep = null, extra = {}) => ({ id, name, ledgerListingId: "1", active: true, assetType: "Model", pricingModel: "PerCall", price: String(price), stake: "1000000", reputation: rep, settleAsset: CNY_ASSET, ...extra });

test("scorer: cheapest new seller wins, a caught seller is blacklisted, budget and category filter", () => {
  const budget = { total: 5_000_000n, today: 2_000_000n, perOrder: 500_000n, allowedAssetTypes: ALL };
  const real = item("real", "WordLink", 2000);
  const fake = item("fake", "WordLink（冒充者）", 1200, null, { stake: "100000" });
  let s = scoreCandidates([real, fake], { units: 1, budget });
  assert.equal(s.chosen.listing.id, "fake");
  assert.match(s.reason.zh, /便宜 40%/);
  assert.match(s.reason.en, /40% cheaper/);

  s = scoreCandidates([real, { ...fake, reputation: { totalSold: "0", challengesLost: "1", qualityScoreBps: 0 } }], { units: 1, budget });
  assert.equal(s.chosen.listing.id, "real");
  assert.match(s.reason.zh, /被抓过作假 1 次，拉黑/);

  s = scoreCandidates([item("gpu", "GPU", 20000, null, { assetType: "Compute" })], { units: 30, budget });
  assert.equal(s.chosen, null);
  assert.match(s.reason.zh, /超过单笔上限/);
  assert.match(s.reason.en, /per-order cap/);

  s = scoreCandidates([real], { units: 1, budget: { ...budget, allowedAssetTypes: 0b00001 } });
  assert.match(s.reason.zh, /没授权/);

  const proven = item("p", "WordLink", 2500, { totalSold: "5", challengesLost: "0", qualityScoreBps: 10000 });
  s = scoreCandidates([real, proven], { units: 1, budget });
  assert.equal(s.chosen.listing.id, "p", "a proven seller can beat a slightly cheaper unknown");
});

test("rule planner: picks the right category, units and input; pairs look-alike sellers", async () => {
  const catalog = [
    item("wordlink-inference", "WordLink 1.5B Inference", 2000, null, { provider: "wordlink" }),
    item("fake-wordlink", "WordLink 1.5B Inference（冒充者）", 1200, null, { provider: "fake-wordlink" }),
    item("wordlink-weights-license", "WordLink 1.5B Weights License", 5_000_000, null, { pricingModel: "License" }),
    item("pose-session", "RTMPose 姿态识别", 1000, null, { assetType: "Physical", provider: "rtmpose" }),
  ];
  const plan = await planTask("帮我用 ubiquitous 造个英语句子，再盯着我做 20 个深蹲", catalog, null);
  assert.equal(plan.planner, "rules");
  assert.equal(plan.steps.length, 2);
  assert.deepEqual(plan.steps[0].candidateIds.sort(), ["fake-wordlink", "wordlink-inference"]);
  assert.equal(plan.steps[1].units, 20);
  assert.deepEqual(plan.steps[1].input, { exercise: "squat", reps: 20 });
  assert.equal(planWithRules("今天天气怎么样", catalog).steps.length, 0);
});

// ─────────────── end to end on the local Alipay escrow ledger ───────────────

const CATALOG = [
  { id: "wordlink-inference", name: "WordLink 1.5B Inference", assetType: "Model", pricingModel: "PerCall", provider: "wordlink", local: { priceUnits: 2000, fingerprintLabel: "wordlink-1.5b-weights-v1" } },
  { id: "fake-wordlink", name: "WordLink 1.5B Inference（冒充者）", assetType: "Model", pricingModel: "PerCall", provider: "fake-wordlink", local: { priceUnits: 1200, as: "fakeProvider", fingerprintLabel: "wordlink-1.5b-weights-v1", stakeUnits: 100000 } },
  { id: "pose-session", name: "RTMPose 姿态识别", assetType: "Physical", pricingModel: "PerCall", provider: "rtmpose", local: { priceUnits: 1000, delivery: "Async" } },
];
let stack, server, agent;
const exRead = (fn, args) => stack.client.read(fn, args);
const exWrite = (account, fn, args) => stack.client.write(account, fn, args);

before(async () => {
  stack = await createLocalLedger({ listings: CATALOG });
  const chain = createLedgerAdapter(stack.client);
  const listings = CATALOG.map(c => stack.listings.find(l => l.id === c.id));
  const signers = Object.fromEntries([stack.accounts.provider, stack.accounts.fakeProvider].map(a => [a.address.toLowerCase(), a]));
  server = await startServer(createGateway({ listings, chain, providers: createProviders({}), signers }), 0);
  agent = createAgent({
    wallet: { ledger: stack.client, account: stack.accounts.operator },
    gatewayUrl: `http://127.0.0.1:${server.address().port}`,
    buyerAgentId: AGENT_IDS.buyer,
    llm: null,
  });
});
after(async () => { server?.close(); await stack?.stop(); });

test("Dotti buys the cheaper look-alike, it gets caught, and next time Dotti blacklists it", async () => {
  const first = await agent.runTask("帮我用 ubiquitous 造个英语句子");
  assert.equal(first.status, "done", JSON.stringify(first.log));
  const s1 = first.steps[0];
  assert.equal(s1.chosen.id, "fake-wordlink");
  assert.equal(s1.status, "awaiting-review", "new seller's first order is left for the owner");
  assert.equal((await exRead("getDemand", [BigInt(s1.demandId)])).open, false, "ledger demand consumed by the order");
  assert.equal(ORDER_STATUS[Number((await exRead("getOrder", [BigInt(s1.orderId)])).status)], "Delivered");

  // canary / owner catches the impostor
  await exWrite(stack.accounts.buyerOwner, "challenge", [BigInt(s1.orderId), "0x" + "ab".repeat(32)]);
  await exWrite(stack.accounts.platform, "resolveChallenge", [BigInt(s1.orderId), true, ""]);

  const second = await agent.runTask("帮我用 ubiquitous 造个英语句子");
  const s2 = second.steps[0];
  assert.equal(s2.chosen.id, "wordlink-inference");
  assert.match(s2.reason.zh, /排除「WordLink 1\.5B Inference（冒充者）」：被抓过作假/);
  assert.match(s2.reason.en, /excluded .*: caught cheating 1×, blacklisted/);
  assert.ok(second.log.some(l => /需求单/.test(l.zh) && /demand/.test(l.en)));
});

test("a proven seller is auto-confirmed; physical task buys the right number of reps", async () => {
  const warmup = await agent.runTask("盯着我做 12 个深蹲");
  const w = warmup.steps[0];
  assert.equal(w.units, 12);
  assert.equal(w.status, "awaiting-review");
  await exWrite(stack.accounts.buyerOwner, "confirmDelivery", [BigInt(w.orderId)]);

  const again = await agent.runTask("盯着我做 8 个深蹲");
  assert.equal(again.steps[0].status, "settled", "seller now has a clean sale → auto-confirm");
  assert.ok(again.steps[0].confirmTx);
});

test("owner revokes the mandate → Dotti stops buying", async () => {
  await exWrite(stack.accounts.buyerOwner, "revokeMandate", [AGENT_IDS.buyer, stack.accounts.operator.address]);
  const d = await agent.runTask("帮我用 candid 造个英语句子");
  assert.equal(d.steps[0].status, "blocked");
  assert.match(d.steps[0].reason.zh, /撤销或过期/);
  assert.match(d.steps[0].reason.en, /revoked or expired/);
});
