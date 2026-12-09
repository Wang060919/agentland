// The compute loop, end to end on the native Alipay escrow ledger:
// a seller puts their own machine on the market and other agents use it in RMB.
//   npm run smoke:compute -- --quick
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalLedger } from "../../exchange/ledger/client.mjs";
import { CNY_ASSET, ZERO_ACCOUNT, accountFromKey, formatCnyUnits, generateSecretKey, parseUnits, sha256Hex } from "../../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../../exchange/ledger/dev-keys.mjs";
import { REPO_DIR, loadEnv } from "../../exchange/ledger/env.mjs";
import { ASSET_TYPES, ORDER_STATUS, PRICING_MODELS } from "../../exchange/ledger/types.mjs";
import { payAndInvoke } from "../../exchange/gateway/client.mjs";
import { attachPacks, startServices } from "../services.mjs";
import { nodeAuthMessage } from "../../exchange/trust/receipt.mjs";
import { startWorker } from "../../exchange/compute/worker.mjs";

const QUICK = process.argv.includes("--quick");
const env = loadEnv();
const EXTRA_HARNESSES = String(env.SMOKE_HARNESSES ?? "").split(",").map(s => s.trim()).filter(Boolean);

const seed = attachPacks(JSON.parse(readFileSync(path.join(REPO_DIR, "exchange/listings.seed.json"), "utf8")).listings);
const stack = createLocalLedger({ listings: seed });
const { accounts, client, engine, ledgerId } = stack;
const agentIds = AGENT_IDS;
const listings = seed.map(entry => stack.listings.find(l => l.id === entry.id) || entry);
const stateDir = mkdtempSync(path.join(os.tmpdir(), "agentland-smoke-"));

const fmt = units => formatCnyUnits(BigInt(units));
const read = (functionName, args = []) => client.read(functionName, args);
async function write(account, functionName, args) {
  const out = await client.write(account, functionName, args);
  return { hash: out.txHash, result: out.result };
}
const balanceOf = who => client.balanceOf(who);
const pending = who => read("pendingWithdrawal", [who, CNY_ASSET]);

const localModel = http.createServer(async (req, res) => {
  let raw = ""; for await (const c of req) raw += c;
  const body = JSON.parse(raw || "{}");
  const last = String(body.messages?.at(-1)?.content ?? "");
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ model: body.model, choices: [{ index: 0, message: { role: "assistant", content: `[${body.model}] 收到 ${last.length} 个字符：${last.slice(0, 40)}` }, finish_reason: "stop" }], usage: { prompt_tokens: last.length, completion_tokens: 12 } }));
});
await new Promise(resolve => localModel.listen(0, "127.0.0.1", resolve));
const sellerModel = { baseUrl: env.NODE_LOCAL_MODEL_URL || `http://127.0.0.1:${localModel.address().port}/v1`, model: env.NODE_LOCAL_MODEL || "local-open-weights-demo" };

