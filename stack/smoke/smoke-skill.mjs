// The whole skill loop, end to end on the native Alipay escrow ledger, with an independent seller:
//   1) Upload   messy zip → gateway /skills/intake → rules + AI → valid skill pack & listing draft
//   2) Publish  seller publishes hosted listing (appointing hosting executor) → guarantee deposit → register
//   3) Use      buyer delegates a task with a file → hosted agent runs → executor signs Ed25519 receipt
//   4) Bill     charged = price × steps used; unused steps refunded; 95% seller / 5% platform; withdraw
//   5) Refund   too few steps → rejected & refunded in full
//
//   npm run smoke:skill
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalLedger } from "../../exchange/ledger/client.mjs";
import { CNY_ASSET, ZERO_ACCOUNT, formatCnyUnits, parseUnits, sha256Hex } from "../../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../../exchange/ledger/dev-keys.mjs";
import { REPO_DIR, loadEnv } from "../../exchange/ledger/env.mjs";
import { ASSET_TYPES, ORDER_STATUS } from "../../exchange/ledger/types.mjs";
import { payAndInvoke } from "../../exchange/gateway/client.mjs";
import { attachPacks, startServices } from "../services.mjs";
import { writeZip } from "../../exchange/providers/skill-intake.mjs";
import { MESSY_SKILL_FILES, SAMPLE_CONTRACT } from "./_fixture-messy-skill.mjs";

const env = loadEnv();
const seed = attachPacks(JSON.parse(readFileSync(path.join(REPO_DIR, "exchange/listings.seed.json"), "utf8")).listings);
const stack = createLocalLedger({ listings: seed });
const { accounts, client, engine } = stack;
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

