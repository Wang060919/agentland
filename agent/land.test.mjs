// The pixel office's rooms & plots, managed by asking the agent (docs/GAME.md, docs/AGENT.md), on the
// Alipay escrow & office ledger. No LLM here: tools are called via brain.call and a stand-in browser signs
// owner action cards using owner-actions.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createLocalLedger } from "../exchange/ledger/client.mjs";
import { CNY_ASSET, LAND_ID } from "../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../exchange/ledger/dev-keys.mjs";
import { LAND_RULES, ringPrice } from "../exchange/ledger/types.mjs";
import { createLedgerAdapter } from "../exchange/gateway/ledger-adapter.mjs";
import { createGateway, startServer } from "../exchange/gateway/gateway.mjs";
import { createProviders } from "../exchange/providers/index.mjs";
import { createSkillIntake } from "../exchange/providers/skill-intake.mjs";
import { createAgent } from "./agent.mjs";
import { parseAttachments } from "./attachments.mjs";
import { createBrain } from "./brain.mjs";
import { ownable, reducePlots, ringOf, ringPlots } from "./land.mjs";
import { createLife } from "./life.mjs";
import { OWNER_ACTION_KINDS, callsFor, publishCall } from "./owner-actions.mjs";
import { fmtCny } from "./scorer.mjs";

// ─────────────── pure plot layout & event reduction ───────────────

test("a ring's plots: all of them, each once, the ones beside the boulevards first", () => {
  for (const ring of [3, 4, 9, 64]) {
    const plots = ringPlots(ring);
    assert.equal(plots.length, 8 * ring - 4, `ring ${ring}`);
    assert.equal(new Set(plots.map(([x, y]) => `${x},${y}`)).size, plots.length, "no plot twice");
    assert.ok(plots.every(([x, y]) => ringOf(x, y) === ring && ownable(x, y, LAND_RULES)), "every one is in the ring and can be owned");
  }
  assert.deepEqual(ringPlots(3).slice(0, 8), [[3, 1], [1, 3], [3, -1], [-1, 3], [-3, 1], [1, -3], [-3, -1], [-1, -3]]);
  assert.equal(ownable(0, 5, LAND_RULES), false, "a boulevard");
  assert.equal(ownable(2, -1, LAND_RULES), false, "the public centre");
  assert.equal(ownable(65, 1, LAND_RULES), false, "beyond the edge");
  assert.equal(ownable(1.5, 4, LAND_RULES), false);
});

test("who holds what is replayed from the registry's events", () => {
  const A = "al_AAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa", B = "al_BbbBBBbbbBBbBbbBbbBbbbbBBbBbbbbBbBbbBBbB";
  const ev = (eventName, args) => ({ eventName, args });
  const state = reducePlots([
    ev("PlotClaimed", { x: 3, y: 1, owner: A, ring: 3, price: 50_000_000n }),
    ev("PlotBuilt", { x: 3, y: 1, kind: 1, ref: 7n }),
    ev("PlotClaimed", { x: -4, y: 2, owner: A, ring: 4, price: 42_500_000n }),
    ev("PlotBuilt", { x: 3, y: 1, kind: 0, ref: 0n }),
    ev("PlotBuilt", { x: -4, y: 2, kind: 1, ref: 7n }),
    ev("PlotClaimed", { x: 5, y: 5, owner: B, ring: 5, price: 36_125_000n }),
    ev("PlotBuilt", { x: 5, y: 5, kind: 2, ref: 12n }),
    ev("PlotAsk", { x: 5, y: 5, ask: 80_000_000n }),
    ev("PlotSold", { x: 5, y: 5, from: B, to: A, price: 80_000_000n, fee: 4_000_000n }),
    ev("PlotTransferred", { x: 3, y: 1, from: A, to: B }),
    ev("OwnershipTransferred", { previousOwner: A, newOwner: B }),
  ]);
  const plot = key => { const p = state.plots.get(key); return [p.owner, p.kind, p.ref, p.paid, p.ask]; };
  assert.deepEqual(plot("3,1"), [B.toLowerCase(), 0, "0", 50_000_000n, 0n], "given away: the new owner, nothing on it");
  assert.deepEqual(plot("-4,2"), [A.toLowerCase(), 1, "7", 42_500_000n, 0n], "the home moved here");
  assert.deepEqual(plot("5,5"), [A.toLowerCase(), 0, "0", 80_000_000n, 0n], "sold: cleared, no longer offered, and what the buyer paid");
  assert.deepEqual([...state.homes], [["7", "-4,2"]]);
  assert.deepEqual([...state.shops], []);
});

