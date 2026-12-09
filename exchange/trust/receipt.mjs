// L2 · Provider-signed Ed25519 + SHA-256 delivery receipts.
// Every capability call returns a receipt signed by the seller (or their appointed hosting executor).
// The receipt binds: which listing / fingerprint served which request, what it output, and how many
// units were metered. The ledger verifies the Ed25519 signature on delivery and records the SHA-256 digest.
import {
  LEDGER_ID,
  ZERO_ACCOUNT,
  canonicalJson,
  hashPayload,
  isHexHash,
  receiptDigest,
  recoverReceiptSigner,
  signReceiptRaw,
} from "../ledger/crypto.mjs";

export { canonicalJson, hashPayload, receiptDigest };

export function receiptDomain({ ledgerId = LEDGER_ID, exchange, verifyingContract } = {}) {
  const id = String(ledgerId ?? exchange ?? verifyingContract ?? LEDGER_ID).toLowerCase();
  return { name: "AgentLand Exchange", version: "1", ledgerId: id };
}

/** What an order's requestHash commits to. The gateway charges for it; a node can check it itself. */
export function requestHashFor(listingId, buyerAgentId, input, nonce = null) {
  return hashPayload({ listingId: String(listingId), buyerAgentId: String(buyerAgentId), input: input ?? null, nonce: nonce ?? null });
}

export function buildReceipt({ orderId, listingId, providerAgentId, fingerprint, request, output, unitsUsed = 1, issuedAt }) {
  return {
    orderId: BigInt(orderId),
    listingId: BigInt(listingId),
    providerAgentId: BigInt(providerAgentId),
    fingerprint: String(fingerprint).toLowerCase(),
    requestHash: typeof request === "string" && isHexHash(request) ? request.toLowerCase() : hashPayload(request),
    outputHash: typeof output === "string" && isHexHash(output) ? output.toLowerCase() : hashPayload(output),
    unitsUsed: Number(unitsUsed),
    issuedAt: BigInt(issuedAt ?? Math.floor(Date.now() / 1000)),
  };
}

export async function signReceipt(account, domain, receipt) {
  const { digest, signature } = await signReceiptRaw(account, domain, receipt);
  return { receipt, signature, digest };
}

/** @returns {Promise<{ok: boolean, signer: string|null, reason?: string}>} */
export async function verifyReceipt(domain, receipt, signature, expectedSigner, expected = {}) {
  const signer = recoverReceiptSigner(domain, receipt, signature);
  if (!signer) return { ok: false, signer: null, reason: "invalid Ed25519 receipt signature" };
  // `expectedSigner` is the seller, or [seller, the hosting executor the seller appointed].
  const allowed = (Array.isArray(expectedSigner) ? expectedSigner : [expectedSigner])
    .filter(a => a && String(a).toLowerCase() !== ZERO_ACCOUNT)
    .map(a => String(a).toLowerCase());
  if (!allowed.includes(signer.toLowerCase())) {
    return { ok: false, signer, reason: "signer is neither the seller nor the executor it appointed" };
  }
  for (const field of ["orderId", "listingId", "fingerprint", "requestHash", "outputHash"]) {
    if (expected[field] !== undefined && String(expected[field]).toLowerCase() !== String(receipt[field]).toLowerCase()) {
      return { ok: false, signer, reason: `${field} mismatch` };
    }
  }
  return { ok: true, signer };
}

/** JSON-safe form for HTTP responses. */
export function serializeReceipt(signed) {
  return JSON.parse(JSON.stringify(signed, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

export function deserializeReceipt(receipt) {
  return {
    ...receipt,
    orderId: BigInt(receipt.orderId),
    listingId: BigInt(receipt.listingId),
    providerAgentId: BigInt(receipt.providerAgentId),
    unitsUsed: Number(receipt.unitsUsed),
    issuedAt: BigInt(receipt.issuedAt),
  };
}

/** What the buyer signs to collect (or cancel) a hosted-agent task — binds ledger and order. */
export const taskAuthMessage = (ledgerId, orderId) =>
  `agentland-task:${String(ledgerId).toLowerCase()}:${orderId}`;

/** What a seller signs to put their own server behind a listing — binds ledger, catalog id and endpoint. */
export const endpointAuthMessage = (ledgerId, catalogId, url) =>
  `agentland-endpoint:${String(ledgerId).toLowerCase()}:${catalogId}:${url}`;

/** What a compute node signs with its own Ed25519 key when connecting: it holds that key and works for `owner`. */
export const nodeHelloMessage = (ledgerId, nodeId, owner, nonce) =>
  `agentland-node-hello:${String(ledgerId).toLowerCase()}:${String(nodeId).toLowerCase()}:${String(owner).toLowerCase()}:${nonce}`;

/** What a seller signs to attach one of their own compute nodes behind a listing. */
export const nodeAuthMessage = (ledgerId, catalogId, nodeId) =>
  `agentland-node:${String(ledgerId).toLowerCase()}:${catalogId}:${String(nodeId).toLowerCase()}`;

/** What a seller signs to trigger an Alipay payout for a confirmed ledger Withdrawal tx. */
export const payoutAuthMessage = (ledgerId, txHash, payeeAccount) =>
  `agentland-payout:${String(ledgerId).toLowerCase()}:${String(txHash).toLowerCase()}:${String(payeeAccount).trim()}`;

/** What a seller signs to bind their Alipay payout/royalty account when registering a listing. */
export const alipayAccountAuthMessage = (ledgerId, catalogId, alipayAccount) =>
  `agentland-alipay-account:${String(ledgerId).toLowerCase()}:${String(catalogId)}:${String(alipayAccount).trim()}`;

/** What an agent owner signs to credit paid Alipay budget top-up funds to the agent's session account. */
export const budgetCreditAuthMessage = (ledgerId, outTradeNo, operator) =>
  `agentland-budget-credit:${String(ledgerId).toLowerCase()}:${String(outTradeNo).trim()}:${String(operator).toLowerCase()}`;
