// One agent service hosting several agents (AGENT_TENANTS=on), started alongside whatever else runs
// on this machine: its own in-process Alipay escrow ledger, its own ports, and its own state.
//
//   node stack/smoke/smoke-tenants.mjs            Ctrl+C stops it and removes its temporary state
//   node stack/smoke/smoke-tenants.mjs --check    starts it, checks the multi-agent routes, stops
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalLedger } from "../../exchange/ledger/client.mjs";
import { CNY_ASSET, accountFromKey, sha256Hex } from "../../exchange/ledger/crypto.mjs";
import { AGENT_IDS } from "../../exchange/ledger/dev-keys.mjs";
import { REPO_DIR, loadEnv } from "../../exchange/ledger/env.mjs";
import { attachPacks, startServices } from "../services.mjs";

const fileEnv = loadEnv();
const port = (name, fallback) => Number(fileEnv[name] || process.env[name] || fallback);
const ports = { gateway: port("TENANTS_GATEWAY_PORT", 8987), agent: port("TENANTS_AGENT_PORT", 8988), auditor: port("TENANTS_AUDITOR_PORT", 8989) };
const check = process.argv.includes("--check");
const keepDir = fileEnv.TENANTS_STATE_DIR || process.env.TENANTS_STATE_DIR || "";
const stateDir = keepDir ? path.resolve(REPO_DIR, keepDir) : mkdtempSync(path.join(os.tmpdir(), "agentland-tenants-"));
const env = { ...fileEnv, AGENT_TENANTS: "on", WORLD_LINK: "off", WORLD_URL: "", CLOUD_URL: "" };

const ALL_TYPES = 31;
const owners = ["a", "b"].map((name, i) => ({ id: 900001n + BigInt(i), name: name.toUpperCase(), key: sha256Hex(`agentland/tenants-demo/owner-${name}`) }))
  .map(o => ({ ...o, account: accountFromKey(o.key) }));

const seed = attachPacks(JSON.parse(readFileSync(path.join(REPO_DIR, "exchange/listings.seed.json"), "utf8")).listings);
const stack = createLocalLedger({ listings: seed });
const { accounts, client, engine, ledgerId } = stack;
const listings = seed.map(entry => stack.listings.find(l => l.id === entry.id) || entry);
let services = null;

async function stop(code = 0) {
  await services?.stop();
  await stack.stop();
  if (!keepDir) rmSync(stateDir, { recursive: true, force: true });
  process.exit(code);
}
process.on("SIGINT", () => void stop(0));

try {
  services = await startServices({
    env, ledger: client, ledgerEngine: engine, listings, accounts,
    signers: [accounts.provider, accounts.fakeProvider, accounts.buyerOwner], agentIds: AGENT_IDS,
    ports: { gateway: ports.gateway, agent: ports.agent, auditor: ports.auditor },
    allowPrivateEndpoints: true, stateDir, lifeTickMs: Number(env.LIFE_TICK_MS ?? 7000),
    connect: { network: "local", siteUrl: env.SITE_URL || "http://localhost:5180" },
  });
  const { tenants } = services;
  await tenants.ready();

  const now = BigInt(engine.nowSec());
  for (const o of owners) {
    o.operator = tenants.operatorFor(o.id);
    engine.setAgentOwner(accounts.platform.accountId, o.id, o.account.address);
    await client.demoCredit(o.account.address, 50_000_000n);
    await client.write(o.account, "setMandate", [o.id, o.operator, CNY_ASSET, 50_000_000n, 5_000_000n, 20_000_000n, now + 7n * 86_400n, ALL_TYPES]);
    await client.demoCredit(o.operator, 50_000_000n);
  }
  await tenants.sync();

  const base = services.agentUrl;
  if (check) {
    const listed = (await (await fetch(`${base}/agents`)).json()).agents;
    assert.deepEqual(listed.map(a => a.id), [String(AGENT_IDS.buyer), ...owners.map(o => String(o.id))]);
    for (const o of owners) {
      const op = await (await fetch(`${base}/agents/${o.id}/operator`)).json();
      assert.deepEqual(op, { agentId: String(o.id), operator: o.operator, enabled: true });
      assert.equal((await (await fetch(`${base}/agents/${o.id}/profile`)).json()).name, `Agent #${o.id}`);
    }
    assert.equal((await (await fetch(`${base}/profile`)).json()).name, "Dotti");
    assert.equal((await fetch(`${base}/agents/123456/profile`)).status, 404);
    console.log(`✓ /agents lists Dotti and ${owners.length} enabled agents; each answers under /agents/<id>; unprefixed routes are Dotti's`);
    await stop(0);
  }

  console.log(`
AgentLand multi-agent service is up (AGENT_TENANTS=on · Alipay Escrow Ledger)
  ledger    ${ledgerId} (in-process, CNY ¥)
  gateway   ${services.gatewayUrl}
  agent     ${base}   GET /agents · GET /agents/<id>/operator · /agents/<id>/… · chat ${services.brainCfg ? `on (model ${services.brainCfg.model})` : "off (no model key in .env)"}
  state     ${stateDir}${keepDir ? "" : "   (temporary: removed on Ctrl+C)"}
  Dotti     #${AGENT_IDS.buyer}   owner ${accounts.buyerOwner.address} (dev persona buyerOwner)
${owners.map(o => `  agent ${o.name}   #${o.id}   owner ${o.account.address}   session key ${o.operator}\n            owner's key ${o.key}   (demo only)`).join("\n")}
Try:
  curl -s ${base}/agents
  curl -s ${base}/agents/${owners[0].id}/operator
Ctrl+C to stop.`);
} catch (error) {
  console.error(error);
  await stop(1);
}
