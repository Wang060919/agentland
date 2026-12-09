// The owner runs the site by talking to the agent, on the local Alipay escrow ledger. There is no model here:
// tools are called the way the model calls them (brain.call), and a small stand-in for the browser answers
// approvals and signs cards with the code the real one uses (owner-actions.mjs).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createLocalLedger } from "../exchange/ledger/client.mjs";
import { CNY_ASSET, LEDGER_ID, accountFromKey, generateSecretKey, sha256Hex } from "../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../exchange/ledger/dev-keys.mjs";
import { createLedgerAdapter } from "../exchange/gateway/ledger-adapter.mjs";
import { payAndInvoke } from "../exchange/gateway/client.mjs";
import { createGateway, startServer } from "../exchange/gateway/gateway.mjs";
import { createProviders } from "../exchange/providers/index.mjs";
import { createCloudClient } from "../cloud/client.mjs";
import { createSkillIntake } from "../exchange/providers/skill-intake.mjs";
import { endpointAuthMessage, nodeAuthMessage, nodeHelloMessage } from "../exchange/trust/receipt.mjs";
import { createAgent } from "./agent.mjs";
import { parseAttachments } from "./attachments.mjs";
import { createBrain } from "./brain.mjs";
import { createLife } from "./life.mjs";
import { callsFor, publishCall } from "./owner-actions.mjs";
import { createAgentService, listen } from "./service.mjs";
import { signInMessage } from "./sign-in.mjs";

const CATALOG = [
  { id: "wordlink-inference", name: "WordLink 推理", nameEn: "WordLink Inference", assetType: "Model", pricingModel: "PerCall", provider: "wordlink", local: { priceUnits: 2000, fingerprintLabel: "w1" } },
];
const TAB = "tab-1234abcd";
let stack, gw, gwUrl, agent, life, brain, dir, owner, creator;
const profile = { name: "Dotti", avatar: false, updatedAt: null };
const studio = { profile: () => ({ ...profile }), save: p => { if (p.name) profile.name = p.name; if (p.avatar === null) profile.avatar = false; profile.updatedAt = String(Math.random()); return { ...profile }; } };

const read = (functionName, args = []) => stack.client.read(functionName, args);
const balanceOf = who => stack.client.balanceOf(who);
const send = async (account, functionName, args) => (await stack.client.write(account, functionName, args)).result;
const call = (tool, args, extra) => brain.call("owner", tool, args, { client: TAB, ...extra });

