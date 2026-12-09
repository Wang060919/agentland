// A compute node: the program a seller runs on their own machine to sell its spare capacity.
//
//   npm run compute:node -- --owner 0xYourWallet
//   npm run compute:node -- --owner 0xYourWallet --model-url http://127.0.0.1:11434/v1 --model qwen2.5
//   (the options are remembered in exchange/compute/node.config.json; later just: npm run compute:node)
//
// It connects out to the gateway (no public address, no open port) with its own identity key
// (exchange/compute/identity.mjs) and names the wallet it works for. It needs no wallet key: the seller signs
// in their browser that this node stands behind a listing. Then it pulls paid jobs and runs each one
// in the sandbox (exchange/compute/sandbox.mjs): a container when Docker is running, the macOS kernel sandbox
// otherwise.
//
// Three kinds of job:
//   run    the buyer's script (python / node / sh) with their files; stdout and out/ go back
//   agent  an agent harness works on a task in the sandbox (exchange/compute/harness.mjs). The model is the
//          buyer's own account, or a model this node hosts itself — never the seller's vendor account
//          (exchange/compute/compliance.mjs)
//   chat   a plain chat completion from the model this node hosts: the seller's local model as an API
//
// Metering is wall-clock time: the gateway bills whole minutes used, capped by the minutes paid for.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { LEDGER_ID, isAccountId } from "../ledger/crypto.mjs";
import { nodeHelloMessage } from "../trust/receipt.mjs";
import { checkModel, checkNodeConfig } from "./compliance.mjs";
import { CLI_HARNESSES, availableHarnesses, runBuiltinAgent, runCliHarness } from "./harness.mjs";
import { CONFIG_FILE, KEY_FILE, adoptLegacy, loadNodeIdentity } from "./identity.mjs";
import { enabledPlans, installPlanLogin, checkPlanOrder, leaksSecret, planUnsafe, redact } from "./plans.mjs";
import { collectOutputs, createJobDir, createSandbox, detectRuntimes } from "./sandbox.mjs";

const bi = (zh, en) => ({ zh, en });
const say = r => `${r.zh} / ${r.en}`;
const RUNTIMES = { python: { file: "main.py", argv: f => ["python", f] }, node: { file: "main.mjs", argv: f => ["node", f] }, sh: { file: "main.sh", argv: f => ["sh", f] } };

/**
 * @param {object} cfg
 * @param {string} cfg.gatewayUrl
 * @param {object} cfg.identity            Ed25519 account of the node's own key (its accountId is the node id)
 * @param {string} cfg.owner               AgentLand account ID (al_...) of the seller this node works for
 * @param {string} [cfg.ledgerId]
 * @param {string} [cfg.exchange]
 * @param {"docker"|"seatbelt"} [cfg.runtime]   default: the best one this host has
 * @param {object} [cfg.harnesses]         { "claude-code": { enabled, acceptedCommercialTerms }, codex: { enabled }, … }
 * @param {object} [cfg.plans]             { codex: { enabled, personalUseOnly } } the owner's own coding plans, for the
 *                                         owner's own orders only (plans.mjs). Never announced to the market.
 * @param {(orderId: bigint) => Promise<object>} [cfg.readOrder]   getOrder on the ledger. Required with plans.
 * @param {object} [cfg.sellerModel]       { baseUrl, model, apiKey? } a model this node hosts itself (self-hosted only)
 */
