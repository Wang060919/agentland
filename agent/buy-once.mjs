// Buy one capability through the gateway as Dotti's Ed25519 session identity, then confirm it.
//   npm run local                              # terminal 1
//   node agent/buy-once.mjs wordlink-inference '{"prompt":"ubiquitous"}'   # terminal 2
// Reads local deployment info from exchange/deployments/local.json.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createHttpLedgerClient } from "../exchange/ledger/client.mjs";
import { accountFromKey, formatCnyUnits } from "../exchange/ledger/crypto.mjs";
import { AGENT_IDS, DEV_KEYS } from "../exchange/ledger/dev-keys.mjs";
import { REPO_DIR } from "../exchange/ledger/env.mjs";
import { ORDER_STATUS } from "../exchange/ledger/types.mjs";
import { payAndInvoke } from "../exchange/gateway/client.mjs";

const [listingId = "wordlink-inference", inputJson = '{"prompt":"ubiquitous"}', units = "1"] = process.argv.slice(2);
const local = JSON.parse(readFileSync(path.join(REPO_DIR, "exchange/deployments/local.json"), "utf8"));
const ledger = createHttpLedgerClient(local.gateway);
const account = accountFromKey(DEV_KEYS.operator);
const wallet = { ledger, account };

const out = await payAndInvoke({
  gatewayUrl: local.gateway,
  listingId,
  buyerAgentId: AGENT_IDS.buyer,
  input: JSON.parse(inputJson),
  units: Number(units),
  nonce: String(Date.now()),
  wallet,
});
console.log(JSON.stringify({ orderId: out.orderId?.toString(), price: out.quote?.amount, verified: out.verified, result: out.result, failed: out.failed, error: out.error }, null, 2));

if (out.verified) {
  await ledger.confirmDelivery(out.orderId, account);
  const order = await ledger.getOrder(out.orderId);
  const [total, today] = await ledger.remainingBudget(AGENT_IDS.buyer, account.address);
  console.log(`order #${out.orderId} → ${ORDER_STATUS[Number(order.status)]} · remaining budget ${formatCnyUnits(total)} (today ${formatCnyUnits(today)})`);
}
