import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { checkModel, checkNodeConfig, isSelfHosted, isVendorHost, looksLikeSubscriptionCredential } from "./compliance.mjs";
import { availableHarnesses, CLI_HARNESSES } from "./harness.mjs";
import { PLANS, enabledPlans, installPlanLogin, checkPlanOrder, leaksSecret, planUnsafe, redact } from "./plans.mjs";
import { ORDER_STATUS } from "../ledger/types.mjs";
import { requestHashFor } from "../trust/receipt.mjs";
import { collectOutputs, createJobDir, createSandbox, detectRuntimes, dockerArgs, envFileText, insideJob, seatbeltProfile } from "./sandbox.mjs";

const root = mkdtempSync(path.join(os.tmpdir(), "agentland-sandbox-test-"));
after(() => rmSync(root, { recursive: true, force: true }));
const runtimes = detectRuntimes();

test("docker arguments: no network, read-only root, no capabilities, limits, one writable mount, clean env", () => {
  const args = dockerArgs({ jobDir: "/jobs/a", image: "python:3.12-alpine", argv: ["python3", "main.py"], envFile: "/private/env", name: "j1" });
  const s = args.join(" ");
  for (const flag of ["--rm", "--network none", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges", "--pids-limit 256", "--memory 1024m", "--cpus 2", "--user 65534:65534", "-v /jobs/a:/work:rw", "-w /work", "--env-file /private/env"]) assert.ok(s.includes(flag), `missing ${flag}`);
  assert.equal(args.filter(a => a === "-v").length, 1, "exactly one mount");
  assert.ok(!s.includes("--privileged") && !s.includes("docker.sock"));
  assert.deepEqual(args.slice(-3), ["python:3.12-alpine", "python3", "main.py"]);
  assert.ok(dockerArgs({ jobDir: "/j", image: "i", argv: ["x"], network: "egress" }).join(" ").includes("--network bridge"));
  assert.equal(envFileText({ OPENAI_API_KEY: "sk-1", B: "x=y" }), "OPENAI_API_KEY=sk-1\nB=x=y\n");
  assert.throws(() => envFileText({ "bad name": "1" }), /bad environment name/);
  assert.throws(() => envFileText({ A: "1\nLD_PRELOAD=/x" }), /bad environment value/);
});

test("seatbelt profile: network denied unless egress, writes only in the job dir, home and keychain out of reach", () => {
  const p = seatbeltProfile({ jobDir: "/jobs/a", readable: ["/opt/py"] });
  assert.match(p, /\(deny network\*\)/);
  assert.match(p, /\(deny file-write\*\)/);
  assert.match(p, /\(allow file-write\* \(subpath "\/jobs\/a"\)/);
  assert.match(p, /\(deny file-read\* \(subpath "\/Users"\)/);
  assert.match(p, /com\.apple\.SecurityServer/);
  const egress = seatbeltProfile({ jobDir: "/jobs/a", network: "egress" });
  assert.ok(!egress.includes("(deny network*)") && egress.includes("(deny network-inbound)"));
});

test("job directory: buyer file names are flattened, paths cannot climb out, outputs are collected", () => {
  const job = createJobDir(root, "t/1", [{ name: "../../evil.txt", text: "x" }, { name: "数据.csv", text: "a,b\n1,2" }, { name: ".hidden", text: "no" }]);
  assert.deepEqual(job.inputs.sort(), ["evil.txt", "数据.csv"].sort());
  assert.ok(existsSync(path.join(job.dir, "in/evil.txt")) && !existsSync(path.join(job.dir, "../evil.txt")));
  assert.throws(() => insideJob(job.dir, "../x"), /not allowed/);
  assert.throws(() => insideJob(job.dir, "/etc/passwd"), /not allowed/);
  writeFileSync(insideJob(job.dir, "out/report.md"), "# ok");
  assert.deepEqual(collectOutputs(job.dir).map(a => [a.name, a.text]), [["report.md", "# ok"]]);
  job.remove();
  assert.ok(!existsSync(job.dir));
});

test("who pays for the model: buyer's own key or the seller's self-hosted model, nothing else", () => {
  assert.ok(isVendorHost("api.anthropic.com") && isVendorHost("api.deepseek.com") && !isVendorHost("127.0.0.1"));
  assert.ok(isSelfHosted("127.0.0.1") && isSelfHosted("gpu-box") && isSelfHosted("ollama.local") && !isSelfHosted("api.openai.com"));
  assert.ok(looksLikeSubscriptionCredential("sk-ant-oat01-abc") && !looksLikeSubscriptionCredential("sk-ant-api03-abc") && !looksLikeSubscriptionCredential("sk-1234567890"));

  const buyer = checkModel({ source: "buyer", baseUrl: "https://api.deepseek.com/", model: "deepseek-chat" }, { apiKey: "sk-buyer" });
  assert.deepEqual([buyer.ok, buyer.payer, buyer.baseUrl], [true, "buyer", "https://api.deepseek.com"]);
  assert.equal(checkModel({ source: "buyer", baseUrl: "https://api.anthropic.com" }, { apiKey: "sk-ant-oat01-xyz" }).code, "subscription_credential");
  assert.equal(checkModel({ source: "buyer", baseUrl: "https://api.anthropic.com" }, {}).code, "buyer_key_required");
  assert.equal(checkModel({ source: "buyer" }, { apiKey: "sk-x" }).code, "model_endpoint_required");

  const local = checkModel({ source: "seller" }, { sellerModel: { baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5" } });
  assert.deepEqual([local.ok, local.payer, local.model], [true, "seller", "qwen2.5"]);
  // the seller's own vendor account must never serve a buyer
  assert.equal(checkModel({ source: "seller" }, { sellerModel: { baseUrl: "https://api.anthropic.com", apiKey: "sk-ant-api03-seller" } }).code, "seller_vendor_account");
  assert.equal(checkModel({ source: "seller" }, { sellerModel: { baseUrl: "https://my-relay.example.com/v1" } }).code, "seller_vendor_account");
  assert.equal(checkModel({ source: "seller" }, {}).code, "no_seller_model");

  assert.equal(checkNodeConfig({ sellerModel: { baseUrl: "http://localhost:11434/v1" } }).length, 0);
  assert.equal(checkNodeConfig({ sellerModel: { baseUrl: "https://api.openai.com/v1" } }).length, 1);
  assert.equal(checkNodeConfig({ harnesses: { "claude-code": { enabled: true } } }).length, 1);
  assert.equal(checkNodeConfig({ harnesses: { "claude-code": { enabled: true, acceptedCommercialTerms: true } } }).length, 0);
});

const OWNER = "al_00000000000000000000000000000000000000aa", STRANGER = "al_00000000000000000000000000000000000000bb";

test("a coding plan serves its holder only: the wallet that paid must own the node", () => {
  const plans = enabledPlans({ codex: { enabled: true, personalUseOnly: true } });
  const ask = (ctx, model = { source: "plan" }) => checkModel(model, { plans, harness: "codex", owner: OWNER, ...ctx });
  assert.deepEqual([ask({ payer: OWNER.toLowerCase() }).ok, ask({ payer: OWNER }).payer], [true, "owner-plan"]);
  assert.equal(ask({ payer: STRANGER }).code, "plan_owner_only");
  assert.equal(ask({ payer: null }).code, "plan_owner_only");
  assert.equal(ask({ payer: undefined, owner: undefined }).code, "plan_owner_only", "two missing wallets are not a match");
  assert.equal(ask({ payer: OWNER, plans: {} }).code, "no_plan");
  assert.equal(ask({ payer: OWNER, harness: "opencode" }, { source: "plan", plan: "codex" }).code, "no_plan", "a plan only works in its own program");
  assert.equal(ask({ payer: OWNER }, { source: "plan", plan: "constructor" }).code, "no_plan");

  // API keys issued by a coding plan are personal too
  for (const model of [{ baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4", model: "glm" }, { baseUrl: "https://open.bigmodel.cn", model: "zhipuai-coding-plan/glm-5.3" }, { baseUrl: "https://api.kimi.com/coding/v1", model: "kimi-for-coding" }]) {
    assert.equal(checkModel({ source: "buyer", ...model }, { apiKey: "key-123456", payer: STRANGER, owner: OWNER }).code, "plan_owner_only");
    assert.equal(checkModel({ source: "buyer", ...model }, { apiKey: "key-123456", payer: OWNER, owner: OWNER }).ok, true);
  }
  assert.equal(checkModel({ source: "buyer", baseUrl: "https://relay.example.com/v1" }, { apiKey: "sk-kimi-abcdef", payer: STRANGER, owner: OWNER }).code, "plan_owner_only");

  const config = plan => checkNodeConfig({ harnesses: { codex: { enabled: true } }, plans: plan }).length;
  assert.equal(config({ codex: { enabled: true, personalUseOnly: true } }), 0);
  assert.equal(config({ codex: { enabled: true } }), 1, "personal use must be confirmed");
  assert.equal(config({ claude: { enabled: true, personalUseOnly: true }, gemini: { enabled: true, personalUseOnly: true } }), 2, "Claude and Gemini plans are not supported");
  assert.equal(checkNodeConfig({ plans: { codex: { enabled: true, personalUseOnly: true } } }).length, 1, "the plan needs its program");
});

test("a plan stays off where the owner's account can be impersonated: local dev ledger and public demo accounts", () => {
  const real = "agentland-alipay-prod", local = "agentland-alipay-dev";
  const ask = ctx => planUnsafe({ owner: OWNER, exchange: real, realExchanges: [real], demoWallets: [STRANGER], ...ctx });
  assert.equal(ask({}), null);
  assert.equal(ask({ exchange: real.toUpperCase(), owner: OWNER.toLowerCase() }), null, "letter case does not matter");
  assert.match(ask({ exchange: local }).en, /local dev ledger/);
  assert.match(ask({ exchange: undefined, realExchanges: [undefined] }).en, /local dev ledger/, "a missing ledger is not a match");
  assert.match(ask({ serviceWallets: [OWNER.toLowerCase()] }).en, /service accounts/, "an account the services sign for is not the owner's alone");
  assert.match(ask({ owner: STRANGER.toUpperCase().replace("AL_", "al_") }).en, /demo account/);
});

test("the node checks a plan order in the ledger itself: payer, state, and that this is the request that was paid for", () => {
  const input = { kind: "agent", harness: "codex", task: "fix it", model: { source: "plan" } };
  const job = { orderId: "7", listingId: "my-pc", input, payer: OWNER, request: { buyerAgentId: "81", nonce: "n-1" } };
  const status = name => ORDER_STATUS.indexOf(name);
  const order = { payer: OWNER, status: status("Accepted"), requestHash: requestHashFor("my-pc", "81", input, "n-1") };
  const ask = (o = {}, j = {}) => checkPlanOrder({ job: { ...job, ...j }, order: { ...order, ...o }, owner: OWNER.toLowerCase() });
  assert.equal(ask(), null);
  assert.equal(ask({ status: status("Funded") }), null);
  assert.match(ask({ payer: STRANGER }).en, /not paid by/, "whatever payer the gateway claims");
  assert.match(checkPlanOrder({ job, order: { ...order, payer: undefined }, owner: undefined }).en, /not paid by/);
  for (const over of ORDER_STATUS.filter(s => !["Funded", "Accepted"].includes(s))) assert.match(ask({ status: status(over) }).en, /already over/, over);
  assert.match(ask({}, { input: { ...input, task: "something else" } }).en, /not the one/, "another task attached to a real order");
  assert.match(ask({}, { listingId: "other" }).en, /not the one/);
  assert.match(ask({}, { request: { buyerAgentId: "81", nonce: "n-2" } }).en, /not the one/);
  assert.match(ask({}, { request: undefined }).en, /not the one/, "an older gateway that does not send it");
});

test("a job gets a cut-down plan login: no refresh token, refused when nearly expired, never in a result", () => {
  const now = Date.now();
  const jwt = exp => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000) })).toString("base64url")}.signature`;
  const file = path.join(root, "auth.json");
  const save = (token, refreshed = now) => writeFileSync(file, JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: token, id_token: "id-token-123", refresh_token: "refresh-me-not", account_id: "a" }, last_refresh: new Date(refreshed).toISOString() }));
  const plan = enabledPlans({ codex: { enabled: true, authFile: file } }).codex;
  const job = createJobDir(root, "plan");
  const token = jwt(now + 3_600_000);
  save(token);
  const secrets = installPlanLogin(plan, job.dir, now);
  const copy = readFileSync(path.join(job.dir, ".codex/auth.json"), "utf8");
  assert.ok(copy.includes(token) && !copy.includes("refresh-me-not"));
  assert.equal(collectOutputs(job.dir).length, 0, "the login is not a deliverable");
  assert.ok(leaksSecret({ text: `here: ${token}` }, secrets));
  assert.ok(leaksSecret({ artifacts: [{ name: "x", base64: Buffer.from(`\xff${token}`, "latin1").toString("base64") }] }, secrets));
  assert.ok(!leaksSecret({ text: "all good", artifacts: [{ name: "a", text: "ok" }] }, secrets));
  assert.equal(redact(`failed with ${token}!`, secrets), "failed with [redacted]!");
  job.remove();

  save(jwt(now + 60_000));
  assert.throws(() => installPlanLogin(plan, root, now), /about to expire/);
  save(token, now - 8 * 24 * 3_600_000);
  assert.throws(() => installPlanLogin(plan, root, now), /about to expire/, "Codex would try to renew it, and our copy cannot");
  assert.throws(() => PLANS.codex.prepare(JSON.stringify({ OPENAI_API_KEY: "sk-x" }), now), /codex login/);
});

test("docker harnesses are offered only when their image is here; buyers cannot choose arbitrary variables", () => {
  const config = { codex: { enabled: true }, opencode: { enabled: true } };
  const offered = availableHarnesses(config, "docker", { hasImage: image => image === CLI_HARNESSES.codex.image });
  assert.deepEqual(Object.keys(offered), ["builtin", "codex"]);
  assert.deepEqual(CLI_HARNESSES.opencode.env({ apiKey: "k", keyEnv: "DEEPSEEK_API_KEY" }), { DEEPSEEK_API_KEY: "k" });
  for (const keyEnv of ["PATH", "LD_PRELOAD", "DOCKER_HOST", "NODE_OPTIONS"]) assert.throws(() => CLI_HARNESSES.opencode.env({ apiKey: "k", keyEnv }), /keyEnv/);
});

// The real thing, on every backend this host has: a job can compute and write its deliverable,
// and cannot reach the network, the seller's files, or anything outside its own directory.
for (const rt of runtimes) {
  test(`${rt.id}: a job runs, and cannot reach the network, the host's files or the host's environment`, { timeout: 180_000 }, async () => {
    const sandbox = createSandbox({ runtime: rt.id });
    const canary = path.join(os.homedir(), ".zshrc"); // any file of the host user's
    const outside = path.join(root, `outside-${rt.id}.txt`);
    const job = createJobDir(root, `iso-${rt.id}`, [{ name: "numbers.txt", text: "3\n4\n5\n" }]);
    process.env.AGENTLAND_SELLER_SECRET = "must-not-leak";
    writeFileSync(path.join(job.dir, "main.py"), `
import json, os, socket, sys
out = {}
out["sum"] = sum(int(x) for x in open("in/numbers.txt"))
open("out/result.txt", "w").write(str(out["sum"]))
try:
    socket.create_connection(("1.1.1.1", 443), timeout=3); out["network"] = "REACHED"
except Exception as e: out["network"] = "blocked"
try:
    open(${JSON.stringify(canary)}).read(); out["host_file"] = "READ"
except Exception as e: out["host_file"] = "blocked"
try:
    open(${JSON.stringify(outside)}, "w").write("x"); out["write_outside"] = "WROTE"
except Exception as e: out["write_outside"] = "blocked"
out["seller_env"] = os.environ.get("AGENTLAND_SELLER_SECRET", "absent")
out["home"] = os.environ.get("HOME")
print(json.dumps(out))
`);
    const r = await sandbox.exec({ jobDir: job.dir, argv: ["python", "main.py"], timeoutMs: 120_000 });
    delete process.env.AGENTLAND_SELLER_SECRET;
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.sum, 12);
    assert.equal(out.network, "blocked");
    assert.equal(out.host_file, "blocked");
    assert.equal(out.write_outside, "blocked");
    assert.equal(out.seller_env, "absent", "nothing of the seller's environment is inherited");
    assert.ok(!existsSync(outside));
    assert.equal(readFileSync(path.join(job.dir, "out/result.txt"), "utf8"), "12");
    assert.equal(collectOutputs(job.dir)[0].text, "12");

    // a runaway job is killed when its time is up
    writeFileSync(path.join(job.dir, "spin.py"), "while True: pass\n");
    const spin = await sandbox.exec({ jobDir: job.dir, argv: ["python", "spin.py"], timeoutMs: 2500 });
    assert.equal(spin.timedOut, true, "a killed job must count as a timeout, or the buyer pays for it");
    assert.ok(spin.seconds < 30);

    // a cancelled job stops at once, and takes its container with it
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 2000);
    const stopped = await sandbox.exec({ jobDir: job.dir, argv: ["python", "spin.py"], timeoutMs: 60_000, signal: abort.signal });
    assert.ok(stopped.code !== 0 && !stopped.timedOut && stopped.seconds < 20);

    // the job's own variables arrive, through a file rather than the command line
    const env = await sandbox.exec({ jobDir: job.dir, argv: ["sh", "-c", "echo $JOB_VALUE"], env: { JOB_VALUE: "a b=c" }, timeoutMs: 60_000 });
    assert.equal(env.stdout.trim(), "a b=c");

    // a job that fails on its own is still a job that ran, whatever exit code it picks
    const own = await sandbox.exec({ jobDir: job.dir, argv: ["sh", "-c", "echo 'docker: Cannot connect' >&2; exit 125"], timeoutMs: 60_000 });
    assert.equal(own.code, 125);
    if (rt.id === "docker") { // but no container at all is the node's failure: it throws, and the buyer is refunded
      const broken = createSandbox({ runtime: "docker", images: { python: "agentland/does-not-exist:never" } });
      await assert.rejects(broken.exec({ jobDir: job.dir, argv: ["python", "main.py"], timeoutMs: 60_000 }), /could not start a container/);
    }
    job.remove();
  });
}
if (!runtimes.length) test("no sandbox backend on this host", { skip: "needs Docker or macOS sandbox-exec" }, () => {});