// ─────────────── on the local Alipay office ledger ───────────────

const CATALOG = [
  { id: "wordlink-inference", name: "WordLink 推理", nameEn: "WordLink Inference", assetType: "Model", pricingModel: "PerCall", provider: "wordlink", local: { priceUnits: 2000, fingerprintLabel: "w1" } },
];
const TAB = "tab-1234abcd";
const U = 1_000_000n;
let stack, gw, agent, life, brain, dir, owner, creator, platform;
const world = { registry: null };
const profile = { name: "Dotti", avatar: false, updatedAt: null };
const studio = { profile: () => ({ ...profile }), save: () => ({ ...profile }) };

const balanceOf = who => stack.client.balanceOf(who);
const plotOf = async (x, y) => { const p = await stack.client.landRead("getPlot", [x, y]); return [p.owner, Number(p.kind), String(p.ref), p.ask]; };
const call = (tool, args) => brain.call("owner", tool, args, { client: TAB });

const page = { seen: [], decide: () => true, forge: null, error: null };
async function sign(kind, params) {
  if (kind === "publish") {
    const c = publishCall(params, platform.address);
    const { txHash: tx, result } = await stack.client.write(owner, c.fn, c.args);
    if (BigInt(params.stake) > 0n) await stack.client.write(owner, "depositStake", [result, BigInt(params.stake)]);
    return { tx, listingId: String(result) };
  }
  let tx;
  for (const c of callsFor(kind, params)) {
    assert.equal(c.on, "land", "everything a land card signs goes to the office land ledger");
    assert.equal(params.registry, LAND_ID, "and the card names the office registry");
    ({ txHash: tx } = await stack.client.landWrite(owner, c.fn, c.args));
  }
  return { tx };
}
function onEvent(e) {
  page.seen.push(e);
  if (e.status !== "waiting") return;
  setTimeout(async () => {
    if (!page.decide(e)) return brain.answer("owner", e.id, false);
    if (e.type === "approval") return brain.answer("owner", e.id, true);
    if (page.forge) return brain.answer("owner", e.id, true, page.forge);
    try { brain.answer("owner", e.id, true, await sign(e.kind, e.params)); }
    catch (error) { page.error = error; brain.answer("owner", e.id, false); }
  }, 0);
}
async function withPage(change, fn) { const was = { ...page }; Object.assign(page, change); try { return await fn(); } finally { Object.assign(page, { decide: was.decide, forge: was.forge }); } }
const cards = () => page.seen.filter(e => e.type === "owner_action" && e.status === "waiting");
const lastCard = () => cards().at(-1);

