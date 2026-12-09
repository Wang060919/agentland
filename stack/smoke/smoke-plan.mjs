// The owner's own coding plan, end to end, in a real container (local Alipay escrow ledger).
//   1) the owner's machine goes online with Docker, the Codex harness and their own ChatGPT plan
//   2) the owner's agent orders a job on it: Codex does real work in the container on that plan
//   3) the receipt is verified, the order settles per minute in RMB, and no login is left on disk
//   4) somebody else orders the same thing: refused before the plan is used, refunded in full
//
//   npm run compute:images -- codex     # once
//   npm run smoke:plan                  # uses a little of your plan's quota
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalLedger } from "../../exchange/ledger/client.mjs";
import { CNY_ASSET, ZERO_ACCOUNT, accountFromKey, formatCnyUnits, generateSecretKey, parseUnits, sha256Hex } from "../../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../../exchange/ledger/dev-keys.mjs";
import { ASSET_TYPES, ORDER_STATUS, PRICING_MODELS } from "../../exchange/ledger/types.mjs";
import { payAndInvoke } from "../../exchange/gateway/client.mjs";
import { startServices } from "../services.mjs";
import { enabledPlans, leaksSecret } from "../../exchange/compute/plans.mjs";
import { startWorker } from "../../exchange/compute/worker.mjs";
import { nodeAuthMessage } from "../../exchange/trust/receipt.mjs";

const OWNERS_BUYER = 65n; // the owner's second agent: the ledger does not let one agent buy from itself
const flag = name => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : ""; };
const model = flag("model");
const plans = { codex: { enabled: true, personalUseOnly: true } };
const stack = createLocalLedger({ listings: [] });
const { accounts, client, engine, ledgerId } = stack;
const tmp = mkdtempSync(path.join(os.tmpdir(), "agentland-plan-"));
const workRoot = path.join(tmp, "work");
const read = (functionName, args = []) => client.read(functionName, args);
const write = async (account, functionName, args) => (await client.write(account, functionName, args)).result;
const pending = who => read("pendingWithdrawal", [who, CNY_ASSET]);
const fmt = units => formatCnyUnits(BigInt(units));
const ok = (condition, label, detail = "") => { assert.ok(condition, `${label} ${detail}`); console.log(`✓ ${label}${detail ? ` · ${detail}` : ""}`); };

