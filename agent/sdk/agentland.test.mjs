// The zero-dependency client an external agent installs (agent/sdk/agentland.mjs), against a real local
// Alipay escrow ledger and gateway: what the gateway serves, the CLI from init to confirmed purchase,
// a tampered delivery that gets challenged, the MCP server over stdio, standalone zero-npm execution,
// and Alipay HTTP 402 Payment-Needed validation.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { AGENT_IDS, createLocalLedger } from "../../exchange/ledger/client.mjs";
import { CNY_ASSET } from "../../exchange/ledger/crypto.mjs";
import { ORDER_STATUS } from "../../exchange/ledger/types.mjs";
import { createLedgerAdapter } from "../../exchange/gateway/ledger-adapter.mjs";
import { createGateway, startServer } from "../../exchange/gateway/gateway.mjs";
import { open, quote } from "./agentland.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, "agentland.mjs");
const CATALOG = [
  { id: "wordlink-inference", name: "WordLink 推理", nameEn: "WordLink Inference", assetType: "Model", pricingModel: "PerCall", provider: "echo", alipay: { priceFen: 10, stakeFen: 1000 } },
  // ¥3.00: over the ¥1.00 per-order cap the owner sets below
  { id: "big-poster", name: "大海报", nameEn: "Big poster", assetType: "Skill", pricingModel: "PerCall", provider: "echo", alipay: { priceFen: 300, stakeFen: 1000 } },
];

let stack, server, base, proxy, proxyBase, home, account;
const order = id => stack.client.read("getOrder", [BigInt(id)]);
const balanceOf = who => stack.client.balanceOf(who);
const env = extra => ({ ...process.env, AGENTLAND_HOME: home, AGENTLAND_LANG: "en", AGENTLAND_GATEWAY: "", AGENTLAND_AGENT_ID: "", ...extra });

function cli(args, extra = {}, file = CLI) {
  return new Promise(resolve => {
    execFile(process.execPath, [file, ...args], { env: env(extra), timeout: 120_000 }, (error, stdout, stderr) => {
      let out = null;
      try { out = JSON.parse(stdout); } catch { /* help text */ }
      resolve({ code: error ? error.code : 0, out, stdout, stderr });
    });
  });
}

before(async () => {
  stack = createLocalLedger({ listings: CATALOG });
  const chain = createLedgerAdapter(stack.client);
  const listings = CATALOG.map(entry => stack.listings.find(l => l.id === entry.id) || entry);
  const providers = { echo: async input => ({ result: { echo: input }, unitsUsed: 1 }) };
  const signers = { [stack.accounts.provider.address.toLowerCase()]: stack.accounts.provider };
  const connect = { sdkDir: here, network: "local", siteUrl: "http://localhost:5180" };
  server = await startServer(createGateway({ listings, chain, ledgerEngine: stack.engine, allowDemoCredit: true, providers, signers, connect }), 0, "127.0.0.1");
  base = `http://127.0.0.1:${server.address().port}`;
  // Tampering proxy: alters the paid result after the seller signed the receipt
  proxy = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const paid = req.headers["x-payment-order"];
    const r = await fetch(`${base}${req.url}`, { method: req.method, headers: { "content-type": "application/json", ...(paid && { "x-payment-order": paid }) }, body: req.method === "POST" ? raw : undefined });
    let text = await r.text();
    if (paid && r.status === 200) text = JSON.stringify({ ...JSON.parse(text), result: { echo: "not what was signed" } });
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
    res.end(text);
  });
  await new Promise(resolve => proxy.listen(0, "127.0.0.1", resolve));
  proxyBase = `http://127.0.0.1:${proxy.address().port}`;
  home = mkdtempSync(path.join(os.tmpdir(), "agentland-sdk-"));
});
after(async () => {
  proxy?.close();
  server?.close();
  await stack?.stop();
  if (home) rmSync(home, { recursive: true, force: true });
});