before(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "land-"));
  stack = await createLocalLedger({ listings: CATALOG, land: true });
  ({ buyerOwner: owner, creator, platform } = stack.accounts);
  world.registry = { id: LAND_ID, address: LAND_ID, settleAsset: CNY_ASSET, rules: { ...LAND_RULES, basePrice: String(LAND_RULES.basePrice), floorPrice: String(LAND_RULES.floorPrice) } };
  const chain = createLedgerAdapter(stack.client);
  gw = await startServer(createGateway({
    listings: [...stack.listings], chain, providers: createProviders({}), signers: { [stack.accounts.provider.address.toLowerCase()]: stack.accounts.provider },
    hosting: platform, intake: createSkillIntake({ config: null }), allowPrivateEndpoints: true, stateFile: path.join(dir, "gateway.json"),
  }), 0);
  agent = createAgent({ wallet: { ledger: stack.client, account: stack.accounts.operator }, gatewayUrl: `http://127.0.0.1:${gw.address().port}`, buyerAgentId: AGENT_IDS.buyer, llm: null });
  life = createLife({ agent, auditorUrl: "http://127.0.0.1:9" });
  brain = createBrain({ agent, life, auditorUrl: "http://127.0.0.1:9", config: { apiKey: "test", baseUrl: null, model: "test" }, stateDir: dir, nameOf: () => profile.name, land: () => world.registry });
  brain.attach({ studio });
  brain.subscribe("owner", 0, onEvent);
});
after(async () => { brain?.close(); gw?.close(); await stack?.stop(); rmSync(dir, { recursive: true, force: true }); });

test("the owner's cards for land are on the fixed list, and every step is for the office land ledger", () => {
  for (const kind of ["land_buy", "land_build", "land_offer", "land_give"]) assert.ok(OWNER_ACTION_KINDS.includes(kind), kind);
  const spot = { x: 4, y: -3 };
  assert.deepEqual(callsFor("land_buy", { ...spot, settleAsset: CNY_ASSET, price: "42500000", from: null, build: null }), [{ on: "land", fn: "claim", args: [4, -3] }]);
  assert.deepEqual(callsFor("land_buy", { ...spot, settleAsset: CNY_ASSET, price: "42500000", from: null, build: { kind: 2, ref: "9" } })[0], { on: "land", fn: "claimAndBuild", args: [4, -3, 2, 9n] });
  assert.deepEqual(callsFor("land_buy", { ...spot, settleAsset: CNY_ASSET, price: "30000000", from: "al_" + "aa".repeat(20), build: { kind: 1, ref: "7" } })[0], { on: "land", fn: "buy", args: [4, -3, 30_000_000n] }, "from an owner: never more than the card's price, and nothing is built in that step");
  assert.deepEqual(callsFor("land_build", { ...spot, kind: 0, ref: "0" }), [{ on: "land", fn: "build", args: [4, -3, 0, 0n] }]);
  assert.deepEqual(callsFor("land_offer", { ...spot, ask: "0" }), [{ on: "land", fn: "setAsk", args: [4, -3, 0n] }]);
  assert.deepEqual(callsFor("land_give", { ...spot, to: "al_" + "bb".repeat(20) }), [{ on: "land", fn: "transfer", args: [4, -3, "al_" + "bb".repeat(20)] }]);
});

test("looking at the land: the rules, what each ring costs, and what the owner holds", async () => {
  const l = await call("look_at_land", {});
  assert.equal(l.error, undefined);
  assert.deepEqual(l.prices.slice(0, 3), [{ ring: 3, price: "50" }, { ring: 4, price: "42.5" }, { ring: 5, price: "36.125" }]);
  assert.deepEqual(l.prices.at(-1), { ring: 28, price: "1" }, "the ladder stops at the first ring that costs the floor");
  assert.match(l.rules.eachRingFurther, /^15% cheaper/);
  assert.match(l.rules.floor, /¥1\.00 from ring 28 to the edge, ring 64/);
  assert.deepEqual(l.ownerWallet, { address: owner.address, holds: "¥950.00" }, "the seed home cost 50 of the owner's 1000");
  assert.deepEqual(l.yours, [{ plot: "(-3, 1)", ring: 3, holds: "your own home", paid: "50" }]);
  assert.equal(l.yourHome, "(-3, 1), ring 3");
  assert.deepEqual(l.offeredByOthers, []);
  assert.equal(l.plotsHeldByAnybody, 2, "the home, and the demo seller's shop");
  assert.equal(l.view.kind, "land");
  assert.deepEqual([l.view.maxRing, l.view.balance, l.view.held, l.view.home, l.view.free, l.view.plot], [64, "¥950.00", 2, { x: -3, y: 1 }, null, null]);
  assert.deepEqual(l.view.yours, [{ x: -3, y: 1, ring: 3, holds: { kind: 1, ref: String(AGENT_IDS.buyer), name: "Dotti", nameEn: "Dotti" }, paid: "50" }]);
});

