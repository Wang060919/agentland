// The town is a pure function of the exchange's events (world.ts). These cases pin down what the town shows for
// several people's agents dealing with each other: budgets per wallet, orders between agents, and how two agents
// stand with each other afterwards.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";

// world.ts is TypeScript: Node reads it directly from 23.6 on (type stripping). Older Node skips these.
const strips = Boolean(process.features?.typescript);
const { agentsIn, bondOf, reduceWorld, relation, relationsOf } = strips ? await import("./world.ts") : {};
const R = strips ? await import("../../shell/lib/recording.ts") : {};
const test = (name, fn) => nodeTest(name, { skip: !strips && "needs Node 23.6+ to read TypeScript" }, fn);

const SESSION = "al_15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
const OUTSIDE = "al_9965507D1a55bcC2695C58ba16FB37d819B0A4dc";
const NOBODY = "al_0000000000000000000000000000000000000000";
let t = 1_800_000_000;
const ev = (name, args) => ({ name, args, recordSeq: 1n, txHash: "0x", logIndex: 0, timestamp: t++ });

const shop = (listingId, seller, price = 100n) => ev("ListingPublished", { listingId: BigInt(listingId), providerAgentId: BigInt(seller), assetType: 0, pricingModel: 0, fingerprint: "0x", settleAsset: "CNY", price });
const budget = (agent, operator, total) => ev("MandateSet", { buyerAgentId: BigInt(agent), operator, settleAsset: "CNY", totalLimit: total, perOrderLimit: total / 2n, dailyLimit: total, validUntil: 2_000_000_000n, allowedAssetTypes: 31 });
const order = (orderId, listingId, buyer, operator, amount) => ev("OrderCreated", { orderId: BigInt(orderId), listingId: BigInt(listingId), buyerAgentId: BigInt(buyer), operator, requestHash: "0x", amount, units: 1 });
const settle = (orderId, amount) => ev("OrderSettled", { orderId: BigInt(orderId), providerAmount: (amount * 90n) / 100n, collaboratorAmount: (amount * 5n) / 100n, platformAmount: (amount * 5n) / 100n });

test("每个钱包的预算分开记，撤销一个只少一份 / budgets are kept per wallet; revoking one removes only that one", () => {
  const events = [budget(61, SESSION, 1000n), budget(61, OUTSIDE, 300n), shop(1, 60), order(1, 1, 61, OUTSIDE, 100n)];
  let w = reduceWorld(events, events.length);
  const b = w.buyers.get("61");
  assert.equal(b.mandates.size, 2);
  assert.equal(b.total, 1300n);
  assert.equal(b.mandates.get(OUTSIDE.toLowerCase()).spent, 100n);
  assert.equal(b.mandates.get(SESSION.toLowerCase()).spent, 0n);
  assert.equal(w.orders.get("1").operator, OUTSIDE.toLowerCase());

  events.push(ev("MandateRevoked", { buyerAgentId: 61n, operator: OUTSIDE }));
  w = reduceWorld(events, events.length);
  assert.equal(w.buyers.get("61").total, 1000n);
  assert.equal(w.buyers.get("61").hasMandate, true);
  // signing again keeps what was spent
  events.push(budget(61, OUTSIDE, 500n));
  w = reduceWorld(events, events.length);
  assert.equal(w.buyers.get("61").mandates.get(OUTSIDE.toLowerCase()).spent, 100n);
});

test("两个 Agent 之间的交易记成关系：新客、回头客、起过争议 / orders between two agents become a relation", () => {
  const events = [shop(1, 60), order(1, 1, 61, NOBODY, 100n), ev("OrderAccepted", { orderId: 1n }), ev("OrderDelivered", { orderId: 1n, outputHash: "0x", receiptDigest: "0x", reviewBy: 0n }), settle(1, 100n)];
  let w = reduceWorld(events, events.length);
  assert.equal(w.orders.get("1").operator, "owner");
  assert.equal(w.orders.get("1").accepted, true);
  assert.equal(w.listings.get("1").accepted, 1);
  assert.equal(bondOf(relation(w, "61", "60")), "new");
  assert.equal(w.collab, 5n);

  events.push(order(2, 1, 61, NOBODY, 100n), ev("OrderDelivered", { orderId: 2n, outputHash: "0x", receiptDigest: "0x", reviewBy: 0n }), settle(2, 100n));
  w = reduceWorld(events, events.length);
  assert.equal(bondOf(relation(w, "61", "60")), "regular");
  assert.equal(relation(w, "61", "60").volume, 200n);

  events.push(order(3, 1, 61, NOBODY, 100n), ev("OrderDelivered", { orderId: 3n, outputHash: "0x", receiptDigest: "0x", reviewBy: 0n }), ev("OrderChallenged", { orderId: 3n, challenger: NOBODY, evidenceHash: "0x1" }));
  w = reduceWorld(events, events.length);
  assert.equal(bondOf(relation(w, "61", "60")), "dispute");
  assert.deepEqual(relationsOf(w, "60").map(r => r.buyer), ["61"]);
  assert.equal(bondOf(relation(w, "62", "60")), "none");
});

