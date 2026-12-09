// Native Alipay Escrow & Pixel Office local full stack (~1-2s cold start, zero external dependencies):
//   ledger    pure-Node RFC 8032 Ed25519 + SHA-256 hash-chained Alipay Escrow & Office Ledger (mounted at :8787/ledger/*)
//   gateway   (:8787) HTTP 402 CNY quotes, Alipay Agent Pay / Sandbox escrow, Ed25519 receipts, hosted agents
//   agent     (:8788) Dotti + multi-tenant hosted personal agents & cloud workbench
//   auditor   (:8789) platform canary auditor (SHA-256 Merkle proofs + 2× slashing + Alipay refund)
//   cloud     (:8790) model cloud (uploaded seller models)
//   world     (:8791) pixel office accounts, presence, office plots
//   pose      (:8792) optional real-time RTMO-s live pose-coach server
//
// Run with: npm run local
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { loadAlipayConfig } from "../exchange/alipay/config.mjs";
import { AGENT_IDS, createLocalLedger } from "../exchange/ledger/client.mjs";
import { CNY_ASSET, LAND_ID, LEDGER_ID } from "../exchange/ledger/crypto.mjs";
import { REPO_DIR, loadEnv } from "../exchange/ledger/env.mjs";
import { attachPacks, startServices } from "./services.mjs";

const fileEnv = loadEnv();
const alipayMode = loadAlipayConfig(fileEnv).mode;
const nonMock = alipayMode !== "mock";
const env = {
  ALIPAY_MODE: "",
  AGENT_TENANTS: "on",
  AGENT_TEST_OPEN: nonMock ? "off" : "on",
  AGENT_OPENING_CREDITS: "999999",
  AGENT_CUSTOMER_CREDITS: "999999",
  AGENT_CUSTOMER_DAILY: "999999",
  AGENT_TENANTS_MAX: "200",
  AGENT_LIVE_MAX: "30",
  AGENT_COMPUTERS_MAX: "12",
  AGENT_MAX_STEPS: "300",
  ...fileEnv,
};
const agentStateDir = env.AGENT_STATE_DIR ? path.resolve(REPO_DIR, env.AGENT_STATE_DIR) : path.join(REPO_DIR, "agent/.state");
const worldStateDir = env.WORLD_STATE_DIR ? path.resolve(REPO_DIR, env.WORLD_STATE_DIR) : null;
const ledgerStateFile = nonMock
  ? path.join(agentStateDir, "ledgers", LEDGER_ID, `ledger-${alipayMode}.json`)
  : null;

const GATEWAY_PORT = Number(env.PORT || 8787);
const AGENT_PORT = Number(env.AGENT_PORT || 8788);
const AUDITOR_PORT = Number(env.AUDITOR_PORT || 8789);
const CLOUD_PORT = Number(env.CLOUD_PORT || 8790);
const WORLD_PORT = Number(env.WORLD_PORT || 8791);
const POSE_LIVE_PORT = Number(env.POSE_LIVE_PORT || 8792);
const AUDIT_INTERVAL_MS = Number(env.AUDIT_INTERVAL_MS ?? 0); // 0 = manual only (the demo/game drives audits)
const LIFE_TICK_MS = Number(env.LIFE_TICK_MS ?? 7000); // how often Dotti does something on its own; 0 = off

// Start the real-time RTMO-s live camera & per-minute session server when the Python runtime and ONNX weights exist.
const posePy = path.join(REPO_DIR, "cloud/.runtime/python/bin/python3");
const poseScript = path.join(REPO_DIR, "cloud/examples/pose-coach/live_server.py");
const poseWanted = env.POSE_LIVE !== "off" && existsSync(posePy) && existsSync(poseScript) && existsSync(path.join(REPO_DIR, "third_party/lian-le-ma"));
const poseTaken = poseWanted && await listening(POSE_LIVE_PORT);
if (poseTaken) {
  console.warn(`[pose-live] 端口 ${POSE_LIVE_PORT} 已经有程序在应答，多半是上次没停干净的姿态识别服务。这次不再启动新的一份，由占着端口的那份应答，它跑的可能是旧代码。要换成现在的代码：用 lsof -nP -iTCP:${POSE_LIVE_PORT} -sTCP:LISTEN 查出进程号，kill <进程号> 停掉它，再重启本地栈。
[pose-live] Something already answers on port ${POSE_LIVE_PORT}, most likely the pose server of a run that was not stopped cleanly. No new one is started: the one holding the port answers, and it may run older code.`);
}
const poseChild = poseWanted && !poseTaken
  ? spawn(posePy, [poseScript], { env: { ...process.env, POSE_LIVE_PORT: String(POSE_LIVE_PORT), POSE_LIVE_PARENT_PID: String(process.pid) }, stdio: ["ignore", "pipe", "pipe"] })
  : null;
poseChild?.stdout?.on("data", d => process.stdout.write(d));
poseChild?.stderr?.on("data", d => process.stderr.write(d));
poseChild?.on("error", () => {});

const stoppers = [];
let stopping = false;
async function stopAll() {
  if (stopping) process.exit(1);
  stopping = true;
  setTimeout(() => process.exit(1), 10_000).unref();
  poseChild?.kill("SIGTERM");
  for (const stop of [...stoppers].reverse()) {
    try { await stop(); } catch {}
  }
  process.exit(0);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, stopAll);
process.on("exit", () => { poseChild?.kill("SIGTERM"); });