test("looking for a plot: by budget, by ring, and one plot as the ledger has it", async () => {
  const cheap = await call("look_at_land", { budget: 40 });
  assert.deepEqual([cheap.free.ring, cheap.free.price], [5, "¥36.125"], "the ring closest to the centre that 40 buys");
  assert.deepEqual(cheap.free.plots, ["(5, 1)", "(1, 5)", "(5, -1)", "(-1, 5)", "(-5, 1)", "(1, -5)"]);
  assert.match((await call("look_at_land", { budget: 0.5 })).error, /cheapest land costs ¥1\.00 a plot/);

  const ring3 = await call("look_at_land", { ring: 3 });
  assert.equal(ring3.free.ring, 3);
  assert.ok(!ring3.free.plots.includes("(-3, 1)") && !ring3.free.plots.includes("(-1, -3)"), "held plots are not offered as free");
  assert.match((await call("look_at_land", { ring: 2 })).error, /rings 3 to 64/);
  assert.match((await call("look_at_land", { ring: 65 })).error, /rings 3 to 64/);

  const free = await call("look_at_land", { x: 6, y: -2 });
  assert.deepEqual(free.thePlot, { plot: "(6, -2)", ring: 6, holds: "nothing", worldPrice: fmtCny(ringPrice(6)), status: "free" });
  const shop = await call("look_at_land", { x: -1, y: -3 });
  assert.deepEqual([shop.thePlot.status, shop.thePlot.holds, shop.thePlot.owner], ["held", 'the shop of "WordLink Inference" (listing #1)', stack.accounts.provider.address]);
  assert.equal((await call("look_at_land", { x: -3, y: 1 })).thePlot.status, "yours");

  assert.match((await call("look_at_land", { x: 0, y: 5 })).error, /on a boulevard/);
  assert.match((await call("look_at_land", { x: 1, y: -2 })).error, /public centre/);
  assert.match((await call("look_at_land", { x: 65, y: 1 })).error, /beyond the edge/);
  assert.match((await call("look_at_land", { x: 4 })).error, /both x and y/);
});

