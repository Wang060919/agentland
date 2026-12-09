// The pixel office's service: accounts, linked accounts, presence, and office plot registry.
// `npm run local` starts it alongside Gateway, Agent, Auditor, and Cloud; standalone:
//
//   npm run world                          # connects to Gateway's /ledger/* (default http://127.0.0.1:8787)
//
//   WORLD_PORT        default 8791
//   WORLD_HOST        default 127.0.0.1
//   WORLD_STATE_DIR   default world/.state/<network>   accounts and sessions; never committed
//   GATEWAY_URL       gateway base URL, default http://127.0.0.1:8787
//   WORLD_WEB_ORIGINS / WORLD_HOSTS   see service.mjs
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHttpLedgerClient } from "../exchange/ledger/client.mjs";
import { CNY_ASSET, LAND_ID, LEDGER_ID } from "../exchange/ledger/crypto.mjs";
import { REPO_DIR, loadEnv } from "../exchange/ledger/env.mjs";
import { createAccounts } from "./accounts.mjs";
import { demoCreditTopUp, landAt, operatorReader } from "./ledger.mjs";
import { createPresence, createWorkBoard } from "./presence.mjs";
import { createWorldService, listen } from "./service.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Start the pixel office world service.
 * @param {object} p
 * @param {string} [p.network]           "local" | "alipay"
 * @param {string} [p.ledgerId]          Escrow ledger identifier
 * @param {string|null} [p.land]         Office plot registry identifier (null disables plots)
 * @param {object|null} [p.ledger]       In-process or HTTP ledger client
 * @param {string|null} [p.gatewayUrl]   Gateway URL to reach `/ledger/*` over HTTP if `ledger` is omitted
 * @param {boolean} [p.allowDemoCredit]  Enable demo CNY credit top-up (defaults to true in local mode when ledger is connected)
 * @param {number} p.port                0 = any free port
 */
export async function startWorld({
  network = "local",
  ledgerId = LEDGER_ID,
  land = null,
  ledger = null,
  gatewayUrl = null,
  allowDemoCredit = network === "local",
  port,
  host,
  env = {},
  stateDir = path.join(HERE, ".state", network),
  log = console.warn,
}) {
  const client = ledger ?? (gatewayUrl ? createHttpLedgerClient(gatewayUrl, { ledgerId, landId: land || LAND_ID }) : null);
  const resolvedLedgerId = client?.ledgerId ?? ledgerId;
  const resolvedLandId = land ?? (network === "local" && client ? LAND_ID : null);
  const rules = client && resolvedLandId ? await landAt(client, resolvedLandId) : null;
  const demoCredit = allowDemoCredit && client ? demoCreditTopUp(client) : null;

  const accounts = createAccounts({ stateDir });
  const presence = createPresence();
  const world = {
    network,
    ledgerId: resolvedLedgerId,
    settleAsset: CNY_ASSET,
    land: rules ? {
      id: resolvedLandId,
      rules: {
        centerRadius: rules.centerRadius,
        maxRadius: rules.maxRadius,
        basePrice: rules.basePrice,
        floorPrice: rules.floorPrice,
        decayBps: rules.decayBps,
      },
    } : null,
  };
  const work = createWorkBoard();
  const service = createWorldService({
    accounts,
    presence,
    world,
    demoCredit,
    work,
    speaksFor: client ? operatorReader(client) : null,
    env,
    log,
  });
  const server = await listen(service.handler, port, host);
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    land: world.land?.id ?? null,
    accounts,
    presence,
    world,
    work,
    stop: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = loadEnv();
  const port = Number(env.WORLD_PORT || 8791);
  const gateway = (env.GATEWAY_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
  const info = await fetch(`${gateway}/connect`, { signal: AbortSignal.timeout(8000) }).then(r => (r.ok ? r.json() : null)).catch(() => null);
  if (!info?.ledgerId && !info?.exchange) {
    console.error(`No AgentLand gateway answers at ${gateway}. Start it first (npm run local), or set GATEWAY_URL.`);
    process.exit(1);
  }
  const network = info.network || "local";
  const ledgerId = info.ledgerId || info.exchange || LEDGER_ID;
  const world = await startWorld({
    network,
    ledgerId,
    land: LAND_ID,
    gatewayUrl: gateway,
    allowDemoCredit: network === "local" || info.alipay?.mode === "mock",
    port,
    host: env.WORLD_HOST || undefined,
    env,
    ...(env.WORLD_STATE_DIR && { stateDir: path.resolve(REPO_DIR, env.WORLD_STATE_DIR) }),
  });
  console.log(`AgentLand world service on ${world.url}  (${network})
  accounts  ${world.accounts.size} · POST /register /login · GET /me
  land      ${world.land ?? "disabled"}
  ledger    ${ledgerId}
Ctrl+C to stop.`);
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => { await world.stop(); process.exit(0); });
}