const services = await startServices({
  env, ledger: client, ledgerEngine: engine, listings, accounts, agentIds,
  signers: [accounts.provider, accounts.fakeProvider],
  ports: { gateway: 0, agent: 0, auditor: 0 },
  connect: { network: "local" },
  stateDir,
});
const gw = services.gatewayUrl;
let failures = 0, worker = null;
const check = (ok, label, detail = "") => { if (!ok) failures += 1; console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` · ${detail}` : ""}`); };
const skip = (label, why) => { console.log(`– ${label} · 跳过：${why}`); };
const tx = (name, hash) => { console.log(`   · ${name.padEnd(24)} ${hash}`); };

try {
  const seller = accounts.creator, buyer = accounts.operator;
  const wallet = { ledger: client, account: buyer };
  const health = await (await fetch(`${gw}/health`)).json();
  const identity = accountFromKey(generateSecretKey());
  const nodeId = identity.address.toLowerCase();
  const suffix = sha256Hex(`${nodeId}:${Date.now()}`).slice(2, 8);
  const nodeOptions = {
    gatewayUrl: gw, ledgerId, sellerModel, runtime: env.NODE_RUNTIME || undefined,
    harnesses: { "claude-code": { enabled: true, acceptedCommercialTerms: true }, ...Object.fromEntries(EXTRA_HARNESSES.map(h => [h, { enabled: true }])) },
    log: text => console.log(`   [node] ${text}`),
  };

  console.log("① 卖家把自己的机器上架：两个商品，背后是同一个算力节点");
  async function publish({ id, name, nameEn, description, descriptionEn, assetType, pricing, price, unit, fingerprint, defaultUnits, decoy = null }) {
    const metadataURI = `data:application/json,${encodeURIComponent(JSON.stringify({ name, nameEn, description, descriptionEn }))}`;
    const p = await write(seller, "publishHostedListing", [agentIds.creator, ASSET_TYPES.indexOf(assetType), PRICING_MODELS.indexOf(pricing), 1, fingerprint, CNY_ASSET, price, 0, ZERO_ACCOUNT, `custom://${id}`, metadataURI, health.hostingExecutor]);
    tx(`publish ${unit}`, p.hash);
    tx(`stake ${unit}`, (await write(seller, "depositStake", [p.result, parseUnits("1", 6)])).hash);
    const bind = async machine => {
      const signature = await seller.signMessage({ message: nodeAuthMessage(ledgerId, id, machine) });
      const res = await fetch(`${gw}/listings/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, name, nameEn, description, descriptionEn, unit, ledgerListingId: String(p.result), signature, custom: { kind: "node", nodeId: machine, defaultUnits } }) });
      return { status: res.status, body: await res.json() };
    };
    if (decoy) {
      const refused = await bind(decoy);
      check(refused.status === 409 && refused.body.error === "node_not_yours", "上架和签名都对，但机器是别人的：网关拒绝绑定（要双方都同意）", refused.body.error);
    }
    const bound = await bind(nodeId);
    if (bound.status !== 201) throw new Error(`gateway refused ${id}: ${JSON.stringify(bound.body)}`);
    return { id, listingId: p.result, price };
  }
  worker = await startWorker({ ...nodeOptions, identity, owner: seller.address });
  check(worker.nodeId === nodeId, "节点用自己的 Ed25519 身份密钥连上网关，无需公网地址", `${worker.info.runtime}（${worker.info.isolation}）· ${worker.info.cpus} 核`);
  const strangersNode = await startWorker({ ...nodeOptions, identity: accountFromKey(generateSecretKey()), owner: accounts.fakeProvider.address });
  const minutePrice = parseUnits("0.05", 6), callPrice = parseUnits("0.01", 6);
  const compute = await publish({ id: `compute-sandbox-${suffix}`, name: "我的电脑 · 沙箱算力", nameEn: "My machine · sandbox compute", description: "隔离沙箱里跑脚本或 Agent，按分钟计费；模型用你自己的密钥", descriptionEn: "Run scripts or agents in an isolated sandbox, billed per minute; bring your own model key", assetType: "Compute", pricing: "PerMinute", price: minutePrice, unit: "minute", fingerprint: sha256Hex(JSON.stringify({ node: nodeId, kind: "sandbox" })), defaultUnits: 2, decoy: strangersNode.nodeId });
  await strangersNode.stop();
  const modelApi = await publish({ id: `model-local-${suffix}`, name: "我的电脑 · 本地模型 API", nameEn: "My machine · local model API", description: "卖家自己机器上跑的开源模型，按次调用", descriptionEn: "An open-weights model running on the seller's own machine, per call", assetType: "Model", pricing: "PerCall", price: callPrice, unit: "call", fingerprint: sha256Hex(`weights of ${sellerModel.model}`), defaultUnits: 1 });
  check(true, "两个上架都已写入账本、交保证金，并授权了托管执行人", `Listing #${compute.listingId}（算力）· #${modelApi.listingId}（模型 API）`);

  const askPrice = input => fetch(`${gw}/invoke/${compute.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyerAgentId: String(agentIds.buyer), input }) });
  await worker.stop();
  const offlineQuote = await askPrice({ kind: "run", code: "print(1)" });
  check(offlineQuote.status === 503, "节点下线后立刻不给报价", `HTTP ${offlineQuote.status}`);
  worker = await startWorker({ ...nodeOptions, identity, owner: seller.address });
  check((await askPrice({ kind: "run", code: "print(1)" })).status === 402, "同一台机器重新上线，不用重新上架就能接单");

  console.log("\n② 买家的 Agent 在目录里发现它");
  const catalog = (await (await fetch(`${gw}/listings`)).json()).listings;
  const found = catalog.filter(l => l.assetType === "Compute" && l.custom?.kind === "node" && l.custom.online && l.custom.jobs?.includes("run")).sort((a, b) => Number(BigInt(a.price) - BigInt(b.price)))[0];
  check(found?.id === compute.id, "按「算力 · 在线 · 能跑脚本」筛到这个节点", found ? `${found.name} · 每分钟 ${fmt(found.price)}` : "没找到");
  check(!JSON.stringify(catalog).includes(sellerModel.baseUrl), "目录里看不到卖家机器的地址");

  console.log("\n③ 买家的脚本在沙箱里运行");
  const csv = "region,amount\n华东,120\n华南,80\n华东,30\n华北,50\n";
  const code = `
import csv, json, os, socket
totals = {}
for row in csv.DictReader(open("in/sales.csv", encoding="utf-8")):
    totals[row["region"]] = totals.get(row["region"], 0) + int(row["amount"])
json.dump(totals, open("out/totals.json", "w", encoding="utf-8"), ensure_ascii=False)
probe = {}
try:
    socket.create_connection(("1.1.1.1", 443), timeout=3); probe["network"] = "REACHED"
except Exception: probe["network"] = "blocked"
try:
    open(${JSON.stringify(path.join(REPO_DIR, "package.json"))}, encoding="utf-8").read(); probe["host_files"] = "READ"
except Exception: probe["host_files"] = "blocked"
probe["env"] = sorted(k for k in os.environ if k != "GPG_KEY" and ("KEY" in k or "TOKEN" in k or "SECRET" in k))
print(json.dumps({"totals": totals, "probe": probe}, ensure_ascii=False))
`;
  const before = { budget: await read("remainingBudget", [agentIds.buyer, buyer.address]), buyerPending: await pending(buyer.address), sellerPending: await pending(seller.address), platformPending: await pending(accounts.platform.address) };
  const run = await payAndInvoke({ gatewayUrl: gw, listingId: compute.id, buyerAgentId: agentIds.buyer, units: 2, nonce: `run-${Date.now()}`, wallet, input: { kind: "run", runtime: "python", code, files: [{ name: "sales.csv", text: csv }] } });
  for (const t of run.txs ?? []) tx(t.functionName, t.hash);
  if (run.failed) throw new Error(`the run job failed: ${run.message ?? run.error}`);
  tx("deliver（执行人）", run.deliveryTx);
  const out = JSON.parse(run.result.stdout);
  check(run.result.exitCode === 0 && out.totals["华东"] === 150 && out.totals["华南"] === 80, "脚本算出了正确结果", JSON.stringify(out.totals));
  check(run.result.artifacts?.[0]?.name === "totals.json", "产物文件带回给买家", run.result.artifacts?.map(a => a.name).join(", "));
  check(out.probe.network === "blocked" && out.probe.host_files === "blocked" && out.probe.env.length === 0, "隔离有效", `${run.result.runtime}（${run.result.isolation}）`);
  check(run.verified && run.verification?.signer?.toLowerCase() === accounts.hosting.address.toLowerCase(), "回执四项校验通过，由托管执行人签名");

  console.log("\n④ 按分钟计费结算");
  tx("confirmDelivery", (await write(buyer, "confirmDelivery", [run.orderId])).hash);
  const order = await read("getOrder", [run.orderId]);
  const charged = (order.amount * BigInt(order.unitsUsed)) / BigInt(order.units), refund = order.amount - charged, platformCut = (charged * 500n) / 10_000n;
  const after = { budget: await read("remainingBudget", [agentIds.buyer, buyer.address]), buyerPending: await pending(buyer.address), sellerPending: await pending(seller.address), platformPending: await pending(accounts.platform.address) };
  check(order.amount === minutePrice * 2n && Number(order.unitsUsed) === 1, "预付 2 分钟，实际计 1 分钟", `运行 ${run.result.metered.seconds} 秒 · 预付 ${fmt(order.amount)}`);
  check(charged === minutePrice && after.buyerPending - before.buyerPending === refund && before.budget[0] - after.budget[0] === charged, "实收 1 分钟，另 1 分钟退回买家，预算只扣实收", `实收 ${fmt(charged)} · 退回 ${fmt(refund)}`);
  check(after.sellerPending - before.sellerPending === charged - platformCut && after.platformPending - before.platformPending === platformCut, "卖家入账 95%，平台 5%", `${fmt(charged - platformCut)} / ${fmt(platformCut)}`);

  console.log("\n⑤ Agent 在沙箱里办事，模型用买家自己的密钥");
  const buyerKey = env.SMOKE_BUYER_API_KEY || env.LLM_API_KEY;
  const base = (env.LLM_BASE_URL || "https://api.deepseek.com").replace(/\/(v1|chat\/completions)?\/?$/, "");
  const task = "in/sales.csv 是销售记录。算出每个地区的销售总额，写到 out/report.md。";
  async function agentJob(harness, model) {
    let seen = 0;
    const r = await payAndInvoke({ gatewayUrl: gw, listingId: compute.id, buyerAgentId: agentIds.buyer, units: 3, nonce: `agent-${harness}-${Date.now()}`, wallet, secrets: { apiKey: buyerKey }, input: { kind: "agent", harness, task, files: [{ name: "sales.csv", text: csv }], model: { source: "buyer", ...model } }, onProgress: t => { for (const s of (t.steps ?? []).slice(seen)) console.log(`   ${s.label.zh}`); seen = t.steps?.length ?? seen; } });
    if (r.failed) return check(false, `${harness}：任务失败`, r.message ?? r.error);
    await write(buyer, "confirmDelivery", [r.orderId]);
    const reportFile = r.result.artifacts?.find(a => a.name === "report.md")?.text ?? "";
    check(r.verified && /150/.test(reportFile) && /80/.test(reportFile), `${harness}：在沙箱里完成任务并交回 report.md`, `${r.result.turns ?? "?"} 轮 · 订单 #${r.orderId}`);
    check(r.result.modelPaidBy === "buyer", `${harness}：模型用量记在买家自己的账号上`);
    check(!JSON.stringify(r.result).includes(buyerKey), `${harness}：结果里没有买家的密钥`);
  }
  if (!buyerKey) {
    skip("内置 Agent 循环", "没有可用的买家模型密钥");
    skip("Claude Code", "同上");
  } else {
    await agentJob("builtin", { baseUrl: base, model: env.LLM_MODEL || "deepseek-chat" });
    if (worker.harnesses["claude-code"]) await agentJob("claude-code", { baseUrl: `${base}/anthropic`, model: env.LLM_MODEL || "deepseek-chat" });
    else skip("Claude Code", "这台机器上没有 Claude Code 程序");
    for (const h of EXTRA_HARNESSES) {
      if (!worker.harnesses[h]) { skip(h, "这台机器上没有它的镜像"); continue; }
      await agentJob(h, h === "opencode" ? { baseUrl: base, model: `deepseek/${env.LLM_MODEL || "deepseek-chat"}`, keyEnv: "DEEPSEEK_API_KEY" } : { baseUrl: base, model: env.LLM_MODEL || "deepseek-chat" });
    }
  }

  console.log("\n⑥ 卖家自己机器上的模型，被当作 API 调用");
  const chat = await payAndInvoke({ gatewayUrl: gw, listingId: modelApi.id, buyerAgentId: agentIds.buyer, units: 1, nonce: `chat-${Date.now()}`, wallet, input: { kind: "chat", messages: [{ role: "user", content: "用一句话介绍你自己" }] } });
  if (chat.failed) check(false, "本地模型 API 调用失败", chat.message ?? chat.error);
  else {
    await write(buyer, "confirmDelivery", [chat.orderId]);
    check(chat.verified && String(chat.result.message?.content ?? "").length > 0 && chat.result.modelPaidBy === "seller", "卖家的本地模型给出了回答，按次计费", `${chat.result.model} · ${fmt(callPrice)} · 订单 #${chat.orderId}`);
  }

  console.log("\n⑦ 合规边界");
  const cheap = await fetch(`${gw}/invoke/${modelApi.id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyerAgentId: String(agentIds.buyer), input: { kind: "run", code: "print(1)" } }) });
  check(cheap.status === 400 && (await cheap.json()).error === "job_not_offered", "按次计费的模型上架不接脚本任务", `HTTP ${cheap.status}`);
  const b7 = { buyerPending: await pending(buyer.address), sellerPending: await pending(seller.address) };
  const oauth = await payAndInvoke({ gatewayUrl: gw, listingId: compute.id, buyerAgentId: agentIds.buyer, units: 1, nonce: `oauth-${Date.now()}`, wallet, secrets: { apiKey: "sk-ant-oat01-this-is-a-subscription-login-not-an-api-key" }, input: { kind: "agent", harness: "builtin", task: "hi", model: { source: "buyer", baseUrl: "https://api.anthropic.com/v1", model: "claude" } } });
  const o7 = await read("getOrder", [oauth.orderId]);
  check(oauth.failed && /subscription/i.test(String(oauth.message)), "把订阅账号的登录凭证当 API 密钥传进来：节点拒绝执行", String(oauth.message ?? "").split(" / ")[0]);
  check(ORDER_STATUS[Number(o7.status)] === "Rejected" && (await pending(buyer.address)) - b7.buyerPending === o7.amount && (await pending(seller.address)) === b7.sellerPending, "这一单全额退回，卖家没有收入", fmt(o7.amount));
  const vendorAsOwn = await startWorker({ ...nodeOptions, identity, owner: seller.address, sellerModel: { baseUrl: "https://api.anthropic.com/v1", apiKey: "sk-ant-api03-sellers-own-key" } }).then(w => { w.stop(); return null; }, e => e);
  check(vendorAsOwn instanceof Error && /vendor|厂商/.test(vendorAsOwn.message), "把自己在模型厂商的账号当作「节点自带的模型」：节点拒绝启动");
  const noTerms = await startWorker({ ...nodeOptions, identity, owner: seller.address, harnesses: { "claude-code": { enabled: true } } }).then(w => { w.stop(); return null; }, e => e);
  check(noTerms instanceof Error && /Commercial Terms|商用条款/.test(noTerms.message), "没有同意 Anthropic 商用条款就启用 Claude Code：节点拒绝启动");

  if (QUICK) skip("超时的任务", "--quick");
  else {
    console.log("\n⑧ 任务跑超了买家付的时间（等约 1 分钟）");
    const b8 = { buyerPending: await pending(buyer.address), sellerPending: await pending(seller.address) };
    const slow = await payAndInvoke({ gatewayUrl: gw, listingId: compute.id, buyerAgentId: agentIds.buyer, units: 1, nonce: `slow-${Date.now()}`, wallet, input: { kind: "run", runtime: "python", code: "while True:\n    pass\n" } });
    const o8 = await read("getOrder", [slow.orderId]);
    check(slow.failed && ORDER_STATUS[Number(o8.status)] === "Rejected", "超时被杀掉，订单拒单", String(slow.message ?? ""));
    check((await pending(buyer.address)) - b8.buyerPending === o8.amount && (await pending(seller.address)) === b8.sellerPending, "不收钱，全额退回", fmt(o8.amount));
  }

  const sellerBefore = await balanceOf(seller.address), owed = await pending(seller.address);
  tx("withdraw（卖家）", (await write(seller, "withdraw", [CNY_ASSET])).hash);
  check((await balanceOf(seller.address)) - sellerBefore === owed, "卖家把这几单的收入提现到自己的账户", fmt(owed));
} catch (error) {
  failures += 1;
  console.log(`✗ ${error.message}`);
} finally {
  await worker?.stop();
  await services.stop();
  await stack.stop();
  localModel.close();
  rmSync(stateDir, { recursive: true, force: true });
}

console.log(`\n${failures ? `✗ ${failures} check(s) failed` : "✓ all checks passed"}`);
process.exit(failures ? 1 : 0);
