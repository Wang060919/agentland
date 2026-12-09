// A restart must keep the probes that were already committed. Rebuilding them would change the
// Merkle root and make a later reveal fail in the ledger.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { AGENT_IDS, createLocalLedger } from "../ledger/client.mjs";
import { sha256Hex } from "../ledger/crypto.mjs";
import { createLedgerAdapter } from "../gateway/ledger-adapter.mjs";
import { createGateway, startServer } from "../gateway/gateway.mjs";
import { createProviders } from "../providers/index.mjs";
import { createAuditor } from "./auditor.mjs";
import { wordlinkProbes } from "./auditor-service.mjs";

const FP = "wordlink-1.5b-weights-v1";
const CATALOG = [
  { id: "wordlink-inference", name: "WordLink", nameEn: "WordLink", assetType: "Model", pricingModel: "PerCall", provider: "wordlink", local: { priceUnits: 2000, fingerprintLabel: FP } },
];
const dir = mkdtempSync(path.join(tmpdir(), "canary-"));
const stateFile = path.join(dir, "canary.json");
let stack, server;

after(async () => { server?.close(); await stack?.stop(); rmSync(dir, { recursive: true, force: true }); });

test("restart reuses the committed probes, including which ones were already asked", async () => {
  stack = createLocalLedger({ listings: CATALOG });
  const chain = createLedgerAdapter(stack.client);
  const signers = { [stack.accounts.provider.accountId]: stack.accounts.provider };
  const providers = createProviders({});
  server = await startServer(createGateway({ listings: stack.listings, chain, providers, signers }), 0);
  const gatewayUrl = `http://127.0.0.1:${server.address().port}`;
  const readRoot = () => stack.client.read("canaryRoot", [BigInt(stack.listings[0].ledgerListingId)]);
  const make = () => createAuditor({
    wallet: { ledger: stack.client, account: stack.accounts.platform },
    gatewayUrl, auditorAgentId: AGENT_IDS.auditor, stateFile,
    references: { [sha256Hex(FP).toLowerCase()]: { name: "参考", nameEn: "reference", run: providers.wordlink, probes: () => wordlinkProbes(3) } },
  });

  const first = make();
  const committed = await first.init();
  const root = await readRoot();
  assert.equal(root.toLowerCase(), committed[0].root.toLowerCase());
  const audit = await first.auditOnce("wordlink-inference");
  assert.equal(audit.audit.status, "passed", JSON.stringify(audit));

  const second = make();
  const again = await second.init();
  assert.equal((await readRoot()).toLowerCase(), root.toLowerCase(), "restart must not replace the committed root");
  assert.equal(again[0].root.toLowerCase(), root.toLowerCase());
  assert.equal(second.status()[0].used, 1);
  const next = await second.auditOnce("wordlink-inference");
  assert.equal(next.audit.status, "passed", JSON.stringify(next));
  assert.notEqual(next.audit.probe, audit.audit.probe, "a used probe is not asked again");
});