test("the gateway serves the connection details, the skill and the zero-dependency client", async () => {
  const info = await (await fetch(`${base}/connect`)).json();
  assert.equal(info.rail, "alipay");
  assert.equal(info.currency, "CNY");
  assert.equal(info.ledgerId, stack.ledgerId);
  assert.equal(info.gateway, base);
  assert.equal(info.siteUrl, "http://localhost:5180");
  assert.equal(info.sdk.dependencies, 0);

  const en = await fetch(`${base}/skill.md`);
  assert.match(en.headers.get("content-type"), /text\/markdown/);
  const skill = await en.text();
  assert.match(skill, /^---\nname: agentland\n/);
  assert.ok(skill.includes(`curl -fsSO ${base}/sdk/agentland.mjs`));
  assert.ok(skill.includes(`node agentland.mjs init --gateway ${base}`));
  assert.ok(skill.includes(stack.ledgerId));
  const zh = await (await fetch(`${base}/skill.md?lang=zh`)).text();
  assert.match(zh, /接入你的 Agent/);

  const pkg = JSON.parse(await (await fetch(`${base}/sdk/package.json`)).text());
  assert.deepEqual(pkg.dependencies, {});
  for (const bad of ["/sdk/agentland.test.mjs", "/sdk/..%2Fpackage.json", "/sdk/agent-key.json", "/sdk/"]) {
    assert.equal((await fetch(`${base}${bad}`)).status, 404, bad);
  }
});

test("command line: set up, get authorized, quote, refuse, buy and confirm", async () => {
  const set = await cli(["init", "--gateway", base]);
  assert.equal(set.code, 0, set.stdout);
  account = set.out.account;
  assert.match(account, /^al_[0-9a-f]{40}$/);
  assert.equal(set.out.created, true);
  assert.equal(set.out.ready, false);
  assert.equal(set.out.authorized, false);
  assert.equal(set.out.authorizeLink, `http://localhost:5180/#/dev/authorize/${account.toLowerCase()}`);
  assert.equal(statSync(path.join(home, "agent-key.json")).mode & 0o777, 0o600);
  assert.ok(!set.stdout.includes(JSON.parse(readFileSync(path.join(home, "agent-key.json"), "utf8")).secretKey.slice(2)), "the secret key is never printed");
  assert.equal((await cli(["init"])).out.created, false, "a second init keeps the identity");

  const early = await cli(["quote", "wordlink-inference", "--input", "hi"]);
  assert.equal(early.code, 0, early.stdout);
  assert.equal(early.out.amount, "¥0.10");
  assert.equal(early.out.canBuy, false);
  assert.equal((await cli(["buy", "wordlink-inference", "--input", "hi"])).out.error, "not_authorized");

  // Owner issues a pre-auth budget card (¥20 total, ¥1 per order, ¥10 daily) and tops up ¥10 RMB balance
  const { buyerOwner } = stack.accounts;
  const now = BigInt(Math.floor(Date.now() / 1000));
  await stack.client.write(buyerOwner, "setMandate", [AGENT_IDS.buyer, account, CNY_ASSET, 20_000_000n, 1_000_000n, 10_000_000n, now + 7n * 86400n, 31]);
  await stack.client.transfer(buyerOwner, account, 10_000_000n);

  const ready = await cli(["status"]);
  assert.equal(ready.out.ready, true, ready.stdout);
  assert.equal(ready.out.agentId, String(AGENT_IDS.buyer));
  assert.equal(ready.out.budget.left, "¥20.00");
  assert.equal(ready.out.budget.perOrder, "¥1.00");
  assert.equal(ready.out.balances.CNY, "¥10.00");

  const found = await cli(["search", "wordlink"]);
  assert.equal(found.out.found, 1);
  assert.equal(found.out.listings[0].id, "wordlink-inference");
  assert.equal(found.out.listings[0].price, "¥0.10 / call");
  assert.deepEqual(found.out.listings[0].inputExample, { prompt: "…" });

  // Refused before anything is paid: over per-order cap, and over --max-price
  const start = await balanceOf(account);
  const capped = await cli(["buy", "big-poster", "--input", "{}"]);
  assert.equal(capped.code, 1);
  assert.equal(capped.out.error, "cannot_pay");
  assert.match(capped.out.message, /per-order cap/);
  const dear = await cli(["buy", "wordlink-inference", "--input", "hi", "--max-price", "0.05"]);
  assert.equal(dear.out.error, "over_max_price");
  assert.equal(await balanceOf(account), start, "nothing was paid");

  const bought = await cli(["buy", "wordlink-inference", "--input", "hi", "--max-price", "0.50"]);
  assert.equal(bought.code, 0, bought.stdout + bought.stderr);
  assert.equal(bought.out.verified, true);
  assert.deepEqual(bought.out.checks, { signer: true, fingerprint: true, requestHash: true, outputHash: true });
  assert.equal(bought.out.review, "confirmed");
  assert.equal(bought.out.status, "Settled");
  assert.deepEqual(bought.out.result, { echo: { prompt: "hi" } }, "plain words become the prompt");
  assert.deepEqual(bought.out.txs.map(t => t.call), ["createOrder", "confirmDelivery"]);
  const o = await order(bought.out.orderId);
  assert.equal(ORDER_STATUS[Number(o.status)], "Settled");
  assert.equal(o.operator.toLowerCase(), account.toLowerCase());
  assert.equal(o.buyerAgentId, AGENT_IDS.buyer);
  assert.equal(start - (await balanceOf(account)), 100_000n);
  assert.match(bought.stderr, /Paying ¥0\.10 into Alipay escrow/);

  const one = await cli(["status", bought.out.orderId]);
  assert.equal(one.out.status, "Settled");
  assert.equal(one.out.mine, true);
});