test("buying from the world: the owner signs for exactly the price, and the home moves in the same transaction", async () => {
  const had = await balanceOf(owner.address), platformHad = await balanceOf(platform.address), before = cards().length;
  assert.match((await call("buy_land", { x: 4, y: 3, max_price: 40 })).error, /costs ¥42\.50, more than the 40 allowed/);
  assert.match((await call("buy_land", { x: -1, y: -3 })).error, /is not for sale/);
  assert.match((await call("buy_land", { x: -3, y: 1 })).error, /already holds/);
  assert.match((await call("buy_land", { x: 4, y: 3, build: "shop" })).error, /a shop needs listing_id/);
  assert.match((await call("buy_land", { x: 4, y: 3, build: "shop", listing_id: "wordlink-inference" })).error, /not published by the owner's wallet/);
  assert.equal(cards().length, before, "none of that even asks the owner");

  const r = await call("buy_land", { x: 4, y: 3, build: "home", max_price: 45 });
  assert.equal(page.error, null);
  assert.deepEqual([r.done, r.plot, r.ring, r.paid, r.from, r.holds], [true, "(4, 3)", 4, "¥42.50", "the world", "your own home"]);
  const card = lastCard();
  assert.equal(card.kind, "land_buy");
  assert.deepEqual(card.params, {
    owner: owner.address, registry: LAND_ID, settleAsset: CNY_ASSET, x: 4, y: 3, ring: 4, price: "42500000", listPrice: "42500000", from: null,
    build: { kind: 1, ref: String(AGENT_IDS.buyer), name: "Dotti", nameEn: "Dotti" }, movesFrom: { x: -3, y: 1 }, clears: null,
  });
  assert.deepEqual(await plotOf(4, 3), [owner.address, 1, String(AGENT_IDS.buyer), 0n]);
  assert.deepEqual(await plotOf(-3, 1), [owner.address, 0, "0", 0n], "the old plot is still the owner's, and empty");
  assert.equal(had - await balanceOf(owner.address), 42_500_000n, "paid from the owner's own balance");
  assert.equal(await balanceOf(platform.address) - platformHad, 42_500_000n, "a first sale goes to the world in full");
  assert.deepEqual(r.view, { kind: "land-changed", action: "bought", x: 4, y: 3, ring: 4, holds: { kind: 1, ref: String(AGENT_IDS.buyer), name: "Dotti", nameEn: "Dotti" }, price: "¥42.50", from: null });
  assert.equal((await call("look_at_land", {})).yourHome, "(4, 3), ring 4");
  assert.ok(life.snapshot().diary.some(e => /bought the plot at ring 4 \(4, 3\) for ¥42\.50/.test(e.en)), "the diary says so");
});

test("land is never bought with money the owner's account does not hold", async () => {
  const all = await balanceOf(owner.address);
  await stack.client.transfer(owner, creator.address, all - 10n * U);
  try {
    const before = cards().length;
    const r = await call("buy_land", { x: 3, y: 2 });
    assert.match(r.error, /costs ¥50\.00 and the owner's account .* holds ¥10\.00\. Rooms are paid from the owner's own balance, not from your budget/);
    assert.equal(cards().length, before);
  } finally { await stack.client.transfer(creator, owner.address, all - 10n * U); }
});

let shopId, shopRegistryId;
test("the owner's plots: a shop, an offer, clearing, all signed and read back from the ledger", async () => {
  const files = parseAttachments([{ path: "data/cities.csv", text: "city,pop\nBangkok,11" }]);
  const listed = await brain.call("owner", "publish_listing", { offer: "data-pack", name: "城市数据", name_en: "City data", description: "城市人口", description_en: "City populations", price: 0.05, content_file: "cities.csv" }, { client: TAB, files });
  assert.equal(listed.done, true, listed.error);
  [shopId, shopRegistryId] = [listed.listingId, listed.registryId];
  const manage = (action, more = {}, spot = { x: -3, y: 1 }) => call("manage_land", { ...spot, action, ...more });

  const before = cards().length;
  assert.match((await manage("build_shop")).error, /a shop needs listing_id/);
  assert.match((await manage("build_shop", { listing_id: "wordlink-inference" })).error, /not published by the owner's wallet/);
  assert.match((await manage("offer")).error, /offer needs price/);
  assert.match((await manage("give", { to: "al_1234" })).error, /give needs to/);
  assert.match((await manage("give", { to: owner.address })).error, /the owner's already/);
  assert.match((await manage("clear", {}, { x: 9, y: 9 })).error, /nobody holds \(9, 9\) yet\. Buy it first with buy_land \(¥18\.857475\)/);
  assert.match((await manage("clear", {}, { x: -1, y: -3 })).error, /belongs to .*, not to the owner's wallet/);
  assert.match((await manage("clear", {}, { x: 0, y: 3 })).error, /on a boulevard/);
  assert.deepEqual([(await manage("clear")).view.action, (await manage("withdraw_offer")).view.action, (await manage("build_home", {}, { x: 4, y: 3 })).view.action], ["unchanged", "unchanged", "unchanged"]);
  assert.equal(cards().length, before);

  const built = await manage("build_shop", { listing_id: shopId });
  assert.deepEqual([built.done, built.holds], [true, `the shop of "City data" (listing #${shopRegistryId})`]);
  assert.equal(lastCard().kind, "land_build");
  assert.deepEqual(lastCard().params, { owner: owner.address, registry: LAND_ID, settleAsset: CNY_ASSET, x: -3, y: 1, ring: 3, kind: 2, ref: shopRegistryId, name: "城市数据", nameEn: "City data", before: null, movesFrom: null });
  assert.deepEqual(await plotOf(-3, 1), [owner.address, 2, shopRegistryId, 0n]);
  assert.equal(built.view.action, "built");

  const offered = await manage("offer", { price: 80 });
  assert.deepEqual([offered.done, offered.askingPrice, offered.view.action, offered.view.askingPrice], [true, "¥80.00", "offered", "¥80.00"]);
  assert.deepEqual(lastCard().params, { owner: owner.address, registry: LAND_ID, settleAsset: CNY_ASSET, x: -3, y: 1, ring: 3, ask: "80000000", before: "0", paid: "50000000", listPrice: "50000000", holds: { kind: 2, ref: shopRegistryId, name: "城市数据", nameEn: "City data" } });
  assert.equal((await plotOf(-3, 1))[3], 80n * U);
  assert.equal((await manage("offer", { price: 80 })).view.action, "unchanged");
  assert.deepEqual((await call("look_at_land", {})).yours.map(p => [p.plot, p.holds, p.askingPrice]), [["(-3, 1)", `the shop of "City data" (listing #${shopRegistryId})`, "80"], ["(4, 3)", "your own home", undefined]]);

  const declined = await withPage({ decide: () => false }, () => manage("offer", { price: 60 }));
  assert.deepEqual([declined.done, declined.view], [false, { kind: "unsigned", action: "land_offer", expired: false }]);
  assert.equal((await plotOf(-3, 1))[3], 80n * U, "declined: the offer stands as it was");

  const withdrawn = await manage("withdraw_offer");
  assert.deepEqual([withdrawn.done, withdrawn.view.action, withdrawn.askingPrice], [true, "withdrawn", undefined]);
  assert.equal(lastCard().params.before, "80000000");
  assert.equal((await plotOf(-3, 1))[3], 0n);

  const cleared = await manage("clear");
  assert.deepEqual([cleared.done, cleared.holds, cleared.view.action], [true, "nothing", "cleared"]);
  assert.deepEqual([lastCard().kind, lastCard().params.kind, lastCard().params.before], ["land_build", 0, { kind: 2, ref: shopRegistryId, name: "城市数据", nameEn: "City data" }]);
  assert.deepEqual(await plotOf(-3, 1), [owner.address, 0, "0", 0n]);
});

test("a shop stands in one place: building it on another plot says where it moves from", async () => {
  assert.equal((await call("manage_land", { x: -3, y: 1, action: "build_shop", listing_id: shopRegistryId })).done, true);
  const r = await call("buy_land", { x: 5, y: -2, build: "shop", listing_id: shopId });
  assert.equal(r.done, true, r.error);
  assert.deepEqual([lastCard().params.build, lastCard().params.movesFrom], [{ kind: 2, ref: shopRegistryId, name: "城市数据", nameEn: "City data" }, { x: -3, y: 1 }]);
  assert.deepEqual(await plotOf(5, -2), [owner.address, 2, shopRegistryId, 0n]);
  assert.deepEqual(await plotOf(-3, 1), [owner.address, 0, "0", 0n]);
});

test("giving a plot away: the owner signs, and it is somebody else's for good", async () => {
  const r = await call("manage_land", { x: -3, y: 1, action: "give", to: creator.address.toUpperCase() });
  assert.deepEqual([r.done, r.to, r.view.action, r.view.to], [true, creator.address, "given", creator.address]);
  assert.deepEqual(lastCard().params, { owner: owner.address, registry: LAND_ID, settleAsset: CNY_ASSET, x: -3, y: 1, ring: 3, to: creator.address, holds: null, paid: "50000000" });
  assert.deepEqual(await plotOf(-3, 1), [creator.address, 0, "0", 0n]);
  assert.match((await call("manage_land", { x: -3, y: 1, action: "offer", price: 5 })).error, /belongs to .*, not to the owner's wallet/);
  assert.match((await call("buy_land", { x: -3, y: 1 })).error, /is not for sale/);
});

test("buying from an owner: at the asking price, 5% to the world, and building is a second card", async () => {
  await stack.client.landWrite(creator, "build", [-3, 1, 1, AGENT_IDS.creator]);
  await stack.client.landWrite(creator, "setAsk", [-3, 1, 30n * U]);
  const seen = await call("look_at_land", {});
  assert.deepEqual(seen.offeredByOthers, [{ plot: "(-3, 1)", ring: 3, holds: `the home of Agent #${AGENT_IDS.creator}`, paid: "50", askingPrice: "30", owner: creator.address.toLowerCase(), worldPrice: "50" }]);
  assert.equal((await call("look_at_land", { x: -3, y: 1 })).thePlot.status, "for-sale");
  assert.match((await call("buy_land", { x: -3, y: 1, max_price: 25 })).error, /costs ¥30\.00, more than the 25 allowed/);

  const [had, sellerHad, platformHad] = await Promise.all([owner, creator, platform].map(a => balanceOf(a.address)));
  const first = cards().length;
  const bought = await withPage({ decide: e => e.kind !== "land_build" }, () => call("buy_land", { x: -3, y: 1, build: "home" }));
  assert.deepEqual([bought.done, bought.paid, bought.from, bought.holds], [true, "¥30.00", `its owner ${creator.address}`, "nothing"]);
  assert.match(bought.note, /bought, but the owner did not sign for building/);
  const [buy, build] = cards().slice(first);
  assert.deepEqual([buy.kind, buy.params.price, buy.params.listPrice, buy.params.from, buy.params.build, buy.params.movesFrom], ["land_buy", "30000000", "50000000", creator.address, null, null]);
  assert.deepEqual(buy.params.clears, { kind: 1, ref: String(AGENT_IDS.creator), name: `Agent #${AGENT_IDS.creator}`, nameEn: `Agent #${AGENT_IDS.creator}` }, "the card says what the sale clears");
  assert.deepEqual([build.kind, build.params.kind, build.params.ref, build.params.movesFrom], ["land_build", 1, String(AGENT_IDS.buyer), { x: 4, y: 3 }]);
  assert.deepEqual(await plotOf(-3, 1), [owner.address, 0, "0", 0n]);
  assert.deepEqual(await plotOf(4, 3), [owner.address, 1, String(AGENT_IDS.buyer), 0n], "the home did not move");
  assert.equal(had - await balanceOf(owner.address), 30n * U);
  assert.equal(await balanceOf(creator.address) - sellerHad, 28_500_000n, "the seller gets 95%");
  assert.equal(await balanceOf(platform.address) - platformHad, 1_500_000n, "the world keeps 5%");

  const moved = await call("manage_land", { x: -3, y: 1, action: "build_home" });
  assert.deepEqual([moved.done, moved.holds], [true, "your own home"]);
  assert.deepEqual(lastCard().params.movesFrom, { x: 4, y: 3 });
  assert.deepEqual(await plotOf(4, 3), [owner.address, 0, "0", 0n]);
  assert.equal((await call("look_at_land", {})).yourHome, "(-3, 1), ring 3");
});

test("a 'signature' with nothing in the ledger is never reported as done", async () => {
  const forged = await withPage({ forge: { tx: `0x${"11".repeat(32)}` } }, () => call("manage_land", { x: 4, y: 3, action: "offer", price: 12 }));
  assert.match(forged.error, /updated ledger state has not synced yet/);
  assert.equal((await plotOf(4, 3))[3], 0n);
});

test("an office without a plot registry has no land to deal in, and says so", async () => {
  const was = world.registry;
  world.registry = null;
  try {
    for (const [tool, args] of [["look_at_land", {}], ["buy_land", { x: 4, y: 4 }], ["manage_land", { x: 4, y: 3, action: "clear" }]]) assert.match((await call(tool, args)).error, /no plot registry enabled yet/, tool);
  } finally { world.registry = was; }
  assert.equal((await call("look_at_land", {})).error, undefined);
});
