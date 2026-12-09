// Pure-JS standards cryptography (RFC 8032 Ed25519 + SHA-256) shared identically across Node and browser.
// Pure JavaScript dependencies only; works over plain HTTP as well as HTTPS (no crypto.subtle dependency).
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils";

export const ZERO_ACCOUNT = "al_0000000000000000000000000000000000000000";
export const ZERO_HASH = `0x${"0".repeat(64)}`;
export const CNY_ASSET = "CNY";
export const LEDGER_ID = "agentland-alipay-v1";
export const LAND_ID = "agentland-office-v1";

const ACCOUNT_RE = /^al_[0-9a-f]{40}$/i;
const HEX_HASH_RE = /^0x[0-9a-f]{64}$/i;
const SIG_RE = /^ed25519:([0-9a-f]{64}):([0-9a-f]{128})$/i;

export function isAccountId(value) {
  return ACCOUNT_RE.test(String(value ?? "").trim());
}

export function normalizeAccountId(value) {
  const s = String(value ?? "").trim().toLowerCase();
  if (!ACCOUNT_RE.test(s)) throw new Error(`Invalid accountId: ${String(value)}`);
  return s;
}

export function sameAccount(a, b) {
  return isAccountId(a) && isAccountId(b) && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

export function isHexHash(value) {
  return HEX_HASH_RE.test(String(value ?? "").trim());
}

export function isSecretKey(value) {
  return HEX_HASH_RE.test(String(value ?? "").trim());
}

export function isSignature(value) {
  return SIG_RE.test(String(value ?? "").trim());
}

export function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (typeof input === "string") return utf8ToBytes(input);
  return utf8ToBytes(String(input ?? ""));
}

export function sha256Bytes(input) {
  return sha256(toBytes(input));
}

export function sha256Hex(input) {
  return `0x${bytesToHex(sha256Bytes(input))}`;
}

export function canonicalValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = canonicalValue(value[key]);
    }
    return out;
  }
  return String(value);
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

export function hashPayload(value) {
  return sha256Hex(canonicalJson(value));
}

export function generateSecretKey() {
  return `0x${bytesToHex(ed25519.utils.randomPrivateKey())}`;
}

export function deriveDevKey(label) {
  return sha256Hex(`agentland:alipay:dev-key:v1:${String(label)}`);
}

export function publicKeyFromSecret(secretKeyHex) {
  const clean = String(secretKeyHex ?? "").trim();
  if (!isSecretKey(clean)) throw new Error("Invalid Ed25519 secret key (expected 0x + 64 hex chars)");
  return bytesToHex(ed25519.getPublicKey(hexToBytes(clean.slice(2))));
}

export function accountIdFromPublicKey(publicKey) {
  const pubBytes = publicKey instanceof Uint8Array ? publicKey : hexToBytes(String(publicKey).replace(/^0x/i, ""));
  if (pubBytes.length !== 32) throw new Error("Invalid Ed25519 public key length");
  return `al_${bytesToHex(sha256(pubBytes)).slice(0, 40)}`;
}

export function signMessage(secretKeyHex, message) {
  const clean = String(secretKeyHex ?? "").trim();
  if (!isSecretKey(clean)) throw new Error("Invalid Ed25519 secret key");
  const privBytes = hexToBytes(clean.slice(2));
  const pubBytes = ed25519.getPublicKey(privBytes);
  const sigBytes = ed25519.sign(toBytes(message), privBytes);
  return `ed25519:${bytesToHex(pubBytes)}:${bytesToHex(sigBytes)}`;
}

export function recoverSigner(message, signature) {
  const match = SIG_RE.exec(String(signature ?? "").trim());
  if (!match) return null;
  try {
    const pubBytes = hexToBytes(match[1].toLowerCase());
    const sigBytes = hexToBytes(match[2].toLowerCase());
    if (!ed25519.verify(sigBytes, toBytes(message), pubBytes)) return null;
    return accountIdFromPublicKey(pubBytes);
  } catch {
    return null;
  }
}

export function verifyMessage({ accountId, address, message, signature }) {
  const target = accountId ?? address;
  if (!isAccountId(target)) return false;
  const recovered = recoverSigner(message, signature);
  return recovered !== null && recovered === String(target).trim().toLowerCase();
}

export function accountFromKey(secretKeyHex) {
  const secretKey = String(secretKeyHex ?? "").trim().toLowerCase();
  const publicKey = publicKeyFromSecret(secretKey);
  const accountId = accountIdFromPublicKey(publicKey);
  return {
    accountId,
    address: accountId,
    publicKey,
    secretKey,
    async signMessage(input) {
      const msg = typeof input === "string" ? input : input?.message;
      return signMessage(secretKey, String(msg ?? ""));
    },
  };
}

// ── Delivery Receipts (SHA-256 canonical digest + Ed25519) ───────────────────────────────────