export async function startWorker({ gatewayUrl, identity, owner, ledgerId, exchange, runtime, harnesses = {}, plans = {}, readOrder = null, sellerModel = null, images = {}, workRoot = path.join(os.tmpdir(), "agentland-node"), concurrency = 2, fetchImpl = fetch, log = () => {} }) {
  if (!isAccountId(owner)) throw new Error("owner must be the seller's AgentLand account ID (al_…)");
  const nodeId = (identity.accountId ?? identity.address).toLowerCase();
  const effectiveLedgerId = ledgerId ?? exchange ?? LEDGER_ID;
  const problems = checkNodeConfig({ sellerModel, harnesses, plans });
  if (problems.length) throw new Error(`node configuration refused: ${problems.map(say).join("; ")}`);
  const found = detectRuntimes();
  const chosen = runtime ? found.find(r => r.id === runtime) : found[0];
  if (!chosen) throw new Error(runtime ? `sandbox runtime "${runtime}" is not available on this host (found: ${found.map(r => r.id).join(", ") || "none"})` : "no sandbox runtime on this host: start Docker, or run on macOS");
  const harnessImages = Object.fromEntries(Object.entries(CLI_HARNESSES).map(([id, h]) => [id, h.image]));
  const sandbox = createSandbox({ runtime: chosen.id, images: { ...harnessImages, ...images }, log });
  const offered = availableHarnesses(harnesses, chosen.id, { images });
  const ownPlans = enabledPlans(plans);
  if (Object.keys(ownPlans).length && chosen.id !== "docker") throw new Error(say(bi("编程套餐只能在 Docker 容器里用，请先启动 Docker", "A coding plan only runs in a Docker container: start Docker first")));
  if (Object.keys(ownPlans).length && !readOrder) throw new Error("plans need readOrder: the node must check plan orders in the escrow ledger itself");
  const plansInUse = new Set(); // one job at a time per plan login
  const planOrders = new Set(); // each order runs on a plan once, however often it is handed out
  const base = gatewayUrl.replace(/\/$/, "");
  const info = {
    runtime: chosen.id, isolation: chosen.isolation, platform: `${process.platform}/${process.arch}`,
    cpus: os.cpus().length, memoryMb: Math.round(os.totalmem() / 1e6),
    jobKinds: ["run", "agent", ...(sellerModel ? ["chat"] : [])],
    harnesses: Object.fromEntries(Object.entries(offered).map(([id, h]) => [id, { label: h.label, protocol: h.protocol, verified: h.verified }])),
    sellerModel: sellerModel?.model ?? null,
  };

  let token = null;
  async function call(route, body) {
    const res = await fetchImpl(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`the gateway refused this node: ${payload.error ?? res.status}${payload.hint ? ` (${payload.hint})` : ""}`);
    return payload;
  }
  /** Prove we hold this node's key by signing a fresh challenge, and say whose listings we work for. */
  async function register() {
    const { nonce } = await call("/nodes/challenge", { nodeId });
    const signature = await identity.signMessage({ message: nodeHelloMessage(effectiveLedgerId, nodeId, owner, nonce) });
    ({ token } = await call("/nodes/register", { nodeId, owner, nonce, signature, info }));
  }
  const post = (suffix, body) => fetchImpl(`${base}/nodes/${nodeId}/${suffix}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).catch(() => null);

  const running = new Map(); // jobId → AbortController
  async function runJob(job) {
    const started = Date.now();
    const deadline = started + job.budgetMs;
    const abort = new AbortController();
    running.set(job.id, abort);
    const onStep = step => { post(`jobs/${job.id}/progress`, { step }); };
    const input = job.input ?? {};
    const ws = createJobDir(workRoot, job.id, input.files);
    const isolation = { runtime: sandbox.runtime, isolation: sandbox.isolation };
    let planId = null, secrets = [];
    try {
      let result;
      if (input.kind === "run") {
        const rt = RUNTIMES[input.runtime ?? "python"];
        if (!rt) throw new Error(say(bi(`不支持的运行时 ${input.runtime}（可用：python、node、sh）`, `unsupported runtime ${input.runtime} (python, node, sh)`)));
        if (!String(input.code ?? "").trim()) throw new Error(say(bi("没有要运行的代码（input.code）", "nothing to run (input.code)")));
        writeFileSync(path.join(ws.dir, rt.file), String(input.code));
        onStep({ tool: "run", label: bi(`在${sandbox.isolation === "container" ? "容器" : "沙箱"}里运行 ${rt.file}（断网）`, `Running ${rt.file} in the ${sandbox.isolation === "container" ? "container" : "sandbox"} (no network)`) });
        const r = await sandbox.exec({ jobDir: ws.dir, argv: [...rt.argv(rt.file), ...(Array.isArray(input.args) ? input.args.map(String).slice(0, 12) : [])], timeoutMs: Math.max(1000, deadline - Date.now()) });
        if (r.timedOut) throw new Error(`not finished within the ${job.units} ${job.units === 1 ? "minute" : "minutes"} paid for`);
        result = { kind: "run", exitCode: r.code, stdout: r.stdout, stderr: r.stderr, artifacts: collectOutputs(ws.dir), network: "none", ...isolation };
      } else if (input.kind === "agent") {
        const harnessId = input.harness ?? "builtin";
        const harness = offered[harnessId];
        if (!harness) throw new Error(say(bi(`这个节点没有开放 ${harnessId}（可用：${Object.keys(offered).join("、")}）`, `this node does not offer ${harnessId} (available: ${Object.keys(offered).join(", ")})`)));
        if (!String(input.task ?? "").trim()) throw new Error(say(bi("没有任务（input.task）", "no task (input.task)")));
        // a CLI harness runs on the buyer's own account (or the owner's plan, for the owner); only the built-in loop may use the node's self-hosted model
        const wanted = harnessId === "builtin" || input.model?.source === "plan" ? input.model : { ...input.model, source: "buyer" };
        const model = checkModel(wanted, { apiKey: job.secrets?.apiKey ?? null, sellerModel, payer: job.payer, owner, plans: ownPlans, harness: harnessId });
        if (!model.ok) throw new Error(say(model.reason));
        if (model.apiKey && model.payer === "buyer") secrets = [model.apiKey];
        if (model.plan) {
          if (plansInUse.has(model.planId)) throw new Error(say(bi("这个套餐正在跑另一个任务，等它结束再下单", "This plan is busy with another job; order again when it is done")));
          plansInUse.add(planId = model.planId); // claimed before the first await, so two jobs cannot both pass
          const order = await readOrder(BigInt(job.orderId)).catch(error => { throw new Error(say(bi("没能在托管台账核对这一单，没有动用套餐", `Could not check this order in the escrow ledger, so the plan was not used (${String(error.shortMessage ?? error.message).slice(0, 120)})`))); });
          const refusal = checkPlanOrder({ job, order, owner });
          if (refusal) throw new Error(say(refusal));
          if (planOrders.has(String(job.orderId))) throw new Error(say(bi("这一单已经用套餐执行过了", "This order has already run on the plan")));
          planOrders.add(String(job.orderId));
          secrets = installPlanLogin(model.plan, ws.dir);
        }
        const turns = Math.max(2, Math.min(30, Number(input.maxTurns) || 12));
        const task = `${input.task}${ws.notes?.length ? `\n\n(${ws.notes.map(n => `${n.name} is the plain text of ${n.from}`).join("; ")})` : ""}`;
        const out = harnessId === "builtin"
          ? await runBuiltinAgent({ sandbox, job: ws, task, model, turns, deadline, onStep, signal: abort.signal, fetchImpl })
          : await runCliHarness({ sandbox, harnessId, harness, job: ws, task, model: { ...model, keyEnv: input.model?.keyEnv }, turns, timeoutMs: Math.max(1000, deadline - Date.now()), signal: abort.signal, secrets, onStep });
        result = { kind: "agent", harness: harnessId, text: out.text, turns: out.turns, usage: out.usage ?? null, artifacts: collectOutputs(ws.dir), modelPaidBy: model.payer, network: harnessId === "builtin" ? "none" : "egress", ...isolation };
        if (leaksSecret(result, secrets)) throw new Error(say(bi("结果里出现了登录凭证或密钥，已拦下，不会交付", "The result contained a login or key; it was held back and not delivered")));
      } else if (input.kind === "chat") {
        const model = checkModel({ source: "seller", model: input.model }, { sellerModel });
        if (!model.ok) throw new Error(say(model.reason));
        const messages = (Array.isArray(input.messages) ? input.messages : [{ role: "user", content: String(input.prompt ?? "") }]).slice(0, 40).map(m => ({ role: String(m.role), content: String(m.content ?? "").slice(0, 40_000) }));
        onStep({ tool: "chat", label: bi(`调用节点自托管的模型 ${model.model}`, `Calling the node's self-hosted model ${model.model}`) });
        const res = await fetchImpl(`${model.baseUrl}/chat/completions`, { method: "POST", signal: abort.signal, headers: { "content-type": "application/json", authorization: `Bearer ${model.apiKey}` }, body: JSON.stringify({ model: model.model, messages, temperature: Number(input.temperature) || 0, max_tokens: Math.min(4096, Number(input.maxTokens) || 1024) }) });
        if (!res.ok) throw new Error(`the node's model answered ${res.status}`);
        const data = await res.json();
        result = { kind: "chat", model: model.model, message: data.choices?.[0]?.message ?? null, usage: data.usage ?? null, modelPaidBy: "seller" };
      } else throw new Error(say(bi("input.kind 只能是 run、agent 或 chat", "input.kind must be run, agent or chat")));
      await post(`jobs/${job.id}/result`, { ok: true, result, seconds: (Date.now() - started) / 1000 });
    } catch (error) {
      const message = redact(error.message, secrets);
      log(`job ${job.id} failed: ${message}`);
      await post(`jobs/${job.id}/result`, { ok: false, error: abort.signal.aborted ? "cancelled by the buyer" : message });
    } finally {
      running.delete(job.id);
      if (planId) plansInUse.delete(planId);
      ws.remove(); // nothing of the buyer's job, files or keys stays on the seller's disk
    }
  }

  let stopped = false;
  await register();
  const loop = (async () => {
    while (!stopped) {
      try {
        if (running.size >= concurrency) { await new Promise(r => setTimeout(r, 300)); continue; }
        const res = await fetchImpl(`${base}/nodes/${nodeId}/next`, { headers: { authorization: `Bearer ${token}` } });
        if (res.status === 401) { await register(); continue; } // the gateway restarted and forgot us
        const body = await res.json().catch(() => ({}));
        for (const id of body.cancel ?? []) running.get(id)?.abort();
        if (body.job) runJob(body.job);
      } catch (error) {
        if (!stopped) { log(`node ${nodeId}: gateway unreachable (${error.message}), retrying`); await new Promise(r => setTimeout(r, 2000)); }
      }
    }
  })();

  return {
    nodeId, owner: owner.toLowerCase(), info, harnesses: offered,
    /** Leave first, so nobody pays into a machine that is shutting down. */
    async stop() {
      stopped = true;
      for (const a of running.values()) a.abort();
      await Promise.race([post("leave", {}), new Promise(r => setTimeout(r, 1500))]);
      await Promise.race([loop, new Promise(r => setTimeout(r, 500))]);
    },
  };
}