/** Sign in to an agent service the way the web app does. Returns the answer to the login. */
async function signIn(base, account, site = null) {
  const api = async (p, body) => { const r = await fetch(`${base}${p}`, { method: "POST", headers: site ? { origin: site } : {}, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  const asked = await api("/auth/challenge", { address: account.address });
  return api("/auth/login", { address: account.address, nonce: asked.nonce, signature: await account.signMessage({ message: signInMessage({ ...asked, site: site ?? base }) }) });
}

/** The browser: what it saw, and how it answers. `decide` gets the event; `forge` answers without signing. */
const page = { seen: [], decide: () => true, forge: null, token: null };
async function sign(kind, params) {
  const write = async (functionName, args) => {
    const out = await stack.client.write(owner, functionName, args);
    return { tx: out.txHash, result: out.result };
  };
  if (kind === "publish") {
    const p = params.proof;
    const message = p?.kind === "node" ? nodeAuthMessage(LEDGER_ID, params.catalogId, p.nodeId) : p ? endpointAuthMessage(LEDGER_ID, params.catalogId, p.url) : null;
    const signature = message ? await owner.signMessage({ message }) : undefined;
    const c = publishCall(params, stack.accounts.platform.address);
    const { tx, result } = await write(c.fn, c.args);
    if (BigInt(params.stake) > 0n) await write("depositStake", [result, BigInt(params.stake)]);
    return { tx, listingId: String(result), signature, ...(page.token && { token: page.token }) };
  }
  let tx;
  for (const c of callsFor(kind, params)) {
    ({ tx } = await write(c.fn, c.args));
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
/** Run something with the browser behaving differently, then back to normal. */
async function withPage(change, fn) { const was = { ...page }; Object.assign(page, change); try { return await fn(); } finally { Object.assign(page, { decide: was.decide, forge: was.forge, token: was.token }); } }
const lastCard = () => page.seen.filter(e => e.type === "owner_action" && e.status === "waiting").at(-1);

before(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), "manage-"));
  stack = createLocalLedger({ listings: CATALOG });
  owner = stack.accounts.buyerOwner; creator = stack.accounts.creator;
  const chain = createLedgerAdapter(stack.client);
  gw = await startServer(createGateway({
    listings: [...stack.listings], chain, providers: createProviders({}), signers: { [stack.accounts.provider.address.toLowerCase()]: stack.accounts.provider },
    hosting: stack.accounts.platform, intake: createSkillIntake({ config: null }), allowPrivateEndpoints: true, stateFile: path.join(dir, "gateway.json"),
  }), 0);
  gwUrl = `http://127.0.0.1:${gw.address().port}`;
  agent = createAgent({ wallet: { ledger: stack.client, account: stack.accounts.operator }, gatewayUrl: gwUrl, buyerAgentId: AGENT_IDS.buyer, llm: null });
  life = createLife({ agent, auditorUrl: "http://127.0.0.1:9" });
  brain = createBrain({ agent, life, auditorUrl: "http://127.0.0.1:9", config: { apiKey: "test", baseUrl: null, model: "test" }, stateDir: dir, nameOf: () => profile.name });
  brain.attach({ studio });
  brain.subscribe("owner", 0, onEvent);
});
after(async () => { brain?.close(); gw?.close(); await stack?.stop(); rmSync(dir, { recursive: true, force: true }); });

test("my_status works (it used to fail every time) and lists what can be acted on", async () => {
  const s = await call("my_status");
  assert.equal(s.error, undefined);
  assert.equal(s.agent.name, "Dotti");
  assert.deepEqual([s.budget.totalLimit, s.budget.perOrderCap, s.budget.dailyLimit, s.budget.active], ["¥50.00", "¥5.00", "¥20.00", true]);
  assert.equal(s.budget.categories.length, 5);
  assert.deepEqual(s.openDemands, []);
});

test("budget: the owner signs exactly what the card says; what was not mentioned stays as it was", async () => {
  const before = await read("getMandate", [AGENT_IDS.buyer, agent.account.address]);
  const r = await call("set_budget", { total: 80, categories: ["Skill", "Data"] });
  assert.equal(r.done, true);
  const now = await read("getMandate", [AGENT_IDS.buyer, agent.account.address]);
  assert.deepEqual([now.totalLimit, now.perOrderLimit, now.dailyLimit, now.validUntil], [80_000_000n, before.perOrderLimit, before.dailyLimit, before.validUntil]);
  assert.equal(Number(now.allowedAssetTypes), 0b01001);
  assert.deepEqual(r.budget.categories, ["Skill", "Data"]);
  const card = lastCard();
  assert.equal(card.params.owner, owner.address);
  assert.equal(card.params.before.totalLimit, "50000000");
  assert.equal((await call("set_budget", { total: 1 })).error, "the per-order cap cannot be above the total");
  await call("set_budget", { categories: ["Skill", "Model", "Compute", "Data", "Physical"] });
});

test("declined, or 'signed' with nothing in the ledger: nothing is ever reported as done", async () => {
  const declined = await withPage({ decide: () => false }, () => call("set_budget", { total: 90 }));
  assert.deepEqual([declined.done, declined.view.kind], [false, "unsigned"]);
  const forged = await withPage({ forge: { tx: `0x${"11".repeat(32)}` } }, () => call("set_budget", { total: 90 }));
  assert.match(forged.error, /updated ledger state has not synced yet/);
  assert.equal((await read("getMandate", [AGENT_IDS.buyer, agent.account.address])).totalLimit, 80_000_000n);
});

test("revoking stops spending at once; a new budget brings it back", async () => {
  assert.equal((await call("revoke_budget")).budget.active, false);
  assert.match((await call("revoke_budget")).error, /no active budget/);
  const buy = await call("buy", { listing_id: "wordlink-inference", input: { prompt: "hi" } });
  assert.match(buy.error, /revoked|expired/i);
  assert.equal((await call("set_budget", { days: 3 })).budget.active, true);
});

let dataId;
test("an agent connected from elsewhere: the owner signs its budget, sees it, changes it and takes it back", async () => {
  const outsider = accountFromKey(generateSecretKey()).address;
  const limits = { total: 1, per_order: 0.1, daily: 0.5 };
  assert.match((await call("authorize_agent", { wallet: "al_1234", ...limits })).error, /wallet must be an AgentLand account ID/);
  assert.match((await call("authorize_agent", { wallet: agent.account.address, ...limits })).error, /your own session wallet/);
  assert.match((await call("authorize_agent", { wallet: owner.address, ...limits })).error, /owner's own wallet/);
  assert.match((await call("authorize_agent", { wallet: outsider, total: 1 })).error, /per_order is needed too/);
  assert.match((await call("authorize_agent", { wallet: outsider, agent_id: String(AGENT_IDS.provider), ...limits })).error, /does not belong to the owner/);
  const ownBefore = await read("getMandate", [AGENT_IDS.buyer, agent.account.address]);

  const r = await call("authorize_agent", { wallet: outsider.toUpperCase(), ...limits, categories: ["Model"] });
  assert.equal(r.done, true);
  const card = lastCard();
  assert.equal(card.kind, "authorize_agent");
  assert.deepEqual([card.params.owner, card.params.operator, card.params.buyerAgentId, card.params.before], [owner.address, outsider, String(AGENT_IDS.buyer), null]);
  const m = await read("getMandate", [AGENT_IDS.buyer, outsider]);
  assert.deepEqual([m.totalLimit, m.perOrderLimit, m.dailyLimit, Number(m.allowedAssetTypes)], [1_000_000n, 100_000n, 500_000n, 0b00010]);
  assert.deepEqual(r.agent.needs, ["CNY balance / Alipay pre-auth funds"]);
  assert.match(r.next, /authorize_wallet/);
  assert.deepEqual(await read("getMandate", [AGENT_IDS.buyer, agent.account.address]), ownBefore, "its own budget is untouched");

  const listed = await call("outside_agents");
  assert.deepEqual(listed.agents.map(a => [a.wallet, a.agentId, a.active, a.left]), [[outsider, String(AGENT_IDS.buyer), true, "¥1.00"]]);
  assert.match(listed.howToConnect, /\/skill\.md/);

  await call("authorize_agent", { wallet: outsider, daily: 0.2 });
  const changed = await read("getMandate", [AGENT_IDS.buyer, outsider]);
  assert.deepEqual([changed.totalLimit, changed.dailyLimit, Number(changed.allowedAssetTypes)], [1_000_000n, 200_000n, 0b00010], "only what was asked changes");
  assert.equal(lastCard().params.before.dailyLimit, "500000");

  const revoked = await call("revoke_agent", { wallet: outsider });
  assert.deepEqual([revoked.done, revoked.agent.active], [true, false]);
  assert.equal(lastCard().kind, "revoke_agent");
  assert.match((await call("revoke_agent", { wallet: outsider })).error, /no active budget/);
  assert.equal((await call("open_page", { page: "authorize_wallet", id: outsider })).opened, `/dev/authorize/${outsider.toLowerCase()}`);
  assert.match((await call("open_page", { page: "authorize_wallet", id: "javascript:alert(1)" })).error, /AgentLand account ID/);
});

test("shop: an attached file goes on sale; its price, stake and availability are managed by asking", async () => {
  const files = parseAttachments([{ path: "data/cities.csv", text: "city,pop\nBangkok,11" }]);
  assert.equal((await call("read_attachment", { file: "cities.csv" }, { files })).content, "city,pop\nBangkok,11");
  const r = await call("publish_listing", { offer: "data-pack", name: "城市数据", name_en: "City data", description: "城市人口", description_en: "City populations", price: 0.05, content_file: "cities.csv" });
  assert.equal(r.done, true, r.error);
  dataId = r.listingId;
  assert.equal((await read("getListing", [BigInt(r.registryId)])).provider, owner.address);
  const listed = (await agent.catalog()).find(l => l.id === dataId);
  assert.deepEqual([listed.offer, listed.unit, listed.price, listed.stake], ["data-pack", "license", "50000", "1000000"]);
  assert.ok(!JSON.stringify(page.seen).includes("Bangkok,11,"), "only a short preview is in the log");

  const manage = (action, amount) => call("manage_listing", { listing_id: dataId, action, ...(amount && { amount }) });
  assert.equal((await manage("set_price", 0.07)).listing.price, "¥0.07");
  assert.match((await manage("set_price", 0.07)).error, /already is ¥0\.07/);
  assert.match((await manage("set_price")).error, /needs an amount/);
  assert.equal((await manage("add_stake", 0.5)).listing.stake, "¥1.50");
  assert.match((await manage("withdraw_stake", 9)).error, /only ¥1\.50 is staked/);
  assert.match((await manage("add_stake", 1e6)).error, /not enough/);
  assert.equal((await manage("withdraw_stake", 0.5)).listing.stake, "¥1.00");
  assert.equal((await manage("pause")).listing.status, "paused");
  assert.equal((await call("get_listing", { listing_id: dataId })).status, "paused", "a paused listing can still be looked up");
  assert.equal((await call("search_market", {})).listings.some(l => l.id === dataId), false, "but it is not on the market");
  assert.equal((await call("manage_listing", { listing_id: r.registryId, action: "resume" })).listing.status, "on sale");

  const shop = await call("my_shop");
  assert.equal(shop.ownerWallet, owner.address);
  assert.deepEqual(shop.listings.map(l => [l.id, l.price, l.status]), [[dataId, "¥0.07", "on sale"]]);
});

test("only what the owner's own wallet published can be managed", async () => {
  const cards = page.seen.length;
  assert.match((await call("manage_listing", { listing_id: "wordlink-inference", action: "pause" })).error, /not published by the owner's wallet/);
  assert.match((await call("manage_listing", { listing_id: "nothing-here", action: "pause" })).error, /no listing/);
  assert.equal(page.seen.length, cards, "the owner is not even asked");
});

test("sales: accept, reject with a refund, then withdraw what was earned", async () => {
  const job = await call("publish_listing", { offer: "compute-server", name: "算力服务", name_en: "GPU jobs", description: "跑任务", description_en: "Runs jobs", price: 0.07, endpoint_url: "http://127.0.0.1:9/jobs", spec: "1 x GPU" });
  assert.equal(job.done, true, job.error);
  const order = () => send(creator, "createOrder", [BigInt(job.registryId), AGENT_IDS.creator, 0n, 1, sha256Hex(String(Math.random())), 3600n, 3600n]);
  const [first, second] = [await order(), await order()];
  assert.deepEqual((await call("my_shop")).ordersWaitingForAnswer.map(o => o.orderId), [String(second), String(first)]);
  assert.match((await call("manage_listing", { listing_id: job.listingId, action: "withdraw_stake", amount: 1 })).error, /locked/);

  assert.equal((await call("handle_sale", { order_id: `#${first}`, action: "accept" })).status, "Accepted");
  assert.equal((await call("handle_sale", { order_id: String(second), action: "reject" })).status, "Rejected");
  assert.equal(await read("pendingWithdrawal", [creator.address, CNY_ASSET]), 70_000n, "the buyer got everything back");
  assert.match((await call("handle_sale", { order_id: String(second), action: "accept" })).error, /is Rejected/);
  assert.match((await call("handle_sale", { order_id: "999", action: "accept" })).error, /no order #999/);

  const sold = await payAndInvoke({ gatewayUrl: gwUrl, listingId: dataId, buyerAgentId: AGENT_IDS.creator, input: {}, units: 1, nonce: "n1", wallet: { ledger: stack.client, account: creator } });
  assert.equal(sold.verified, true);
  await send(creator, "confirmDelivery", [sold.orderId]);
  const had = await balanceOf(owner.address);
  const out = await call("withdraw_earnings");
  assert.equal(out.withdrawn, "¥0.0665"); // 95% of ¥0.07: no collaborator was named
  assert.equal(await balanceOf(owner.address) - had, 66_500n);
  assert.equal((await call("withdraw_earnings")).done, false);

  const sales = await call("list_orders", { role: "seller" });
  assert.deepEqual(sales.orders.map(o => o.status), ["Settled", "Rejected", "Accepted"]);
  assert.equal((await call("list_orders", { role: "seller", status: "Settled" })).matching, 1);
  assert.equal((await call("list_orders", {})).matching, 0, "the owner's agent bought none of these");
  assert.equal((await call("get_order", { order_id: String(sold.orderId) })).charged, "¥0.07");
  assert.match((await call("get_order", { order_id: "0" })).error, /no order/);
});

test("an access token typed on the card reaches the gateway, and no log, card, model or file of the agent's", async () => {
  const SECRET = "tok-super-secret-42";
  let authorization = null;
  const server = http.createServer((req, res) => { authorization = req.headers.authorization; req.resume(); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ result: { pm25: 12 } })); }); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const r = await withPage({ token: SECRET }, () => call("publish_listing", { offer: "data-api", name: "空气质量", name_en: "Air quality", description: "每小时", description_en: "Hourly", price: 0.01, endpoint_url: `http://127.0.0.1:${server.address().port}/q`, spec: "hourly pm2.5" }));
    assert.equal(r.done, true, r.error);
    assert.equal(lastCard().params.acceptsToken, true);
    const out = await payAndInvoke({ gatewayUrl: gwUrl, listingId: r.listingId, buyerAgentId: AGENT_IDS.creator, input: { query: "now" }, units: 1, nonce: "n2", wallet: { ledger: stack.client, account: creator } });
    assert.equal(out.result.pm25, 12);
    assert.equal(authorization, `Bearer ${SECRET}`, "the gateway uses it");
    assert.ok(!JSON.stringify(r).includes(SECRET));
    assert.ok(!JSON.stringify(page.seen).includes(SECRET));
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.ok(!readFileSync(path.join(dir, "chat/owner.json"), "utf8").includes(SECRET));
    assert.deepEqual(Object.keys(page.seen.filter(e => e.type === "owner_action" && e.status === "signed").at(-1).result).sort(), ["listingId", "tx"]);
  } finally { server.close(); }
});

