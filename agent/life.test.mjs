import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createLocalLedger } from "../exchange/ledger/client.mjs";
import { CNY_ASSET, sha256Hex } from "../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../exchange/ledger/dev-keys.mjs";
import { ORDER_STATUS } from "../exchange/ledger/types.mjs";
import { createLedgerAdapter } from "../exchange/gateway/ledger-adapter.mjs";
import { createGateway, startServer } from "../exchange/gateway/gateway.mjs";
import { createProviders } from "../exchange/providers/index.mjs";
import { createAuditor } from "../exchange/trust/auditor.mjs";
import { createAuditorService, wordlinkProbes, listen } from "../exchange/trust/auditor-service.mjs";
import { createAgent } from "./agent.mjs";
import { createLife } from "./life.mjs";
import { payAndInvoke } from "../exchange/gateway/client.mjs";

const FP = "wordlink-1.5b-weights-v1";
const CATALOG = [
  { id: "wordlink-inference", name: "WordLink 1.5B Inference", nameEn: "WordLink 1.5B Inference", assetType: "Model", pricingModel: "PerCall", provider: "wordlink", local: { priceUnits: 2000, fingerprintLabel: FP } },
  { id: "fake-wordlink", name: "WordLink（冒充者）", nameEn: "WordLink (impostor)", assetType: "Model", pricingModel: "PerCall", provider: "fake-wordlink", local: { priceUnits: 1200, as: "fakeProvider", fingerprintLabel: FP, stakeUnits: 100000 } },
  { id: "pose-session", name: "RTMPose 姿态识别", nameEn: "RTMPose Pose Recognition", assetType: "Physical", pricingModel: "PerCall", provider: "rtmpose", local: { priceUnits: 1000, delivery: "Async" } },
];
let stack, gw, aud, life, agent;
const exRead = (fn, args) => stack.client.read(fn, args);
const open = () => life.snapshot().suggestions;
const find = prefix => open().find(s => s.id.startsWith(prefix));

before(async () => {
  stack = await createLocalLedger({ listings: CATALOG });
  const chain = createLedgerAdapter(stack.client);
  const signers = Object.fromEntries([stack.accounts.provider, stack.accounts.fakeProvider].map(a => [a.address.toLowerCase(), a]));
  const providers = createProviders({});
  gw = await startServer(createGateway({ listings: CATALOG.map(c => stack.listings.find(l => l.id === c.id)), chain, providers, signers }), 0);
  const gatewayUrl = `http://127.0.0.1:${gw.address().port}`;
  const auditor = createAuditor({
    wallet: { ledger: stack.client, account: stack.accounts.platform },
    gatewayUrl, auditorAgentId: AGENT_IDS.auditor,
    references: { [sha256Hex(FP).toLowerCase()]: { name: "ref", run: providers.wordlink, probes: () => wordlinkProbes(3) } },
  });
  await auditor.init();
  aud = await listen(createAuditorService(auditor).handler, 0);
  agent = createAgent({ wallet: { ledger: stack.client, account: stack.accounts.operator }, gatewayUrl, buyerAgentId: AGENT_IDS.buyer, llm: null });
  life = createLife({ agent, auditorUrl: `http://127.0.0.1:${aud.address().port}` });
});
after(async () => { gw?.close(); aud?.close(); await stack?.stop(); });

test("Dotti explores on its own: every shop gets a real quote, a diary line, and nothing is spent", async () => {
  const before = await agent.budget();
  for (let i = 0; i < 6; i++) await life.tick();
  const snap = life.snapshot();
  assert.deepEqual(Object.keys(snap.discovered).sort(), ["fake-wordlink", "pose-session", "wordlink-inference"]);
  assert.equal(snap.discovered["fake-wordlink"].price, "1200");
  assert.equal(snap.discovered["wordlink-inference"].canary, true);
  assert.equal(snap.diary.filter(d => d.kind === "discover").length, 3);
  assert.ok(snap.diary.every(d => d.zh && d.en), "diary is bilingual");
  assert.equal((await agent.budget()).total, before.total, "window-shopping is free");
  assert.equal(await exRead("orderCount", []), 0n);
});

test("suggestions come from facts: unproven shops with a canary set → audit first; unproven without → smallest trial", async () => {
  assert.equal(find("audit:fake-wordlink").action.type, "audit");
  assert.ok(find("audit:wordlink-inference"));
  const trial = find("try:pose-session");
  assert.equal(trial.action.units, 5);
  assert.match(trial.title.en, /is new/);
  assert.ok(open().every(s => s.title.zh && s.title.en && s.cta.en && s.evidence.length));
});