let services, worker, failed = false;
try {
  const owner = accounts.creator, stranger = accounts.operator;
  engine.setAgentOwner(accounts.platform.accountId, OWNERS_BUYER, owner.address);
  services = await startServices({ env: {}, ledger: client, ledgerEngine: engine, listings: [], accounts, agentIds: AGENT_IDS, signers: [accounts.provider, accounts.fakeProvider], ports: { gateway: 0, agent: 0, auditor: 0 }, stateDir: path.join(tmp, "state") });
  const gw = services.gatewayUrl;
  const health = await (await fetch(`${gw}/health`)).json();

  console.log("① 机主的电脑上线，用自己的编程套餐");
  worker = await startWorker({ gatewayUrl: gw, identity: accountFromKey(generateSecretKey()), owner: owner.address, ledgerId, runtime: "docker", harnesses: { codex: { enabled: true } }, plans, readOrder: id => read("getOrder", [id]), workRoot, log: text => console.log(`   [node] ${text}`) });
  ok(worker.info.runtime === "docker" && worker.harnesses.codex, "节点在线", `${worker.info.isolation} · ${Object.keys(worker.harnesses).join("、")}`);
  const id = "owner-plan-compute", price = parseUnits("0.01", 6), text = { name: "我的电脑 · 编程算力", nameEn: "My machine · coding compute", description: "隔离容器", descriptionEn: "Isolated containers" };
  const listingId = await write(owner, "publishHostedListing", [AGENT_IDS.creator, ASSET_TYPES.indexOf("Compute"), PRICING_MODELS.indexOf("PerMinute"), 1, sha256Hex(worker.nodeId), CNY_ASSET, price, 0, ZERO_ACCOUNT, `custom://${id}`, `data:application/json,${encodeURIComponent(JSON.stringify(text))}`, health.hostingExecutor]);
  await write(owner, "depositStake", [listingId, parseUnits("1", 6)]);
  const signature = await owner.signMessage({ message: nodeAuthMessage(ledgerId, id, worker.nodeId) });
  const bound = await fetch(`${gw}/listings/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, ...text, unit: "minute", ledgerListingId: String(listingId), signature, custom: { kind: "node", nodeId: worker.nodeId, defaultUnits: 5 } }) });
  ok(bound.status === 201, "已上架并绑定这台节点", `Listing #${listingId}`);
  const catalog = JSON.stringify(await (await fetch(`${gw}/listings`)).json());
  ok(!/owner-plan"|ChatGPT plan|"plans"/.test(catalog), "市场目录里不展示套餐，不会被当成商品");

  const buggy = "def median(values):\n    values = sorted(values)\n    return values[len(values) // 2]\n";
  const order = (account, buyerAgentId, nonce) => {
    let seen = 0;
    return payAndInvoke({
      gatewayUrl: gw, listingId: id, buyerAgentId, units: 5, nonce: `${nonce}-${Date.now()}`, wallet: { ledger: client, account },
      input: {
        kind: "agent", harness: "codex", model: { source: "plan", model },
        task: "in/stats.py 里的 median 对偶数个元素算错了。把修好的完整文件写到 out/stats.py（空列表要抛出 ValueError），再写 out/check.py：从同目录导入 stats，用 assert 检查 [3,1,2]、[4,1,3,2] 和空列表，全部通过后打印 PASS。运行 check.py 确认通过。",
        files: [{ name: "stats.py", text: buggy }],
      },
      onProgress: t => { for (const s of (t.steps ?? []).slice(seen)) console.log(`   ${s.label.zh}`); seen = t.steps?.length ?? seen; },
    });
  };

  console.log("\n② 机主自己的 Agent 下单，Codex 在容器里用套餐干活");
  const run = await order(owner, OWNERS_BUYER, "owner");
  if (run.failed) throw new Error(`the plan job failed: ${run.message ?? run.error}`);
  const files = Object.fromEntries((run.result.artifacts ?? []).map(a => [a.name, a.text]));
  ok(files["stats.py"] && files["check.py"], "交回两个文件", `${Object.keys(files).join("、")} · ${run.result.metered.seconds} 秒`);
  ok(run.result.harness === "codex" && run.result.runtime === "docker" && run.result.modelPaidBy === "owner-plan", "在 Docker 容器里跑，用的是机主的套餐");
  console.log(`   Codex：${run.result.text.replace(/\s+/g, " ").slice(0, 160)}`);

  const check = path.join(tmp, "check");
  mkdirSync(check);
  writeFileSync(path.join(check, "stats.py"), files["stats.py"]);
  writeFileSync(path.join(check, "verify.py"), "from stats import median\nassert median([3,1,2]) == 2\nassert median([4,1,3,2]) == 2.5\ntry:\n    median([])\nexcept ValueError:\n    print('VERIFIED')\n");
  const verified = execFileSync("docker", ["run", "--rm", "--network", "none", "--cap-drop", "ALL", "-e", "PYTHONDONTWRITEBYTECODE=1", "-v", `${check}:/w:ro`, "-w", "/w", "python:3.12-alpine", "python3", "verify.py"], { timeout: 60_000 }).toString().trim();
  ok(verified === "VERIFIED", "换一个断网的新容器独立复查：代码确实修好了");

  console.log("\n③ 回执、结算、清理");
  ok(run.verified, "回执校验通过");
  const before = { buyer: await pending(owner.address), platform: await pending(accounts.platform.address) };
  await write(owner, "confirmDelivery", [run.orderId]);
  const settled = await read("getOrder", [run.orderId]);
  const charged = price * BigInt(settled.unitsUsed), fee = (charged * 500n) / 10_000n;
  ok((await pending(accounts.platform.address)) - before.platform === fee, "按实际分钟结算，平台收 5%", `预付 ${fmt(settled.amount)} · 实收 ${fmt(charged)}（${settled.unitsUsed} 分钟）`);
  ok((await pending(owner.address)) - before.buyer === settled.amount - fee, "其余（退款 + 卖家所得）都回到机主账户", fmt(settled.amount - fee));
  const secrets = enabledPlans(plans).codex.prepare(readFileSync(enabledPlans(plans).codex.file, "utf8"), Date.now()).secrets;
  ok(!leaksSecret(run, secrets), "返回内容里没有登录凭证");
  ok(readdirSync(workRoot).length === 0, "任务目录（含临时登录）已删除");

  console.log("\n④ 换一个账户下单：必须拒绝并退款");
  const strangerBefore = await pending(stranger.address);
  const refused = await order(stranger, AGENT_IDS.buyer, "stranger");
  const rejected = await read("getOrder", [refused.orderId]);
  ok(refused.failed && /holder only/.test(String(refused.message)), "别人用不了机主的套餐", String(refused.message).split(" / ")[0]);
  ok(ORDER_STATUS[Number(rejected.status)] === "Rejected" && (await pending(stranger.address)) - strangerBefore === rejected.amount, "这一单全额退回", fmt(rejected.amount));
  const left = execFileSync("docker", ["ps", "-q", "--filter", `name=agentland-${process.pid}-`]).toString().trim();
  ok(!left, "没有残留容器");
} catch (error) {
  failed = true;
  console.error(`✗ ${error.message}`);
} finally {
  await worker?.stop();
  await services?.stop();
  await stack.stop();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failed ? "\n✗ 没有通过 / failed" : "\n✓ 全部通过 / all checks passed");
process.exit(failed ? 1 : 0);