test("messy files become a skill pack and a draft, and the draft goes on sale", async () => {
  assert.match((await brain.call("empty", "organize_skill", {})).error, /nothing is attached/);
  const files = parseAttachments([
    { path: "weekly/README.md", text: "# 周报润色\n\n1. 读买家给的草稿\n2. 按结果、数据、下一步重写\n3. 把结果写到 out/report.md" },
    { path: "weekly/style.md", text: "少用形容词，多用数字。" },
    { path: "weekly/cover.png", binary: true, bytes: 5000 },
  ]);
  const d = await call("organize_skill", { files: files.map(f => f.path) }, { files });
  assert.equal(d.error, undefined);
  assert.equal(d.draft, "draft-1");
  assert.ok(page.seen.some(e => e.type === "tool_progress" && e.task.kind === "intake"), "the owner sees it working");
  assert.equal(life.activity().doing, "doc", "and the world sees it at work on a document");
  assert.equal(page.seen.filter(e => e.type === "owner_action").at(-1).kind, "publish", "organizing publishes nothing by itself");
  const before = (await agent.catalog()).length;
  const instructions = d.ready ? undefined : "# 周报润色\n\n读买家的草稿，按结果、数据、下一步重写，写到 out/report.md。";
  const r = await call("publish_listing", { offer: "skill-hosted", draft: "draft-1", ...(instructions && { instructions }), name: "周报润色", name_en: "Weekly report polish", description: "把草稿改成清楚的周报", description_en: "Turns a draft into a clear weekly report", price: 0.01, step_budget: 6 });
  assert.equal(r.done, true, r.error);
  assert.equal((await agent.catalog()).length, before + 1);
  const listed = (await agent.catalog()).find(l => l.id === r.listingId);
  assert.deepEqual([listed.offer, listed.custom.kind, listed.custom.defaultUnits], ["skill-hosted", "agent", 6]);
  assert.match((await call("publish_listing", { offer: "skill-hosted", draft: "draft-9", name: "x", name_en: "x", description: "x", description_en: "x", price: 1 })).error, /no draft "draft-9"/);
});