export function normalizeReceipt(receipt) {
  return {
    orderId: BigInt(receipt.orderId).toString(),
    listingId: BigInt(receipt.listingId).toString(),
    providerAgentId: BigInt(receipt.providerAgentId).toString(),
    fingerprint: String(receipt.fingerprint).toLowerCase(),
    requestHash: String(receipt.requestHash).toLowerCase(),
    outputHash: String(receipt.outputHash).toLowerCase(),
    unitsUsed: Number(receipt.unitsUsed),
    issuedAt: BigInt(receipt.issuedAt).toString(),
  };
}

export function receiptMessage(domain, receipt) {
  const ledgerId = String(domain?.ledgerId ?? domain?.exchange ?? domain?.verifyingContract ?? LEDGER_ID).toLowerCase();
  const normalized = normalizeReceipt(receipt);
  return `AgentLand-Receipt-v1\n${canonicalJson({ ledgerId, ...normalized })}`;
}

export function receiptDigest(domain, receipt) {
  return sha256Hex(receiptMessage(domain, receipt));
}

export async function signReceiptRaw(signer, domain, receipt) {
  const msg = receiptMessage(domain, receipt);
  const signature = await signer.signMessage({ message: msg });
  return { digest: sha256Hex(msg), signature };
}

export function recoverReceiptSigner(domain, receipt, signature) {
  return recoverSigner(receiptMessage(domain, receipt), signature);
}

// ── Canary SHA-256 Sorted-Pair Merkle Tree ───────────────────────────────────────────────────

function concatBytes(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function canaryLeafHash(salt, inputHash, expectedHash) {
  for (const [name, h] of [["salt", salt], ["inputHash", inputHash], ["expectedHash", expectedHash]]) {
    if (!isHexHash(h)) throw new Error(`Invalid ${name} hash`);
  }
  const buf = concatBytes([
    hexToBytes(String(salt).slice(2)),
    hexToBytes(String(inputHash).slice(2)),
    hexToBytes(String(expectedHash).slice(2)),
  ]);
  return `0x${bytesToHex(sha256(buf))}`;
}

export function merklePairHash(a, b) {
  const ah = String(a).toLowerCase();
  const bh = String(b).toLowerCase();
  const [first, second] = ah <= bh ? [ah, bh] : [bh, ah];
  const buf = concatBytes([hexToBytes(first.slice(2)), hexToBytes(second.slice(2))]);
  return `0x${bytesToHex(sha256(buf))}`;
}

export function verifyMerkleProof(root, leaf, proof) {
  if (!isHexHash(root) || !isHexHash(leaf) || !Array.isArray(proof)) return false;
  let computed = String(leaf).toLowerCase();
  for (const sibling of proof) {
    if (!isHexHash(sibling)) return false;
    computed = merklePairHash(computed, sibling);
  }
  return computed === String(root).toLowerCase();
}

// ── Signed Ledger Transaction Envelope ───────────────────────────────────────────────────────

export function txMessage({ ledgerId = LEDGER_ID, scope = "exchange", fn, args = [], nonce }) {
  return `AgentLand-Ledger-Tx-v1\n${canonicalJson({ ledgerId: String(ledgerId).toLowerCase(), scope, fn, args, nonce: String(nonce) })}`;
}

// ── CNY / 6-Decimal Micro-Yuan Helpers ───────────────────────────────────────────────────────

export function formatUnits(value, decimals = 6) {
  const n = BigInt(value ?? 0);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

export function parseUnits(value, decimals = 6) {
  const text = String(value ?? "0").trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) throw new Error(`Invalid decimal amount: ${text}`);
  const neg = text.startsWith("-");
  const [whole, frac = ""] = (neg ? text.slice(1) : text).split(".");
  if (frac.length > decimals) throw new Error(`Too many decimal places (max ${decimals}): ${text}`);
  const scaled = BigInt(whole) * (10n ** BigInt(decimals)) + BigInt(frac.padEnd(decimals, "0") || "0");
  return neg ? -scaled : scaled;
}

export function unitsToFen(units) {
  const n = BigInt(units ?? 0);
  if (n <= 0n) return 0;
  return Number((n + 9_999n) / 10_000n);
}

export function fenToUnits(fen) {
  return BigInt(fen) * 10_000n;
}

export function formatCnyUnits(units) {
  const n = BigInt(units ?? 0);
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const fen = abs / 10_000n;
  if (abs % 10_000n === 0n) {
    return `${neg ? "-" : ""}¥${fen / 100n}.${String(fen % 100n).padStart(2, "0")}`;
  }
  const scaled = (Number(abs) / 1_000_000).toFixed(4).replace(/(?:\.(\d{2}))0+$/, ".$1").replace(/0+$/, "");
  return `${neg ? "-" : ""}¥${scaled}`;
}
