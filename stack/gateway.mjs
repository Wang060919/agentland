// Standalone Alipay-native AgentLand gateway with persistent Ed25519 + SHA-256 escrow ledger.
//   npm run gateway            (PORT=8787 by default)
import { readFileSync } from "node:fs";
import path from "node:path";
import { loadAlipayConfig } from "../exchange/alipay/config.mjs";
import { createAlipayRail } from "../exchange/alipay/index.mjs";
import { AGENT_IDS, createLocalLedger } from "../exchange/ledger/client.mjs";
import { CNY_ASSET, LEDGER_ID } from "../exchange/ledger/crypto.mjs";
import { REPO_DIR, loadEnv } from "../exchange/ledger/env.mjs";
import { createProviders } from "../exchange/providers/index.mjs";
import { createLedgerAdapter } from "../exchange/gateway/ledger-adapter.mjs";
import { createGateway, startServer } from "../exchange/gateway/gateway.mjs";
import { attachPacks, createInternalBuyer } from "./services.mjs";

const env = loadEnv();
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
const alipayMode = loadAlipayConfig(env).mode;
const nonMock = alipayMode !== "mock";
const stateFile = path.join(REPO_DIR, "agent/.state/ledgers", LEDGER_ID, `gateway-ledger-${alipayMode}.json`);
const ledgerStack = createLocalLedger({ listings: seed, land: true, stateFile, env, nonMock });
const chain = createLedgerAdapter(ledgerStack.client);
const listings = seed.map(entry => ledgerStack.listings.find(l => l.id === entry.id) || entry);

const alipay = createAlipayRail({
  env,
  stateFile: path.join(REPO_DIR, "agent/.state/ledgers", ledgerStack.ledgerId, `alipay-payments-${alipayMode}.json`),
  log: text => console.warn(`[alipay] ${text}`),
});

const knownActors = new Map([
  [AGENT_IDS.buyer.toString(), { account: ledgerStack.accounts.buyerOwner, agentId: AGENT_IDS.buyer }],
  [AGENT_IDS.auditor.toString(), { account: ledgerStack.accounts.platform, agentId: AGENT_IDS.auditor }],
  [AGENT_IDS.provider.toString(), { account: ledgerStack.accounts.provider, agentId: AGENT_IDS.provider }],
  [AGENT_IDS.creator.toString(), { account: ledgerStack.accounts.creator, agentId: AGENT_IDS.creator }],
]);
const internalBuyer = createInternalBuyer({
  ledger: chain,
  engine: ledgerStack.engine,
  account: ledgerStack.accounts.buyerOwner,
  buyerAgentId: AGENT_IDS.buyer,
  fallbackAccount: ledgerStack.accounts.platform,
  fallbackAgentId: AGENT_IDS.auditor,
  knownActors,
});

if (alipay.mode !== "mock" && !env.SITE_URL) {
  console.warn("[gateway] SITE_URL is empty: Alipay OAuth callbacks will return JSON instead of redirecting back to the web app.");
}

const signers = Object.fromEntries(
  [ledgerStack.accounts.provider, ledgerStack.accounts.fakeProvider, ledgerStack.accounts.buyerOwner]
    .map(a => [a.address.toLowerCase(), a]),
);
const port = Number(env.PORT || 8787);
await startServer(
  createGateway({
    listings,
    chain,
    ledgerEngine: ledgerStack.engine,
    allowDemoCredit: alipay.mode === "mock",
    providers: createProviders(env),
    signers,
    hosting: ledgerStack.accounts.hosting,
    alipay,
    internalBuyer,
    connect: {
      sdkDir: path.join(REPO_DIR, "agent/sdk"),
      rail: "alipay",
      network: "alipay",
      alipayMode: alipay.mode,
      platformAddress: ledgerStack.accounts.platform.address,
      siteUrl: env.SITE_URL || "",
      publicUrl: env.GATEWAY_PUBLIC_URL || null,
    },
    log: console.warn,
  }),
  port,
);
console.log(`AgentLand Alipay-native gateway on http://localhost:${port}  ·  rail alipay (${alipay.mode})  ·  ledger ${ledgerStack.ledgerId}`);