test("the owner's own computer: checked before anything is signed, then put on sale", async () => {
  const machine = accountFromKey(generateSecretKey());
  const nodeId = machine.address.toLowerCase();
  const listing = { offer: "compute-node", name: "我的电脑", name_en: "My computer", description: "跑脚本", description_en: "Runs scripts", price: 0.01, node_id: nodeId };
  assert.equal((await call("compute_node", {})).owner, owner.address);
  assert.equal((await call("compute_node", { node_id: nodeId })).status, "unknown");
  assert.match((await call("publish_listing", listing)).error, /has not seen this node/);

  const connect = async who => {
    const api = async (p, body) => (await fetch(`${gwUrl}${p}`, { method: "POST", body: JSON.stringify(body) })).json();
    const { nonce } = await api("/nodes/challenge", { nodeId });
    const signature = await machine.signMessage({ message: nodeHelloMessage(LEDGER_ID, nodeId, who, nonce) });
    return api("/nodes/register", { nodeId, owner: who, nonce, signature, info: { runtime: "python", isolation: "container", cpus: 4, jobKinds: ["run"] } });
  };
  await connect(creator.address);
  assert.equal((await call("compute_node", { node_id: nodeId })).status, "someone-else");
  assert.equal((await call("compute_node", { node_id: nodeId })).info, undefined, "nothing about somebody else's machine");
  assert.match((await call("publish_listing", listing)).error, /another account/);
  await connect(owner.address);
  assert.equal((await call("compute_node", { node_id: nodeId })).status, "ready");
  assert.equal((await call("compute_node", { node_id: nodeId, sells: "model" })).status, "no-model");
  const r = await call("publish_listing", listing);
  assert.equal(r.done, true, r.error);
  assert.equal((await call("get_listing", { listing_id: r.listingId })).hosting.online, true);
});