test("a delivery that does not match its Ed25519 receipt is challenged", async () => {
  const r = await cli(["buy", "wordlink-inference", "--input", "again", "--max-price", "0.50"], { AGENTLAND_GATEWAY: proxyBase });
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.out.verified, false);
  assert.equal(r.out.checks.outputHash, false);
  assert.equal(r.out.checks.signer, true);
  assert.equal(r.out.review, "challenged");
  assert.equal(ORDER_STATUS[Number((await order(r.out.orderId)).status)], "Challenged");
  const s = await cli(["status"]);
  assert.deepEqual(s.out.recentOrders.map(x => x.status), ["Challenged", "Settled"]);
});

test("MCP over stdio: handshake, the five tools, errors", async () => {
  const child = spawn(process.execPath, [CLI, "mcp"], { env: env(), stdio: ["pipe", "pipe", "pipe"] });
  const replies = new Map();
  let buffer = "";
  child.stdout.on("data", chunk => {
    buffer += chunk;
    let i;
    while ((i = buffer.indexOf("\n")) >= 0) {
      const msg = JSON.parse(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      if (msg.id !== undefined) replies.get(msg.id)?.(msg);
    }
  });
  let next = 0;
  const ask = (method, params) => new Promise(resolve => { const id = ++next; replies.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); });
  try {
    const hello = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(hello.result.protocolVersion, "2025-06-18");
    assert.equal(hello.result.serverInfo.name, "agentland");
    assert.ok(hello.result.capabilities.tools);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    assert.equal((await ask("initialize", { protocolVersion: "1999-01-01" })).result.protocolVersion, "2025-06-18", "an unknown version gets one we speak");

    const { tools } = (await ask("tools/list", {})).result;
    assert.deepEqual(tools.map(t => t.name), ["status", "search", "ask", "quote", "buy"]);
    for (const tool of tools) assert.equal(tool.inputSchema.type, "object");

    const st = await ask("tools/call", { name: "status", arguments: {} });
    assert.equal(st.result.isError, false);
    assert.equal(JSON.parse(st.result.content[0].text).ready, true);
    const q = JSON.parse((await ask("tools/call", { name: "quote", arguments: { listing: "wordlink-inference", input: { prompt: "x" } } })).result.content[0].text);
    assert.equal(q.canBuy, true);
    const missing = await ask("tools/call", { name: "quote", arguments: { listing: "nothing-like-this" } });
    assert.equal(missing.result.isError, true);
    assert.equal(JSON.parse(missing.result.content[0].text).error, "listing_not_found");

    assert.equal((await ask("tools/call", { name: "transfer_everything", arguments: {} })).error.code, -32602);
    assert.equal((await ask("resources/list", {})).error.code, -32601);
    assert.deepEqual((await ask("ping")).result, {});
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test("the downloaded client runs completely standalone with ZERO node_modules", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agentland-install-"));
  try {
    for (const name of ["agentland.mjs", "package.json"]) {
      writeFileSync(path.join(dir, name), Buffer.from(await (await fetch(`${base}/sdk/${name}`)).arrayBuffer()));
    }
    const r = await cli(["status"], {}, path.join(dir, "agentland.mjs"));
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.out.ready, true);
    assert.equal(r.out.account, account);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SDK askPrice validates Payment-Needed header consistency and blocks q.alipay amount overrides", async () => {
  const b64u = obj => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
  let mode = "valid";
  const stub = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, rail: "alipay", currency: "CNY" }));
      return;
    }
    if (req.method === "GET" && req.url === "/connect") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    if (req.method === "GET" && req.url === "/listings") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        listings: [{ id: "wordlink-inference", name: "WordLink", assetType: "Model", pricingModel: "PerCall", price: "100000", currency: "CNY" }],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/invoke/wordlink-inference") {
      const pnValid = b64u({ protocol: { out_trade_no: "OTN_SDK_1", amount: "0.10", currency: "CNY" }, method: { service_id: "api_mock_service_id" } });
      if (mode === "override_alipay_obj") {
        res.writeHead(402, { "content-type": "application/json", "Payment-Needed": pnValid });
        res.end(JSON.stringify({
          rail: "alipay",
          quote: {
            rail: "alipay",
            currency: "CNY",
            units: 1,
            amount: "100000",
            amountFen: 10,
            amountYuan: "0.10",
            alipay: { outTradeNo: "OTN_SDK_1", amountFen: 99999, amountYuan: "999.99", currency: "USD" },
          },
        }));
        return;
      }
      if (mode === "bad_payment_needed_amt") {
        const pnBad = b64u({ protocol: { out_trade_no: "OTN_SDK_1", amount: "8.88", currency: "CNY" } });
        res.writeHead(402, { "content-type": "application/json", "Payment-Needed": pnBad });
        res.end(JSON.stringify({
          rail: "alipay",
          quote: { rail: "alipay", currency: "CNY", units: 1, amount: "100000", amountFen: 10, amountYuan: "0.10", alipay: { outTradeNo: "OTN_SDK_1" } },
        }));
        return;
      }
      if (mode === "malformed_pn") {
        res.writeHead(402, { "content-type": "application/json", "Payment-Needed": "not-json-header" });
        res.end(JSON.stringify({
          rail: "alipay",
          quote: { rail: "alipay", currency: "CNY", units: 1, amount: "100000", amountFen: 10, amountYuan: "0.10", alipay: { outTradeNo: "OTN_SDK_1" } },
        }));
        return;
      }
      res.writeHead(402, { "content-type": "application/json", "Payment-Needed": pnValid });
      res.end(JSON.stringify({
        rail: "alipay",
        quote: { rail: "alipay", currency: "CNY", units: 1, amount: "100000", amountFen: 10, amountYuan: "0.10", alipay: { outTradeNo: "OTN_SDK_1", paymentNeeded: pnValid } },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => stub.listen(0, "127.0.0.1", r));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  try {
    const ctx = await open({ gateway: stubUrl, wallet: false });

    mode = "override_alipay_obj";
    await assert.rejects(() => quote(ctx, { listing: "wordlink-inference", input: { prompt: "x" }, nonce: "sdk1" }), /quote_mismatch|金额|币种|does not match|not CNY/);

    mode = "bad_payment_needed_amt";
    await assert.rejects(() => quote(ctx, { listing: "wordlink-inference", input: { prompt: "x" }, nonce: "sdk2" }), /Payment-Needed/);

    mode = "malformed_pn";
    await assert.rejects(() => quote(ctx, { listing: "wordlink-inference", input: { prompt: "x" }, nonce: "sdk3" }), /Payment-Needed/);

    mode = "valid";
    const okQ = await quote(ctx, { listing: "wordlink-inference", input: { prompt: "x" }, nonce: "sdk4" });
    assert.equal(okQ.currency, "CNY");
    assert.equal(okQ.amountYuan, "0.10");
    assert.equal(okQ.alipay.paymentNeededDecoded.protocol.out_trade_no, "OTN_SDK_1");
  } finally {
    stub.close();
  }
});