test("owner approves the audits: the impostor is slashed and drops out, the honest one becomes worth trying", async () => {
  const bad = await life.accept("audit:fake-wordlink");
  assert.match(bad.result.en, /slashed/);
  const good = await life.accept("audit:wordlink-inference");
  assert.match(good.result.en, /passed/);
  assert.equal(find("try:fake-wordlink"), undefined, "a caught seller is never suggested");
  const t = find("try:wordlink-inference");
  assert.match(t.title.en, /clean record/);
});

test("approve a trial at a proven shop → bought, verified, auto-confirmed in ledger", async () => {
  const r = await life.accept("try:wordlink-inference");
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(ORDER_STATUS[Number((await exRead("getOrder", [BigInt(r.result.orderId)])).status)], "Settled");
  assert.equal(find("try:wordlink-inference"), undefined);
});

test("reputation is per seller: the pose shop shares the audited seller, so its trial is auto-confirmed too", async () => {
  const r = await life.accept("try:pose-session");
  assert.equal(ORDER_STATUS[Number((await exRead("getOrder", [BigInt(r.result.orderId)])).status)], "Settled");
});

test("a delivery left in review → Dotti suggests confirming → owner approves → settled", async () => {
  const out = await payAndInvoke({ gatewayUrl: agent.gatewayUrl, listingId: "wordlink-inference", buyerAgentId: AGENT_IDS.buyer, input: { prompt: "candid" }, nonce: "manual", wallet: agent.wallet });
  assert.equal(ORDER_STATUS[Number((await exRead("getOrder", [out.orderId])).status)], "Delivered");
  await life.evaluate();
  const c = find("confirm:");
  assert.deepEqual(c.action.orderIds, [String(out.orderId)]);
  const r = await life.accept(c.id);
  assert.ok(r.ok);
  assert.equal(ORDER_STATUS[Number((await exRead("getOrder", [out.orderId])).status)], "Settled");
  assert.equal(find("confirm:"), undefined);
});

test("a dismissed suggestion does not come back; a low budget asks the owner to sign", async () => {
  const now = BigInt(Math.floor(Date.now() / 1000));
  await stack.client.write(stack.accounts.buyerOwner, "setMandate", [AGENT_IDS.buyer, stack.accounts.operator.address, CNY_ASSET, 20_000n, 10_000n, 20_000n, now + 86400n, 0b11111]);
  await life.evaluate();
  const renew = find("renew:");
  assert.equal(renew.action.client, true);
  assert.equal((await life.accept(renew.id)).ok, false, "the agent cannot renew its own mandate");
  assert.equal(life.dismiss(renew.id).ok, true);
  await life.evaluate();
  assert.equal(find("renew:"), undefined);
  assert.ok(life.snapshot().history.length >= 5);
});

test("余额不足时 accept 返回中英双语的 Agent 额度卡可用备付金不足提示", async () => {
  const poor = await createLocalLedger({
    listings: [{ id: "wordlink-inference", name: "WordLink", nameEn: "WordLink", assetType: "Model", pricingModel: "PerCall", provider: "wordlink", local: { priceUnits: 300_000, fingerprintLabel: FP } }],
  });
  try {
    const poorChain = createLedgerAdapter(poor.client);
    const poorSigners = Object.fromEntries([[poor.accounts.provider.address.toLowerCase(), poor.accounts.provider]]);
    const poorGw = await startServer(createGateway({ listings: poor.listings, chain: poorChain, providers: createProviders({}), signers: poorSigners }), 0);
    try {
      const poorAgent = createAgent({
        wallet: { ledger: poor.client, account: poor.accounts.operator },
        gatewayUrl: `http://127.0.0.1:${poorGw.address().port}`,
        buyerAgentId: AGENT_IDS.buyer,
        llm: null,
      });
      const poorLife = createLife({ agent: poorAgent, auditorUrl: null });
      await poorLife.tick();
      await poorLife.tick();
      await poorLife.evaluate();
      const s = poorLife.snapshot().suggestions.find(x => x.id.startsWith("try:"));
      assert.ok(s);
      for (const acct of [poor.accounts.operator, poor.accounts.buyerOwner]) {
        const bal = await poor.client.balanceOf(acct.address);
        if (bal > 0n) await poor.client.transfer(acct, poor.accounts.platform.address, bal, "drain");
      }
      const res = await poorLife.accept(s.id);
      assert.equal(res.ok, false);
      assert.match(res.error.zh, /Agent 额度卡可用备付金不足（当前 ¥0\.00，本单需 ¥0\.30）/);
      assert.match(res.error.en, /pre-auth card balance is too low \(have ¥0\.00, need ¥0\.30\)/);
    } finally {
      poorGw.close();
    }
  } finally {
    await poor.stop();
  }
});