test("buying: attached files go to the seller as they are, and the order can be looked up", async () => {
  const files = parseAttachments([{ path: "notes.txt", text: "hello file" }]);
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => { if (String(url).includes("/invoke/")) sent.push(JSON.parse(init.body)); return realFetch(url, init); };
  let r;
  try { r = await call("buy", { listing_id: "wordlink-inference", input: { prompt: "candid" }, attach_files: ["notes.txt"] }, { files }); } finally { globalThis.fetch = realFetch; }
  assert.equal(r.receiptVerified, true, r.error);
  assert.deepEqual(sent[0].input.files, [{ name: "notes.txt", text: "hello file" }]);
  assert.ok(page.seen.some(e => e.type === "approval" && e.tool === "buy"), "a seller with no sales still needs the owner's approval");
  assert.match((await call("buy", { listing_id: "wordlink-inference", input: {}, attach_files: ["missing.txt"] })).error, /no attached file/);
  const mine = await call("list_orders", {});
  assert.deepEqual(mine.orders.map(o => [o.orderId, o.listing, o.status]), [[r.orderId, "wordlink-inference", "Delivered"]]);
  const activity = await call("market_activity");
  assert.equal(activity.orders, Number(await read("orderCount")));
  assert.equal(activity.listings.Model, 1);
});