const services = await startServices({
  env, ledger: client, ledgerEngine: engine, listings, accounts, agentIds,
  signers: [accounts.provider, accounts.fakeProvider],
  ports: { gateway: 0, agent: 0, auditor: 0 },
  connect: { network: "local" },
  stateDir,
});
const gw = services.gatewayUrl;
let failures = 0;
const check = (ok, label, detail = "") => { if (!ok) failures += 1; console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` · ${detail}` : ""}`); };
const tx = (name, hash) => { console.log(`   · ${name.padEnd(22)} ${hash}`); };

try {
  const seller = accounts.creator, buyer = accounts.operator;
  const health = await (await fetch(`${gw}/health`)).json();
  check(health.hostingExecutor?.toLowerCase() === accounts.hosting.address.toLowerCase(), "网关公布了托管执行人身份", health.hostingExecutor);
  if (!health.intake?.ai) console.log("  （这个网关没有配置模型：技能整理只走规则，托管 Agent 无法执行，第 3 步之后会失败）");

  console.log("\n① 上传压缩包 → 规则整理 + AI 整理");
  const zip = writeZip(MESSY_SKILL_FILES);
  const started = await (await fetch(`${gw}/skills/intake`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ zipBase64: zip.toString("base64") }) })).json();
  let job, shown = 0;
  for (;;) {
    job = await (await fetch(`${gw}/skills/intake/${started.id}`)).json();
    for (const s of job.steps.slice(shown)) console.log(`   ${s.label.zh}`);
    shown = job.steps.length;
    if (job.status !== "running") break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const intake = job.result;
  check(job.status === "done" && intake?.ok, "整理完成，技能包合规", intake ? `${intake.stats.references} 份参考 · ${intake.stats.scripts} 个脚本 · ${intake.stats.dropped} 个文件没收进包 · 引擎 ${intake.engine}` : job.error);
  if (!intake?.ok) throw new Error(`intake failed: ${JSON.stringify(intake?.problems ?? job.error)}`);
  for (const n of intake.notes) console.log(`   - ${n.zh}`);
  check(intake.pack.instructions.trim().length > 200, "缺失的技能说明已由 AI 补写", `${intake.pack.instructions.length} 字`);
  check(intake.listing.name && intake.listing.nameEn && intake.listing.description && intake.listing.descriptionEn, "上架信息中英文齐全", `${intake.listing.name} / ${intake.listing.nameEn}`);
  console.log(`   建议：每步 ¥${intake.listing.pricePerStep} · 默认 ${intake.listing.defaultSteps} 步`);

  console.log("\n② 卖家签名上架（授权托管执行人）→ 锁保证金 → 网关登记");
  const price = parseUnits(intake.listing.pricePerStep, 6);
  const steps = intake.listing.defaultSteps;
  const id = `agent-${intake.listing.nameEn.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "skill"}-${sha256Hex(`${intake.fingerprint}:${Date.now()}`).slice(2, 8)}`;
  const metadataURI = `data:application/json,${encodeURIComponent(JSON.stringify({ name: intake.listing.name, nameEn: intake.listing.nameEn, description: intake.listing.description, descriptionEn: intake.listing.descriptionEn }))}`;
  const published = await write(seller, "publishHostedListing", [agentIds.creator, ASSET_TYPES.indexOf("Skill"), 0, 0, intake.fingerprint, CNY_ASSET, price, 0, ZERO_ACCOUNT, `custom://${id}`, metadataURI, health.hostingExecutor]);
  const listingId = published.result;
  tx("publishHostedListing", published.hash);
  const stake = parseUnits("1", 6);
  tx("depositStake", (await write(seller, "depositStake", [listingId, stake])).hash);
  check((await read("executorOf", [listingId])).toLowerCase() === accounts.hosting.address.toLowerCase(), `账本 Listing #${listingId} 的托管执行人就是网关`, `卖家 ${seller.address.slice(0, 10)}…`);
  const reg = await fetch(`${gw}/listings/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, name: intake.listing.name, nameEn: intake.listing.nameEn, description: intake.listing.description, descriptionEn: intake.listing.descriptionEn, unit: "step", ledgerListingId: String(listingId), custom: { kind: "agent", pack: intake.pack, defaultUnits: steps } }) });
  const regBody = await reg.json();
  check(reg.status === 201, "网关核对「技能包哈希 = 账本指纹」后接受登记", reg.status === 201 ? id : JSON.stringify(regBody));
  const catalog = (await (await fetch(`${gw}/listings`)).json()).listings.find(l => l.id === id);
  check(catalog && !JSON.stringify(catalog).includes(intake.pack.instructions.slice(0, 40)), "目录里能看到这个技能，但看不到技能包内容");
  if (health.art) {
    let art = null;
    for (let i = 0; i < 90 && !art; i++) { art = (await (await fetch(`${gw}/listings`)).json()).listings.find(l => l.id === id)?.art ?? null; if (!art) await new Promise(resolve => setTimeout(resolve, 2000)); }
    const png = art ? Buffer.from(await (await fetch(`${gw}${art}`)).arrayBuffer()) : null;
    const file = png && path.join(os.tmpdir(), `agentland-smoke-art-${id}.png`);
    if (file) writeFileSync(file, png);
    check(png && png.readUInt32BE(0) === 0x89504e47, "网关给新技能画好了一张展台图", file ?? "3 分钟内没出来");
  }

  console.log("\n③ 买家的 Agent 委派任务（预付 单价 × 步数）→ 托管 Agent 执行 → 执行人签 Ed25519 回执");
  const wallet = { ledger: client, account: buyer };
  const before = { budget: await read("remainingBudget", [agentIds.buyer, buyer.address]), buyerPending: await pending(buyer.address), sellerPending: await pending(seller.address), platformPending: await pending(accounts.platform.address) };
  let seen = 0;
  const out = await payAndInvoke({
    gatewayUrl: gw, listingId: id, buyerAgentId: agentIds.buyer, units: steps, nonce: `skill-${Date.now()}`, wallet,
    input: { task: "帮我看看这份租房合同有哪些风险，签之前要问房东什么。", files: [{ name: "contract.txt", text: SAMPLE_CONTRACT }] },
    onProgress: task => { for (const s of (task.steps ?? []).slice(seen)) console.log(`   托管 Agent：${s.label.zh}`); seen = task.steps?.length ?? seen; },
  });
  for (const t of out.txs ?? []) tx(t.functionName, t.hash);
  if (out.failed) throw new Error(`the hosted task failed: ${out.message ?? out.error}`);
  tx("deliver（执行人）", out.deliveryTx);
  const escrow = price * BigInt(steps);
  check(BigInt(out.quote.amount) === escrow, "报价 = 每步单价 × 步数预算", `${fmt(price)} × ${steps} 步 = ${fmt(escrow)}`);
  check(out.verified, "回执四项校验通过（签名来自卖家授权的执行人）", `签名人 ${out.verification?.signer?.slice(0, 10)}…`);
  check(out.verification?.signer?.toLowerCase() === accounts.hosting.address.toLowerCase(), "回执确实由托管执行人签名");
  const artifacts = out.result?.artifacts ?? [];
  check(String(out.result?.text ?? "").length > 40 && artifacts.length > 0, "买家拿到了答案和产物文件", `${artifacts.map(a => a.name).join(", ")} · 用了 ${out.unitsUsed}/${steps} 步`);
  check(!JSON.stringify(out.result).includes(intake.pack.scripts[0]?.code.slice(0, 60) ?? "\u0000"), "交付里没有技能包的脚本源码");

  console.log("\n④ 验收结算：按实际步数收费，没用完的退回，卖家 / 平台分账");
  tx("confirmDelivery", (await write(buyer, "confirmDelivery", [out.orderId])).hash);
  const order = await read("getOrder", [out.orderId]);
  const used = BigInt(order.unitsUsed), charged = (order.amount * used) / BigInt(order.units), refund = order.amount - charged;
  const platformCut = (charged * 500n) / 10_000n, sellerCut = charged - platformCut;
  const after = { budget: await read("remainingBudget", [agentIds.buyer, buyer.address]), buyerPending: await pending(buyer.address), sellerPending: await pending(seller.address), platformPending: await pending(accounts.platform.address) };
  check(ORDER_STATUS[Number(order.status)] === "Settled", `订单 #${out.orderId} 已结算`);
  check(charged === price * used, "实收 = 每步单价 × 实际步数", `${fmt(price)} × ${used} = ${fmt(charged)}`);
  check(after.buyerPending - before.buyerPending === refund, "没用完的步数退回买家", `预付 ${fmt(order.amount)} − 实收 ${fmt(charged)} = 退回 ${fmt(refund)}`);
  check(before.budget[0] - after.budget[0] === charged, "预算授权只扣了实收部分", `总预算剩 ${fmt(after.budget[0])}`);
  check(after.sellerPending - before.sellerPending === sellerCut, "卖家入账 95%", fmt(sellerCut));
  check(after.platformPending - before.platformPending === platformCut, "平台入账 5%", fmt(platformCut));
  const sellerBefore = await balanceOf(seller.address);
  tx("withdraw（卖家）", (await write(seller, "withdraw", [CNY_ASSET])).hash);
  check((await balanceOf(seller.address)) - sellerBefore === after.sellerPending, "卖家把收入提现到自己的账户", fmt(after.sellerPending));

  console.log("\n⑤ 步数给得太少：做不完，不收钱，全额退回");
  const b2 = { budget: await read("remainingBudget", [agentIds.buyer, buyer.address]), buyerPending: await pending(buyer.address), sellerPending: await pending(seller.address) };
  const short = await payAndInvoke({ gatewayUrl: gw, listingId: id, buyerAgentId: agentIds.buyer, units: 1, nonce: `skill-short-${Date.now()}`, wallet, input: { task: "看看这份合同的风险。", files: [{ name: "contract.txt", text: SAMPLE_CONTRACT }] } });
  for (const t of short.txs ?? []) tx(`${t.functionName}（1 步）`, t.hash);
  const o2 = await read("getOrder", [short.orderId]);
  const a2 = { budget: await read("remainingBudget", [agentIds.buyer, buyer.address]), buyerPending: await pending(buyer.address), sellerPending: await pending(seller.address) };
  if (short.failed) {
    check(ORDER_STATUS[Number(o2.status)] === "Rejected", `订单 #${short.orderId} 没做完，已拒单`, short.message ?? "");
    check(a2.buyerPending - b2.buyerPending === o2.amount && a2.budget[0] === b2.budget[0], "预付全额退回，预算恢复", fmt(o2.amount));
    check(a2.sellerPending === b2.sellerPending, "卖家这一单没有收入");
  } else {
    check(Number(short.unitsUsed) === 1, `订单 #${short.orderId} 一步就做完了，按 1 步收费`, fmt(price));
    await write(buyer, "confirmDelivery", [short.orderId]);
  }
} catch (error) {
  failures += 1;
  console.log(`✗ ${error.message}`);
} finally {
  await services.stop();
  await stack.stop();
  rmSync(stateDir, { recursive: true, force: true });
}

console.log(`\n${failures ? `✗ ${failures} check(s) failed` : "✓ all checks passed"}`);
process.exit(failures ? 1 : 0);