// ── run as a program ─────────────────────────────────────────────────────────────────────────
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { loadEnv, REPO_DIR } = await import("../ledger/env.mjs");
  const env = loadEnv();
  const flag = name => { const i = process.argv.indexOf(`--${name}`); return i > 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : null; };
  const file = env.NODE_CONFIG || adoptLegacy(REPO_DIR, CONFIG_FILE);
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const gatewayUrl = flag("gateway") || env.GATEWAY_URL || saved.gatewayUrl || "http://127.0.0.1:8787";
  const owner = flag("owner") || env.NODE_OWNER || saved.owner;
  const sellerModel = process.argv.includes("--no-model") ? null : flag("model-url") ? { baseUrl: flag("model-url"), model: flag("model") || "local-model" } : saved.sellerModel ?? null;
  if (!isAccountId(owner)) {
    console.error("告诉节点它为哪个账号工作（卖家页会给出完整命令） / Say which account this node works for (the seller page shows the full command):\n\n  npm run compute:node -- --owner al_YourAccountId\n");
    process.exit(1);
  }
  const { account: identity, nodeId, created } = loadNodeIdentity(env.NODE_KEY_FILE || adoptLegacy(REPO_DIR, KEY_FILE));
  let worker, readOrder = null;
  try {
    const health = await (await fetch(`${gatewayUrl.replace(/\/$/, "")}/health`)).json();
    const healthLedgerId = health.ledgerId ?? health.exchange ?? LEDGER_ID;
    if (Object.values(saved.plans ?? {}).some(p => p?.enabled)) {
      const { DEV_ACCOUNTS } = await import("../ledger/dev-keys.mjs");
      const { createHttpLedgerClient } = await import("../ledger/client.mjs");
      const trusted = (env.NODE_TRUSTED_LEDGERS || "").split(",").map(s => s.trim()).filter(Boolean);
      const unsafe = planUnsafe({
        owner, exchange: healthLedgerId,
        realExchanges: trusted,
        demoWallets: Object.values(DEV_ACCOUNTS).map(a => a.accountId),
      });
      if (unsafe) throw new Error(say(unsafe));
      const ledger = createHttpLedgerClient(gatewayUrl, { ledgerId: healthLedgerId });
      readOrder = orderId => ledger.getOrder(orderId);
    }
    worker = await startWorker({
      gatewayUrl, identity, owner, ledgerId: healthLedgerId,
      runtime: env.NODE_RUNTIME || saved.runtime, harnesses: saved.harnesses ?? {}, plans: saved.plans ?? {}, readOrder, sellerModel, images: saved.images ?? {}, log: console.warn,
    });
  } catch (error) {
    console.error(`节点没有启动 / The node did not start: ${error.cause?.code === "ECONNREFUSED" ? `连不上网关 / cannot reach the gateway at ${gatewayUrl}` : error.message}`);
    process.exit(1);
  }
  // remember what worked, keep everything else the seller configured by hand (harnesses, images, runtime)
  const { listings: _unused, nodeId: _old, ...rest } = saved;
  writeFileSync(file, `${JSON.stringify({ harnesses: {}, ...rest, gatewayUrl, owner, sellerModel }, null, 2)}\n`);
  console.log(`
节点已上线 / Node online${created ? "（新身份 / new identity）" : ""}

  节点 ID / Node ID   ${nodeId}
  （把它粘贴到卖家页 / paste it on the seller page）

  归属账号 / owner     ${owner}
  网关 / gateway       ${gatewayUrl}
  隔离 / isolation     ${worker.info.runtime} (${worker.info.isolation})
  Agent                ${Object.keys(worker.harnesses).join(", ")}
  自托管模型 / model   ${worker.info.sellerModel ?? "无 / none"}

Ctrl+C 下线 / to go offline`);
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => { await worker.stop(); process.exit(0); });
}