test("demands and suggestions: closed, dismissed, or approved by the owner first", async () => {
  const d = await call("post_demand", { description: "翻译一份合同", max_price: 0.2 });
  assert.deepEqual((await call("my_status")).openDemands.map(v => v.id), [d.demandId]);
  assert.equal((await call("close_demand", { demand_id: d.demandId })).done, true);
  assert.match((await call("close_demand", { demand_id: d.demandId })).error, /already closed/);
  assert.match((await call("close_demand", { demand_id: "77" })).error, /no demand/);

  await life.evaluate();
  const open = (await call("my_status")).suggestions;
  const confirm = open.find(s => s.kind === "confirm");
  assert.ok(confirm?.id, "the order just delivered is waiting for review");
  const asked = page.seen.filter(e => e.type === "approval").length;
  assert.equal((await withPage({ decide: () => false }, () => call("answer_suggestion", { suggestion_id: confirm.id, accept: true }))).denied, true);
  assert.equal(page.seen.filter(e => e.type === "approval" && e.status === "waiting").length > 0 && page.seen.filter(e => e.type === "approval").length > asked, true);
  const orderId = confirm.orderIds[0];
  assert.equal((await call("get_order", { order_id: orderId })).status, "Delivered", "declined means untouched");
  assert.equal((await call("answer_suggestion", { suggestion_id: confirm.id, accept: true })).done, true);
  assert.equal((await call("get_order", { order_id: orderId })).status, "Settled");
  assert.match((await call("answer_suggestion", { suggestion_id: "nope", accept: false })).error, /no open suggestion/);
  const left = (await call("my_status")).suggestions[0];
  if (left) {
    assert.ok((await call("answer_suggestion", { suggestion_id: left.id, accept: false })).dismissed);
    assert.ok(!(await call("my_status")).suggestions.some(s => s.id === left.id));
  }
  assert.ok((await call("town_diary")).now);
});