const t0 = Date.now();
const rawSeed = JSON.parse(readFileSync(path.join(REPO_DIR, "exchange/listings.seed.json"), "utf8")).listings;
const preparedSeed = rawSeed.map(entry => {
  if (!entry.alipay) return entry;
  return {
    ...entry,
    settleAsset: CNY_ASSET,
    price: (entry.alipay.priceFen / 100).toFixed(2),
    local: {
      ...entry.local,
      priceUnits: String(entry.alipay.priceFen * 10_000),
      stakeUnits: String((entry.alipay.stakeFen ?? 1000) * 10_000),
    },
  };
});
const seed = attachPacks(preparedSeed);
const ledgerStack = createLocalLedger({
  listings: seed,
  land: true,
  stateFile: ledgerStateFile,
  env,
  nonMock,
});
stoppers.push(() => ledgerStack.stop());
const listings = seed.map(entry => ledgerStack.listings.find(l => l.id === entry.id) || entry);

const services = await startServices({
  env,
  ledger: ledgerStack.client,
  ledgerEngine: ledgerStack.engine,
  listings,
  accounts: ledgerStack.accounts,
  // Sellers whose receipts this gateway signs locally (including buyerOwner so listings published via chat work locally).
  signers: [ledgerStack.accounts.provider, ledgerStack.accounts.fakeProvider, ledgerStack.accounts.buyerOwner],
  agentIds: AGENT_IDS,
  ports: { gateway: GATEWAY_PORT, agent: AGENT_PORT, auditor: AUDITOR_PORT, cloud: CLOUD_PORT, world: WORLD_PORT },
  land: { id: LAND_ID },
  allowPrivateEndpoints: env.ALLOW_PRIVATE_ENDPOINTS !== "off",
  connect: { network: nonMock ? "alipay" : "local", siteUrl: env.SITE_URL || "http://localhost:5180", publicUrl: env.GATEWAY_PUBLIC_URL || null },
  ...(env.AGENT_STATE_DIR && { stateDir: agentStateDir }),
  ...(worldStateDir && { worldStateDir }),
  lifeTickMs: LIFE_TICK_MS,
  auditIntervalMs: AUDIT_INTERVAL_MS,
});
stoppers.push(() => services.stop());
const { brainCfg, llm, auditSets } = services;

const summary = {
  network: nonMock ? "alipay" : "local",
  rail: "alipay",
  currency: CNY_ASSET,
  ledgerId: ledgerStack.ledgerId,
  landId: ledgerStack.landId,
  gateway: `http://127.0.0.1:${GATEWAY_PORT}`,
  agent: `http://127.0.0.1:${AGENT_PORT}`,
  auditor: `http://127.0.0.1:${AUDITOR_PORT}`,
  cloud: services.cloudUrl,
  world: services.worldUrl,
  agents: Object.fromEntries(Object.entries(AGENT_IDS).map(([k, v]) => [k, v.toString()])),
  accounts: Object.fromEntries(Object.entries(ledgerStack.accounts).map(([k, a]) => [k, a.accountId])),
  listings: ledgerStack.listings.map(l => ({ id: l.id, ledgerListingId: l.ledgerListingId, assetType: l.assetType, pricingModel: l.pricingModel, priceUnits: l.local.priceUnits })),
};
mkdirSync(path.join(REPO_DIR, "exchange/deployments"), { recursive: true });
writeFileSync(path.join(REPO_DIR, "exchange/deployments/local.json"), `${JSON.stringify(summary, null, 2)}\n`);

console.log(`\nAgentLand Alipay-native local stack is up in ${Date.now() - t0}ms
  ledger    ${summary.ledgerId}   Ed25519 + SHA-256 hash-chained escrow · ${summary.gateway}/ledger/status
  gateway   ${summary.gateway}   GET /listings · POST /invoke/:id · other agents: ${summary.gateway}/skill.md
  chat      ${summary.agent}/chat   ${brainCfg ? `Claude Agent SDK · model ${brainCfg.model}` : "off (set ANTHROPIC_API_KEY or LLM_API_KEY)"}
  agent     ${summary.agent}   POST /tasks {task} · GET /decisions   planner: ${llm ? `LLM ${llm.model}` : "rules (set LLM_API_KEY for LLM)"} · life tick ${LIFE_TICK_MS ? `${LIFE_TICK_MS / 1000}s` : "off"}
  auditor   ${summary.auditor}   POST /audit · GET /audits   ${auditSets.length} listings under canary audit · ${AUDIT_INTERVAL_MS ? `auto every ${AUDIT_INTERVAL_MS / 1000}s` : "manual only"}
  cloud     ${services.cloudUrl ?? "off"}   POST /models (upload) · models run for their sellers${services.cloud ? ` · ${Object.entries(services.cloud.engines).map(([k, e]) => `${k} ${e.available ? e.runtime : "off"}`).join(", ")}` : ""}
  world     ${services.worldUrl ?? "off"}   accounts, presence · pixel office plots (${summary.landId})
  pose      ${poseChild ? `http://127.0.0.1:${POSE_LIVE_PORT}   live camera & per-minute workout sessions` : poseTaken ? `http://127.0.0.1:${POSE_LIVE_PORT}   NOT started here: port already in use` : "off"}
  rail      alipay (${services.alipay.mode} mode · ${CNY_ASSET} ¥)
  listings  ${ledgerStack.listings.length} published (see exchange/deployments/local.json)
  buyer     agent #${AGENT_IDS.buyer} · session identity ${ledgerStack.accounts.operator.accountId}
  ${nonMock ? "keys      env + .keys.json (non-mock mode; dev-keys disabled)" : "dev keys  exchange/ledger/dev-keys.mjs (local demo only)"}
Ctrl+C to stop.`);

function listening(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const done = answer => { socket.destroy(); resolve(answer); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(1000, () => done(false));
  });
}
