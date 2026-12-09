// End-to-end smoke check of the native Alipay Escrow Ledger + HTTP 402 + Canary Audit loop:
//   1–3) Dotti gets a one-line task → plans & scores candidates → posts a demand → pays into RMB escrow
//        → gateway verifies → seller runs → Ed25519 receipt delivered → Dotti verifies → 90/5/5 settlement.
//   4)   Platform canary audit of the impostor (`fake-wordlink`): wrong answer → SHA-256 Merkle challenge
//        → 2× deposit slashed + Alipay refund.
//   5)   Canary audit of the honest seller: correct answer → confirmed.
//   6)   The same kind of task again: Dotti now skips the caught impostor and buys from the honest seller.
//   7)   The seller withdraws settled RMB earnings.
//
//   npm run smoke
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalLedger } from "../../exchange/ledger/client.mjs";
import { CNY_ASSET, formatCnyUnits } from "../../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../../exchange/ledger/dev-keys.mjs";
import { REPO_DIR, loadEnv } from "../../exchange/ledger/env.mjs";
import { ORDER_STATUS } from "../../exchange/ledger/types.mjs";
import { attachPacks, startServices } from "../services.mjs";

const env = loadEnv();
const TASKS = [
  "帮我用 WordLink 查一下单词 ubiquitous 的意思",
  "Look up the word resilient with the WordLink model",
  "用 WordLink 解释一下 serendipity 这个词",
];

const seed = attachPacks(JSON.parse(readFileSync(path.join(REPO_DIR, "exchange/listings.seed.json"), "utf8")).listings);
const stack = createLocalLedger({ listings: seed });
const { accounts, client, engine } = stack;
const agentIds = AGENT_IDS;
const listings = seed.map(entry => stack.listings.find(l => l.id === entry.id) || entry);
const stateDir = mkdtempSync(path.join(os.tmpdir(), "agentland-smoke-"));

const fmt = units => formatCnyUnits(BigInt(units));
const write = async (account, functionName, args) => (await client.write(account, functionName, args)).txHash;
const status = async orderId => ORDER_STATUS[Number((await client.read("getOrder", [BigInt(orderId)])).status)];

const services = await startServices({
  env, ledger: client, ledgerEngine: engine, listings, accounts, agentIds,
  signers: [accounts.provider, accounts.fakeProvider],
  ports: { gateway: 0, agent: 0, auditor: 0 },
  connect: { network: "local" },
  stateDir,
});
let failures = 0;

try {
  console.log(`Planner: ${services.llm ? `LLM ${services.llm.model}` : "rules"} · gateway ${services.gatewayUrl}\n`);

  // 1–3) Dotti's autonomous purchases
  for (const task of TASKS) {
    const decision = await services.agent.runTask(task);
    console.log(`▶ ${task}`);
    for (const line of decision.log) console.log(`   ${line.zh}`);
    for (const s of decision.steps) {
      if (s.status === "awaiting-review") {
        s.confirmTx = await write(accounts.operator, "confirmDelivery", [BigInt(s.orderId)]);
        s.status = "settled";
        console.log(`   主人验收订单 #${s.orderId}（新卖家首单）`);
      }
      const final = s.orderId ? await status(s.orderId) : null;
      const txs = [
        ["postDemand", s.demandTx],
        ...(s.txs || []).map(t => [t.functionName, t.hash]),
        ["deliver", s.deliveryTx],
        ["confirmDelivery", s.confirmTx],
        ["challenge", s.challengeTx],
      ].filter(([, h]) => h);
      for (const [name, h] of txs) console.log(`   · ${name.padEnd(16)} ${h}`);
      const ok = final === "Settled" && s.verified;
      if (!ok) failures += 1;
      console.log(`   ${ok ? "✓" : "✗"} 订单 #${s.orderId ?? "-"} ${s.chosen?.id ?? ""} → ${final ?? s.status}${s.chosen ? ` · ${fmt(s.chosen.amount)}` : ""}\n`);
    }
    if (!decision.steps.length) { failures += 1; console.log(`   ✗ ${decision.status}: ${decision.error ?? ""}\n`); }
  }

  // 4–5) Canary audits
  for (const [id, expected] of [["fake-wordlink", "slashed"], ["wordlink-inference", "passed"]]) {
    const { audit, error } = await services.auditor.auditOnce(id);
    const final = audit?.orderId ? await status(audit.orderId) : null;
    const ok = audit?.status === expected;
    if (!ok) failures += 1;
    console.log(`${ok ? "✓" : "✗"} 抽查 ${id}：${audit?.status ?? error?.zh}（订单 #${audit?.orderId ?? "-"} → ${final ?? "-"}）`);
    for (const [name, h] of [["confirmDelivery", audit?.confirmTx], ["challenge", audit?.challengeTx], ["resolveChallenge", audit?.resolveTx]]) if (h) console.log(`   · ${name.padEnd(16)} ${h}`);
  }

  // 6) After the impostor is caught, the same kind of task must go to the honest seller
  {
    const task = "再用 WordLink 查一下单词 ephemeral";
    const decision = await services.agent.runTask(task);
    const s = decision.steps[0];
    if (s?.status === "awaiting-review") {
      s.confirmTx = await write(accounts.operator, "confirmDelivery", [BigInt(s.orderId)]);
      s.status = "settled";
    }
    const final = s?.orderId ? await status(s.orderId) : null;
    const ok = s?.chosen?.id === "wordlink-inference" && final === "Settled";
    if (!ok) failures += 1;
    console.log(`\n▶ ${task}\n   ${s?.reason?.zh ?? decision.error ?? ""}`);
    console.log(`${ok ? "✓" : "✗"} 抓到作假后 Dotti 换卖家：订单 #${s?.orderId ?? "-"} ${s?.chosen?.id ?? "-"} → ${final ?? s?.status ?? decision.status}`);
  }

  // 7) Revenue split and withdrawal
  const pending = who => client.read("pendingWithdrawal", [who, CNY_ASSET]);
  const collaborator = (await client.read("getListing", [BigInt(listings.find(l => l.id === "wordlink-inference").ledgerListingId)])).collaborator;
  const split = { seller: await pending(accounts.provider.address), collaborator: await pending(collaborator), platform: await pending(accounts.platform.address) };
  console.log(`\n待提现：卖家 ${fmt(split.seller)} · 协作者 ${fmt(split.collaborator)} · 平台 ${fmt(split.platform)}`);
  if (split.seller > 0n) {
    const before = await client.balanceOf(accounts.provider.address);
    const hash = await write(accounts.provider, "withdraw", [CNY_ASSET]);
    const after = await client.balanceOf(accounts.provider.address);
    console.log(`✓ 卖家提现 ${fmt(after - before)}  ${hash}`);
  }
} finally {
  await services.stop();
  await stack.stop();
  rmSync(stateDir, { recursive: true, force: true });
}

console.log(`\n${failures ? `✗ ${failures} check(s) failed` : "✓ all checks passed"}`);
process.exit(failures ? 1 : 0);