test("the agent's own name and look, and what is on screen", async () => {
  assert.equal((await call("update_profile", { name: "小豆" })).name, "小豆");
  assert.equal((await call("my_status")).agent.name, "小豆");
  profile.avatar = true;
  assert.equal((await withPage({ decide: () => false }, () => call("update_profile", { look: "default" }))).denied, true);
  assert.equal(profile.avatar, true, "a look made from a photo is not deleted without approval");
  assert.equal((await call("update_profile", { look: "default" })).look, "default");
  assert.equal((await withPage({ forge: {} }, () => call("update_profile", { look: "new_photo" }))).lookChanged, false, "saying yes without saving a new look changes nothing");

  assert.equal((await call("open_page", { page: "order", id: "1" })).opened, "/order/1");
  const ui = page.seen.filter(e => e.type === "ui").at(-1);
  assert.deepEqual([ui.client, ui.action, ui.path], [TAB, "open", "/order/1"], "only the tab that asked is moved");
  assert.equal((await call("app_settings", { language: "en", offline_demo: false })).changed.language, "en");
  assert.match((await call("app_settings", {})).error, /which setting/);
  assert.match((await brain.call("nobody", "open_page", { page: "market" })).error, /no open page/);
  assert.match((await call("help", { topic: "site" })).guide, /page by page/);
  assert.ok((await call("help", { topic: "selling_a_skill" })).guide.length > 500);
});

