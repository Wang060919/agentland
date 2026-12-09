import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { AGENT_IDS, createLocalLedger } from "../ledger/client.mjs";
import { CNY_ASSET, sha256Hex } from "../ledger/crypto.mjs";
import { ORDER_STATUS } from "../ledger/types.mjs";
import { createAlipayRail } from "../alipay/index.mjs";
import { createLedgerAdapter } from "../gateway/ledger-adapter.mjs";
import { createGateway, startServer } from "../gateway/gateway.mjs";
import { createProviders } from "../providers/index.mjs";
import { createAgent } from "../../agent/agent.mjs";
import { createAuditor } from "./auditor.mjs";
import { wordlinkProbes } from "./auditor-service.mjs";

const FP = "wordlink-1.5b-weights-v1";
const CATALOG = [
  { id: "wordlink-inference", name: "WordLink 1.5B Inference", assetType: "Model", pricingModel: "PerCall", provider: "wordlink", local: { priceUnits: 100_000, fingerprintLabel: FP }, alipay: { priceFen: 10, stakeFen: 1000 } },
  { id: "fake-wordlink", name: "WordLink 1.5B Inference（冒充者）", assetType: "Model", pricingModel: "PerCall", provider: "fake-wordlink", local: { priceUnits: 60_000, as: "fakeProvider", fingerprintLabel: FP, stakeUnits: 1_000_000 }, alipay: { priceFen: 6, stakeFen: 100 } },
  { id: "pose-session", name: "RTMPose 姿态识别", assetType: "Physical", pricingModel: "PerCall", provider: "rtmpose", local: { priceUnits: 50_000, delivery: "Async" }, alipay: { priceFen: 5, stakeFen: 1000 } },
];

let stack, server, auditor, gatewayUrl, providers, alipay, slashRefunds = [];
const exRead = (fn, args) => stack.client.read(fn, args);
const registryId = id => BigInt(stack.listings.find(l => l.id === id).ledgerListingId);

before(async () => {
  stack = createLocalLedger({ listings: CATALOG });
  const chain = createLedgerAdapter(stack.client);
  const signers = Object.fromEntries([stack.accounts.provider, stack.accounts.fakeProvider].map(a => [a.accountId, a]));
  providers = createProviders({});
  alipay = createAlipayRail({ env: { ALIPAY_MODE: "mock" } });
  const internalBuyer = {
    async createOrder({ listing, buyerAgentId, units, requestHash }) {
      const targetAgent = BigInt(buyerAgentId || AGENT_IDS.auditor);
      const actor = targetAgent === AGENT_IDS.auditor ? stack.accounts.platform : stack.accounts.operator;
      const { result: orderId } = await stack.client.write(actor, "createOrder", [
        BigInt(listing.ledgerListingId), targetAgent, 0n, Number(units), requestHash, 600n, 120n,
      ]);
      return { orderId: orderId.toString(), buyerAgentId: targetAgent.toString(), payer: actor.accountId, buyerAddress: actor.accountId };
    },
  };
  server = await startServer(createGateway({
    listings: CATALOG.map(c => stack.listings.find(l => l.id === c.id)),
    chain,
    ledgerEngine: stack.engine,
    providers,
    signers,
    alipay,
    internalBuyer,
    connect: { platformAddress: stack.accounts.platform.accountId },
  }), 0);
  gatewayUrl = `http://127.0.0.1:${server.address().port}`;
  auditor = createAuditor({
    wallet: { ledger: stack.client, account: stack.accounts.platform },
    gatewayUrl,
    auditorAgentId: AGENT_IDS.auditor,
    references: { [sha256Hex(FP).toLowerCase()]: { name: "WordLink 参考实例", run: providers.wordlink, probes: () => wordlinkProbes(4) } },
    onSlash: async ({ orderId }) => {
      const r = await alipay.refundOrder(String(orderId), { reason: "slash" });
      slashRefunds.push({ orderId: String(orderId), ok: r?.ok, refundFen: r?.refundFen });
      return r;
    },
  });
});
after(async () => { server?.close(); await stack?.stop(); });

test("init commits a probe-set Merkle root in the ledger for every listing that claims the WordLink fingerprint", async () => {
  const sets = await auditor.init();
  assert.deepEqual(sets.map(s => s.listingId).sort(), ["fake-wordlink", "wordlink-inference"]);
  for (const s of sets) assert.equal((await exRead("canaryRoot", [registryId(s.listingId)])).toLowerCase(), s.root.toLowerCase());
  assert.match(await exRead("canaryRoot", [registryId("pose-session")]), /^0x0+$/, "no reference model → not audited");
});

test("honest seller passes the probe: order confirmed, seller earns reputation", async () => {
  const { ok, audit } = await auditor.auditOnce("wordlink-inference");
  assert.ok(ok, JSON.stringify(audit));
  assert.equal(audit.status, "passed");
  assert.equal(ORDER_STATUS[Number((await exRead("getOrder", [BigInt(audit.orderId)])).status)], "Settled");
  assert.equal((await exRead("reputationOf", [AGENT_IDS.provider])).totalSold, 1n);
});

test("impostor fails the probe: challenged with the revealed Merkle proof, stake slashed & Alipay refund triggered", async () => {
  const stakeBefore = (await exRead("getListing", [registryId("fake-wordlink")])).stake;
  const { audit } = await auditor.auditOnce("fake-wordlink");
  assert.equal(audit.status, "slashed", JSON.stringify(audit));
  assert.equal(audit.verdict.pass, false);
  const order = await exRead("getOrder", [BigInt(audit.orderId)]);
  assert.equal(ORDER_STATUS[Number(order.status)], "Slashed");
  assert.equal((await exRead("getListing", [registryId("fake-wordlink")])).stake, stakeBefore - order.amount * 2n);
  const rep = await exRead("reputationOf", [AGENT_IDS.fakeProvider]);
  assert.equal(rep.challengesLost, 1n);
  assert.equal(await exRead("pendingWithdrawal", [stack.accounts.platform.accountId, CNY_ASSET]) >= order.amount * 3n, true, "refund + 2× slash to the auditor");
  assert.equal(slashRefunds.length, 1, "onSlash triggered a real Alipay refund for the slashed order");
  assert.equal(slashRefunds[0].ok, true);
  assert.equal(slashRefunds[0].refundFen, 6);
});

test("probes are single-use; the auto-picker skips a caught seller", async () => {
  const before = auditor.status().find(s => s.listingId === "wordlink-inference").used;
  const { audit } = await auditor.auditOnce();
  assert.equal(audit.listingId, "wordlink-inference", "caught impostor is not re-audited, honest one is");
  assert.equal(auditor.status().find(s => s.listingId === "wordlink-inference").used, before + 1);
  assert.equal(auditor.status().find(s => s.listingId === "fake-wordlink").used, 1);
});

test("after the audit, Dotti blacklists the impostor and auto-confirms the proven honest seller", async () => {
  const agent = createAgent({
    wallet: { ledger: stack.client, account: stack.accounts.operator },
    gatewayUrl, buyerAgentId: AGENT_IDS.buyer, llm: null,
  });
  const d = await agent.runTask("帮我用 ubiquitous 造个英语句子");
  const s = d.steps[0];
  assert.equal(s.chosen.id, "wordlink-inference");
  assert.match(s.reason.zh, /被抓过作假 1 次，拉黑/);
  assert.equal(s.status, "settled", "seller proven by the platform's passed audits → auto-confirm");
  assert.match(s.result.text, /ubiquitous: Smartphones have become ubiquitous/);
});
