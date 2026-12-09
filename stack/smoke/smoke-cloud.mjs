// The model cloud, end to end: a seller uploads a model, the platform runs it, other agents pay in RMB to use it.
//   1) Upload   the seller sends the model file to the model cloud; the cloud hashes it, reads what it is, keeps it
//   2) Try      a free trial call loads it in the sandbox and answers, before anything is listed
//   3) List     the seller publishes with the upload's SHA-256 hash as the fingerprint
//   4) Buy      a buyer's agent finds it, pays into Alipay escrow, the cloud answers, the gateway signs the receipt
//   5) Bill     a chat model per call; the pose model per verified rep it counts; zero reps → full refund
//
//   npm run smoke:cloud -- --pose-source <checkout of enterprise-pose-coach> --gguf <model.gguf>
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalLedger } from "../../exchange/ledger/client.mjs";
import { CNY_ASSET, ZERO_ACCOUNT, formatCnyUnits, parseUnits } from "../../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../../exchange/ledger/dev-keys.mjs";
import { REPO_DIR, loadEnv } from "../../exchange/ledger/env.mjs";
import { ASSET_TYPES, PRICING_MODELS } from "../../exchange/ledger/types.mjs";
import { payAndInvoke } from "../../exchange/gateway/client.mjs";
import { exampleEntries } from "../../cloud/pack.mjs";
import { writeZip } from "../../cloud/zip.mjs";
import { squatKeypoints, standingKeypoints } from "../../cloud/examples/pose-coach/synthetic.mjs";
import { attachPacks, startServices } from "../services.mjs";

const flag = name => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : null; };
const env = loadEnv();
const scratch = mkdtempSync(path.join(os.tmpdir(), "agentland-smoke-cloud-"));

let posePackage = flag("pose") ?? env.SMOKE_POSE_PACKAGE ?? null;
const poseSource = flag("pose-source") ?? env.SMOKE_POSE_SOURCE ?? null;
if (!posePackage && poseSource) { posePackage = path.join(scratch, "pose-coach.zip"); await writeZip(posePackage, exampleEntries("pose-coach", poseSource)); }
const gguf = flag("gguf") ?? env.SMOKE_GGUF ?? null;
const baduanjin = flag("pose-test") ?? env.SMOKE_POSE_TEST ?? null;

const seed = attachPacks(JSON.parse(readFileSync(path.join(REPO_DIR, "exchange/listings.seed.json"), "utf8")).listings);
const stack = createLocalLedger({ listings: seed });
const { accounts, client, engine } = stack;
const agentIds = AGENT_IDS;
const listings = seed.map(entry => stack.listings.find(l => l.id === entry.id) || entry);

const fmt = units => formatCnyUnits(BigInt(units));
const read = (functionName, args = []) => client.read(functionName, args);
async function write(account, functionName, args) {
  const out = await client.write(account, functionName, args);
  return { hash: out.txHash, result: out.result };
}
const pending = who => read("pendingWithdrawal", [who, CNY_ASSET]);