test("HTTP: attachments are checked, old events are told apart from new ones, and tools are not exposed", async () => {
  const got = [];
  const stub = { config: { model: "m" }, attach: () => {}, isActive: () => false, close: () => {}, send: (session, text, extra) => { got.push({ session, text, ...extra }); return { ok: true }; }, subscribe: (session, from, fn) => { fn({ type: "ui", seq: 0 }); return () => {}; } };
  const svc = createAgentService(agent, { brain: () => stub, studio });
  const server = await listen(svc.handler, 0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${(await signIn(base, owner)).token}` };
  const post = (p, body) => fetch(`${base}${p}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  try {
    assert.equal((await post("/chat", { text: "hi", files: [{ path: "a/../b.txt", text: "x" }], page: "/sell", client: TAB })).status, 202);
    assert.deepEqual([got[0].files[0].path, got[0].page, got[0].client], ["a/b.txt", "/sell", TAB]);
    assert.equal((await post("/chat", { text: "hi", files: "nope" })).status, 400);
    assert.equal((await post("/chat", { text: "hi", files: [{ path: "a.txt", text: "x".repeat(12_100_000) }] })).status, 413);
    for (let i = 0; i < 3; i++) assert.equal((await post("/chat", `{"text":"${"x".repeat(17_100_000)}"}`)).status, 413);
    assert.equal(got.length, 1);
    assert.equal((await post("/chat/call", { tool: "my_status" })).status, 404);

    const abort = new AbortController();
    const giveUp = setTimeout(() => abort.abort(new Error("the event stream hung")), 5000);
    const reader = (await fetch(`${base}/chat/events?session=owner&from=0`, { headers, signal: abort.signal })).body.getReader();
    clearTimeout(giveUp);
    let text = "";
    while (!text.includes('"ready"')) text += new TextDecoder().decode((await reader.read()).value);
    assert.ok(text.indexOf('"ui"') < text.indexOf('"ready"'), "everything before `ready` already happened");
    abort.abort();
  } finally { svc.stop(); server.closeAllConnections(); server.close(); }
});

test("signing in: the owner is whoever the ledger says, and a transfer ends the old owner's access", async () => {
  const stub = { config: { model: "m" }, attach: () => {}, isActive: () => false, close: () => {}, send: () => ({ ok: true }), subscribe: () => () => {} };
  const svc = createAgentService(agent, { brain: () => stub, studio, recheckMs: 100 });
  const server = await listen(svc.handler, 0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const me = async token => (await fetch(`${base}/auth/me`, { headers: { authorization: `Bearer ${token}` } })).status;
  const setOwner = who => stack.engine.setAgentOwner(stack.accounts.platform.accountId, AGENT_IDS.buyer, who.address);
  try {
    const customer = await signIn(base, creator);
    assert.equal(customer.status, 200);
    assert.equal(customer.role, "customer");
    assert.equal((await fetch(`${base}/tasks`, { method: "POST", headers: { authorization: `Bearer ${customer.token}`, "content-type": "application/json" }, body: JSON.stringify({ task: "spend" }) })).status, 403);
    const { token } = await signIn(base, owner, "http://localhost:5180");
    assert.equal(await me(token), 200);

    const abort = new AbortController();
    const stream = (await fetch(`${base}/chat/events`, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal })).body.getReader();
    setOwner(creator);
    try {
      const realNow = Date.now;
      Date.now = () => realNow() + 16_000;
      try {
        const ended = await Promise.race([(async () => { for (;;) if ((await stream.read()).done) return true; })(), new Promise(r => setTimeout(() => r(false), 3000))]);
        assert.equal(ended, true, "the open conversation ends");
        assert.equal(await me(token), 401, "so does the session");
        assert.equal((await signIn(base, owner)).role, "customer", "the old owner signs in as a customer now, like anybody else");
        assert.equal((await signIn(base, creator)).role, "owner", "the new owner can sign in");
      } finally { Date.now = realNow; abort.abort(); }
    } finally { setOwner(owner); }
  } finally { svc.stop(); server.closeAllConnections(); server.close(); }
});

test("look_at_model: the agent reads what an upload is from the model cloud, so a listing is described from the model, not guessed", async () => {
  const ID = `0x${"ab".repeat(32)}`;
  const record = {
    model: {
      id: ID, kind: "package", engine: "python", fileName: "pose-coach.zip", bytes: 41_104_112, uploadedAt: 1_796_439_782_628,
      package: { task: "pose", metering: "verified-rep", name: "练了么 · 健身动作教练", nameEn: "Pose Coach", description: "认出 11 种健身动作，数有效次数", descriptionEn: "Recognises 11 exercises and counts verified reps", unit: "次有效动作", unitEn: "verified rep", example: { exercise: "auto", video: "<base64 of an MP4 clip>" }, license: "Team model" },
    },
    deployment: { state: "cold" },
  };
  const cloud = http.createServer((req, res) => {
    const found = req.url === `/models/${ID}`;
    res.writeHead(found ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(found ? record : { error: "not_found" }));
  });
  await new Promise(r => cloud.listen(0, "127.0.0.1", r));
  const chain = createLedgerAdapter(stack.client);
  const g = await startServer(createGateway({
    listings: [], chain, providers: createProviders({}), signers: {}, cloud: createCloudClient({ url: `http://127.0.0.1:${cloud.address().port}` }), stateFile: path.join(dir, "gateway-cloud.json"),
  }), 0);
  const seller = createAgent({ wallet: { ledger: stack.client, account: stack.accounts.operator }, gatewayUrl: `http://127.0.0.1:${g.address().port}`, buyerAgentId: AGENT_IDS.buyer, llm: null });
  const b = createBrain({ agent: seller, auditorUrl: "http://127.0.0.1:9", config: { apiKey: "test", baseUrl: null, model: "test" }, stateDir: path.join(dir, "cloud-brain") });
  try {
    const m = await b.call("owner", "look_at_model", { model_id: ID.replace(/[a-f]/g, c => c.toUpperCase()) });
    assert.equal(m.error, undefined, m.error);
    assert.deepEqual([m.name, m.nameEn, m.description, m.descriptionEn, m.task], ["练了么 · 健身动作教练", "Pose Coach", "认出 11 种健身动作，数有效次数", "Recognises 11 exercises and counts verified reps", "pose"]);
    assert.deepEqual(m.input, { exercise: "auto", video: "<base64 of an MP4 clip>" }, "what a buyer sends");
    assert.deepEqual(m.billing.units, ["verified-rep", "call"], "it counts reps, so it may be sold per verified rep");
    assert.deepEqual([m.megabytes, m.loaded, m.soldBy], [41.1, "cold", []]);
    assert.match(m.next, /publish_listing with offer model-cloud/);

    const missing = await b.call("owner", "look_at_model", { model_id: `0x${"cd".repeat(32)}` });
    assert.match(missing.error, /owner uploads it first: open_page new_listing, Other types → Model → Hosted by the platform/);
    const wrong = await b.call("owner", "look_at_model", { model_id: "练了么" });
    assert.match(wrong.error, /64 hex digits/);
  } finally {
    b.close(); g.close(); cloud.close();
  }
});