test("拒单：先全额退款再记拒绝，Agent 回家 / a rejected order is refunded in full and the agent goes home", () => {
  const events = [shop(1, 60), order(1, 1, 61, SESSION, 100n)];
  assert.equal(reduceWorld(events, events.length).buyers.get("61").at, "1");
  events.push(ev("OrderRefunded", { orderId: 1n, payer: SESSION, amount: 100n }), ev("OrderRejected", { orderId: 1n }));
  const w = reduceWorld(events, events.length);
  assert.equal(w.orders.get("1").status, "refunded");
  assert.equal(w.orders.get("1").rejected, true);
  assert.equal(w.listings.get("1").rejected, 1);
  assert.equal(w.listings.get("1").open, 0);
  assert.equal(w.buyers.get("61").at, null);
  assert.equal(w.locked, 0n);
  assert.equal(relation(w, "61", "60").refunded, 1);
});

test("按量计费：没用完的部分退回，订单照常结算 / a metered order refunds the unused part and still settles", () => {
  const events = [shop(1, 60), order(1, 1, 61, SESSION, 100n), ev("OrderDelivered", { orderId: 1n, outputHash: "0x", receiptDigest: "0x", reviewBy: 0n }), ev("OrderRefunded", { orderId: 1n, payer: SESSION, amount: 40n }), settle(1, 60n)];
  const w = reduceWorld(events, events.length);
  assert.equal(w.orders.get("1").status, "settled");
  assert.equal(w.orders.get("1").refunded, 40n);
  assert.equal(w.buyers.get("61").spent, 60n);
  assert.equal(w.locked, 0n);
});

test("需求单、托管执行人、提现、平台设置都有落脚处 / demands, executors, withdrawals and platform settings are all kept", () => {
  const events = [
    shop(1, 64),
    ev("ExecutorSet", { listingId: 1n, executor: OUTSIDE }),
    ev("DemandPosted", { demandId: 1n, buyerAgentId: 61n, descriptionHash: "0x", maxPrice: 50n }),
    ev("DemandPosted", { demandId: 2n, buyerAgentId: 61n, descriptionHash: "0x", maxPrice: 80n }),
    ev("DemandClosed", { demandId: 2n }),
    ev("Withdrawal", { account: SESSION, settleAsset: "CNY", amount: 7n }),
    ev("PlatformUpdated", { previous: NOBODY, next: OUTSIDE }),
    ev("StakeParamsUpdated", { minStakeMultiplier: 2, slashMultiplier: 3 }),
  ];
  let w = reduceWorld(events, events.length);
  assert.equal(w.listings.get("1").executor, OUTSIDE);
  assert.deepEqual(w.buyers.get("61").demand, { id: "1", maxPrice: 50n });
  assert.equal(w.demands.get("2").open, false);
  assert.deepEqual(w.withdrawals.map(x => [x.account, x.amount]), [[SESSION.toLowerCase(), 7n]]);
  assert.equal(w.platform, OUTSIDE);
  assert.deepEqual(w.stakeRules, { minStakeMultiplier: 2, slashMultiplier: 3 });
  assert.deepEqual([...w.agents].sort(), ["61", "64"]);
  events.push(ev("ExecutorSet", { listingId: 1n, executor: NOBODY }));
  w = reduceWorld(events, events.length);
  assert.equal(w.listings.get("1").executor, null);
});

test("事件属于哪些 Agent：买家和卖家都算 / an event belongs to both the buyer and the seller", () => {
  const events = [shop(1, 60), order(1, 1, 61, NOBODY, 100n)];
  const w = reduceWorld(events, events.length);
  assert.deepEqual(agentsIn(ev("OrderDelivered", { orderId: 1n }), w).sort(), ["60", "61"]);
  assert.deepEqual(agentsIn(ev("StakeChanged", { listingId: 1n, stake: 5n }), w), ["60"]);
});

test("the recording plays from any point: what the offline demo and the homepage's scenes show", () => {
  const all = R.DEMO_EVENTS;
  for (let i = 0; i <= all.length; i++) reduceWorld(all, i); // a scene can start anywhere in it
  const w = reduceWorld(all, all.length);
  assert.equal(w.listings.size, 4);
  assert.equal(w.orderCount, 3);
  assert.equal(w.caught, 1, "the impostor is caught");
  assert.equal(w.listings.get("4").slashed, 1);
  const hosted = w.buyers.get(R.DEMO_AGENTS.hosted);
  assert.ok(hosted.hasMandate, "the hosted agent buys within a budget");
  assert.equal(hosted.spent, R.DEMO_PRICE["2"] + R.DEMO_PRICE["3"] * 5n, "its two orders came out of the budget");
  assert.equal(w.orders.get("2").operator, "owner", "the auditor's order is paid by its owner");
  assert.equal(w.locked, 0n, "nothing is left in escrow at the end");
  // a missing amount (an older event) reads as zero instead of stopping the town
  assert.doesNotThrow(() => reduceWorld([ev("MandateSet", { buyerAgentId: 9n, operator: SESSION, totalLimit: 5n })], 1));
});