const services = await startServices({
  env, ledger: client, ledgerEngine: engine, listings, accounts, agentIds,
  signers: [accounts.provider, accounts.fakeProvider],
  ports: { gateway: 0, agent: 0, auditor: 0, cloud: 0 },
  connect: { network: "local" },
  cloudStateDir: path.join(scratch, "cloud"),
  stateDir: path.join(scratch, "state"),
});
const gw = services.gatewayUrl, cloudUrl = services.cloudUrl;
let failures = 0;
const check = (ok, label, detail = "") => { if (!ok) failures += 1; console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` · ${detail}` : ""}`); };
const skip = (label, why) => { console.log(`– ${label} · 跳过：${why}`); };
const tx = (name, hash) => { console.log(`   · ${name.padEnd(22)} ${hash}`); };

async function upload(file) {
  const res = await fetch(`${cloudUrl}/models`, { method: "POST", headers: { "x-file-name": encodeURIComponent(path.basename(file)), "content-length": String(statSync(file).size) }, body: createReadStream(file), duplex: "half" });
  return { status: res.status, body: await res.json() };
}
const trial = async (id, input) => { const res = await fetch(`${cloudUrl}/models/${id}/try`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input }) }); return { status: res.status, ...(await res.json()) }; };

try {
  const seller = accounts.creator, buyer = accounts.operator;
  const wallet = { ledger: client, account: buyer };
  const health = await (await fetch(`${gw}/health`)).json();
  const cloudHealth = await (await fetch(`${cloudUrl}/health`)).json();
  check(health.cloud?.url === cloudUrl, "网关告诉卖家页面去哪里上传模型", `${cloudUrl} · ${Object.entries(cloudHealth.engines).map(([k, e]) => `${k}: ${e.available ? `${e.runtime}/${e.isolation}` : "off"}`).join(" · ")}`);

  async function list({ id, name, nameEn, modelId, unit, price, defaultUnits }) {
    const metadataURI = `data:application/json,${encodeURIComponent(JSON.stringify({ name, nameEn }))}`;
    const p = await write(seller, "publishHostedListing", [agentIds.creator, ASSET_TYPES.indexOf("Model"), PRICING_MODELS.indexOf("PerCall"), 0, modelId, CNY_ASSET, price, 0, ZERO_ACCOUNT, `custom://${id}`, metadataURI, health.hostingExecutor]);
    tx(`publish ${unit}`, p.hash);
    tx(`stake ${unit}`, (await write(seller, "depositStake", [p.result, parseUnits("1", 6)])).hash);
    const res = await fetch(`${gw}/listings/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, name, nameEn, unit, ledgerListingId: String(p.result), custom: { kind: "cloud", modelId, defaultUnits } }) });
    return { status: res.status, body: await res.json(), listingId: p.result };
  }
  const settle = async (r, price, label) => {
    const b = { buyer: await pending(buyer.address), seller: await pending(seller.address), platform: await pending(accounts.platform.address) };
    tx(`confirm ${label}`, (await write(buyer, "confirmDelivery", [r.orderId])).hash);
    const order = await read("getOrder", [r.orderId]);
    const charged = price * BigInt(order.unitsUsed), refund = order.amount - charged, cut = (charged * 500n) / 10_000n;
    return { order, charged, refund, cut, ok: (await pending(buyer.address)) - b.buyer === refund && (await pending(seller.address)) - b.seller === charged - cut && (await pending(accounts.platform.address)) - b.platform === cut };
  };
  const suffix = Date.now().toString(36).slice(-6);

  if (!posePackage) skip("姿态模型（模型包）", "没有给 --pose 或 --pose-source");
  else {
    console.log("\n① 卖家上传姿态模型包（练了么：RTMO-s + ST-GCN + 计数规则）");
    const up = await upload(posePackage);
    const model = up.body.model;
    check(up.status === 201 && model?.kind === "package", "推理云收下模型包，自己算出 SHA-256，读出它是什么", model ? `${model.package.name} · ${(model.bytes / 1e6).toFixed(1)} MB · ${model.id.slice(0, 18)}…` : JSON.stringify(up.body));
    const t1 = await trial(model.id, { exercise: "squats", keypoints: squatKeypoints(3) });
    check(t1.status === 200 && t1.output?.reps === 3, "试用一次：在沙箱里加载并回答（不收钱）", `冷启动 ${t1.startMs} ms · 数到 ${t1.output?.reps} 次 · ${t1.ms} ms`);

    console.log("\n② 上架：账本指纹就是推理云算出的哈希，按有效次数收费");
    const repPrice = parseUnits("0.01", 6);
    const listed = await list({ id: `pose-coach-${suffix}`, name: "练了么 · 健身动作教练", nameEn: "Pose Coach", modelId: model.id, unit: "verified-rep", price: repPrice, defaultUnits: 20 });
    check(listed.status === 201 && listed.body.offer === "model-cloud" && listed.body.unit === "verified-rep", "网关核对指纹 = 上传文件的哈希，登记成功", `Listing #${listed.listingId}`);
    const bogus = await list({ id: `pose-bogus-${suffix}`, name: "冒名", nameEn: "Impostor", modelId: `0x${"ab".repeat(32)}`, unit: "verified-rep", price: repPrice, defaultUnits: 20 });
    check(bogus.status === 409 && bogus.body.error === "model_not_uploaded", "指纹指向一个推理云里没有的模型：网关拒绝登记", bogus.body.error);

    console.log("\n③ 买家的 Agent 发现并购买");
    const catalog = (await (await fetch(`${gw}/listings`)).json()).listings;
    const found = catalog.find(l => l.id === `pose-coach-${suffix}`);
    check(found?.custom?.kind === "cloud" && found.custom.online && found.custom.model?.task === "pose", "目录里看得到：平台托管 · 在线 · 姿态模型", found ? `${found.custom.model.name} · ${found.custom.model.state}` : "没找到");
    const run = await payAndInvoke({ gatewayUrl: gw, listingId: `pose-coach-${suffix}`, buyerAgentId: agentIds.buyer, units: 10, nonce: `pose-${Date.now()}`, wallet, input: { exercise: "squats", keypoints: squatKeypoints(5), fps: 15 } });
    for (const t of run.txs ?? []) tx(t.functionName, t.hash);
    if (run.failed) check(false, "姿态模型调用失败", run.message ?? run.error);
    else {
      tx("deliver（执行人）", run.deliveryTx);
      check(run.verified && run.result.reps === 5 && run.unitsUsed === 5, "推理云数到 5 个有效深蹲，回执四项校验通过", `${run.result.exerciseLabel} · ${run.result.frames} 帧 · ${run.result.served.ms} ms`);
      const s = await settle(run, repPrice, "pose");
      check(s.ok && Number(s.order.unitsUsed) === 5 && s.refund === repPrice * 5n, "预付 10 次，只收 5 次；卖家 95%，平台 5%", `实收 ${fmt(s.charged)} · 退回 ${fmt(s.refund)}`);
    }
    const idle = await payAndInvoke({ gatewayUrl: gw, listingId: `pose-coach-${suffix}`, buyerAgentId: agentIds.buyer, units: 5, nonce: `idle-${Date.now()}`, wallet, input: { exercise: "squats", keypoints: standingKeypoints(60) } });
    check(idle.failed && idle.refunded && /no verified actions/.test(String(idle.message)), "一个有效动作都没有：不收钱，全额退回", String(idle.message ?? "").slice(0, 80));
    if (baduanjin && existsSync(baduanjin)) {
      const sample = JSON.parse(readFileSync(baduanjin, "utf8"))[0];
      const cls = await payAndInvoke({ gatewayUrl: gw, listingId: `pose-coach-${suffix}`, buyerAgentId: agentIds.buyer, units: 1, nonce: `cls-${Date.now()}`, wallet, input: { task: "classify-baduanjin", keypoints: sample.keypoints } });
      check(!cls.failed && cls.result.label === sample.label, "同一个模型的另一个任务：八段锦招式分类，和标注一致", cls.failed ? cls.message : `${cls.result.movement}（${cls.result.confidence}）`);
    }
  }

  if (!gguf || !existsSync(gguf)) skip("大语言模型（GGUF）", "没有给 --gguf");
  else {
    console.log("\n④ 卖家上传一个 GGUF 大语言模型");
    const up = await upload(gguf);
    const model = up.body.model;
    check(up.status === 201 && model?.kind === "gguf", "推理云读出模型信息（只读文件头）", model ? `${model.model.name} · ${model.model.sizeLabel} · ${model.model.quantization} · 上下文 ${model.model.contextLength}` : JSON.stringify(up.body));
    const t = await trial(model.id, { prompt: "2+3=? Answer with the number only.", max_tokens: 8 });
    check(t.status === 200 && /5/.test(String(t.output?.text)), "试用一次：llama.cpp 在沙箱里加载并回答", `冷启动 ${t.startMs} ms · 回答 ${JSON.stringify(t.output?.text)}`);
    const callPrice = parseUnits("0.02", 6);
    const listed = await list({ id: `llm-cloud-${suffix}`, name: `托管模型 · ${model.model.name}`, nameEn: `Hosted · ${model.model.name}`, modelId: model.id, unit: "call", price: callPrice });
    check(listed.status === 201 && listed.body.unit === "call", "按次收费上架", `Listing #${listed.listingId}`);
    const chat = await payAndInvoke({ gatewayUrl: gw, listingId: `llm-cloud-${suffix}`, buyerAgentId: agentIds.buyer, nonce: `chat-${Date.now()}`, wallet, input: { messages: [{ role: "user", content: "用一句话介绍你自己" }], max_tokens: 80 } });
    if (chat.failed) check(false, "对话调用失败", chat.message ?? chat.error);
    else {
      const s = await settle(chat, callPrice, "chat");
      check(chat.verified && chat.result.text.length > 0 && s.ok && s.charged === callPrice, "买家付一次钱，拿到回答和签名回执", `${chat.result.text.slice(0, 40)}… · ${chat.result.tokensPerSecond ?? "?"} tok/s`);
    }
  }

  const sellerBefore = await client.balanceOf(seller.address);
  const owed = await pending(seller.address);
  if (owed > 0n) {
    tx("withdraw（卖家）", (await write(seller, "withdraw", [CNY_ASSET])).hash);
    check((await client.balanceOf(seller.address)) - sellerBefore === owed, "卖家提现", fmt(owed));
  }
} catch (error) {
  failures += 1; console.log(`✗ ${error.message}`);
} finally {
  await services.stop();
  await stack.stop();
  try { execFileSync("chmod", ["-R", "u+w", scratch]); rmSync(scratch, { recursive: true, force: true }); } catch { console.log(`(could not remove ${scratch})`); }
}

console.log(`\n${failures ? `✗ ${failures} check(s) failed` : "✓ all checks passed"}`);
process.exit(failures ? 1 : 0);
