// Put this machine on the market from the command line (the seller page does the same in the browser).
// Start the node first: it has to be connected and name your account as its owner.
//
//   npm run compute:node -- --owner al_YourAccountId  # on the machine; add --model-url / --model to sell its model
//   npm run compute:list                              # against the local stack (npm run local), as the demo "independent seller"
//   options:  --minute-price 0.10   --stake 10
//             --weights-file model.gguf  (or --weights-sha256 0x…) --call-price 0.05   also sell the node's own model
//
// The seller appoints the gateway's hosting executor for each listing (it signs Ed25519 receipts and delivers
// in the ledger for the node); revenue settles to the seller's CNY account. The node itself needs no public address.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHttpLedgerClient } from "../ledger/client.mjs";
import { CNY_ASSET, LEDGER_ID, ZERO_ACCOUNT, accountFromKey, isHexHash, isSecretKey, parseUnits, sha256Hex } from "../ledger/crypto.mjs";
import { AGENT_IDS, DEV_KEYS } from "../ledger/dev-keys.mjs";
import { REPO_DIR, loadEnv } from "../ledger/env.mjs";
import { ASSET_TYPES, PRICING_MODELS } from "../ledger/types.mjs";
import { nodeAuthMessage } from "../trust/receipt.mjs";
import { KEY_FILE, adoptLegacy, loadNodeIdentity } from "./identity.mjs";

const arg = (name, fallback = null) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const env = loadEnv();
const localFile = path.join(REPO_DIR, "exchange/deployments/local.json");
const d = existsSync(localFile) ? JSON.parse(readFileSync(localFile, "utf8")) : {};
const gatewayUrl = (arg("gateway") || env.GATEWAY_URL || d.gateway || "http://127.0.0.1:8787").replace(/\/$/, "");
const key = env.NODE_SELLER_KEY || DEV_KEYS.creator;
const agentId = BigInt(env.NODE_SELLER_AGENT_ID || d.agents?.creator || AGENT_IDS.creator);
if (!isSecretKey(key) || !agentId) { console.error("Set NODE_SELLER_KEY (Ed25519 0x... key) and NODE_SELLER_AGENT_ID."); process.exit(1); }
const seller = accountFromKey(key);

const { nodeId } = loadNodeIdentity(env.NODE_KEY_FILE || adoptLegacy(REPO_DIR, KEY_FILE));
const node = await (await fetch(`${gatewayUrl}/nodes/${nodeId}`)).json();
if (!node.online || node.owner !== seller.accountId) {
  console.error(`${node.online ? `This node works for ${node.owner}, not for the account that is listing it.` : "This node is not connected to the gateway."} Start it with:\n\n  npm run compute:node -- --owner ${seller.accountId}\n`);
  process.exit(1);
}
async function sha256File(file) { const h = createHash("sha256"); for await (const chunk of createReadStream(file)) h.update(chunk); return `0x${h.digest("hex")}`; }
const weights = arg("weights-file") ? await sha256File(arg("weights-file")) : arg("weights-sha256");
if (weights && !isHexHash(weights)) { console.error("--weights-sha256 must be 0x followed by 64 hex characters"); process.exit(1); }
if (weights && !node.info.sellerModel) { console.error("This node offers no model. Restart it with --model-url and --model."); process.exit(1); }

const health = await (await fetch(`${gatewayUrl}/health`)).json();
if (!health.hostingExecutor) { console.error("This gateway publishes no hosting executor; it cannot serve a node's listings."); process.exit(1); }
const ledgerId = health.ledgerId ?? health.exchange ?? LEDGER_ID;
const ledger = createHttpLedgerClient(gatewayUrl, { ledgerId });

const suffix = sha256Hex(`${nodeId}:${Date.now()}`).slice(2, 8);
const stake = parseUnits(arg("stake", "10"), 6);

async function list({ id, name, nameEn, description, descriptionEn, assetType, pricing, price, unit, fingerprint, defaultUnits }) {
  const metadataURI = `data:application/json,${encodeURIComponent(JSON.stringify({ name, nameEn, description, descriptionEn }))}`;
  const { result: listingId } = await ledger.write(seller, "publishHostedListing", [
    agentId, ASSET_TYPES.indexOf(assetType), PRICING_MODELS.indexOf(pricing), 1, fingerprint, CNY_ASSET, price, 0, ZERO_ACCOUNT, `custom://${id}`, metadataURI, health.hostingExecutor,
  ]);
  await ledger.write(seller, "depositStake", [listingId, stake]);
  const signature = await seller.signMessage({ message: nodeAuthMessage(ledgerId, id, nodeId) });
  const res = await fetch(`${gatewayUrl}/listings/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, name, nameEn, description, descriptionEn, unit, ledgerListingId: String(listingId), signature, custom: { kind: "node", nodeId, defaultUnits } }) });
  if (res.status !== 201) throw new Error(`the gateway refused ${id}: ${JSON.stringify(await res.json())}`);
  console.log(`✓ ${name}  ·  Listing #${listingId}  ·  ${id}`);
}
const { cpus, memoryMb, sellerModel } = node.info;
const size = `${cpus ?? os.cpus().length} 核 / ${Math.round((memoryMb ?? os.totalmem() / 1e6) / 1000)} GB`;
await list({ id: `compute-sandbox-${suffix}`, name: `沙箱算力（${size}）`, nameEn: `Sandbox compute (${size.replace("核", "cores")})`, description: "隔离沙箱里跑脚本或 Agent，按分钟计费；Agent 用的模型由买家自带密钥", descriptionEn: "Scripts or agents in an isolated sandbox, billed per minute; agents run on the buyer's own model key", assetType: "Compute", pricing: "PerMinute", price: parseUnits(arg("minute-price", "0.10"), 6), unit: "minute", fingerprint: sha256Hex(JSON.stringify({ node: nodeId, kind: "sandbox" })), defaultUnits: 2 });
if (weights) await list({ id: `model-local-${suffix}`, name: `本地模型 API（${sellerModel}）`, nameEn: `Local model API (${sellerModel})`, description: "卖家自己机器上跑的开源模型，按次调用", descriptionEn: "An open-weights model on the seller's own machine, per call", assetType: "Model", pricing: "PerCall", price: parseUnits(arg("call-price", "0.05"), 6), unit: "call", fingerprint: weights, defaultUnits: 1 });
