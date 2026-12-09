// L3 · Canary spot checks with SHA-256 commit–reveal Merkle proofs.
// The platform prepares a hidden set of probe inputs with known reference outputs
// (temperature 0, deterministic). It commits a SHA-256 Merkle root in the ledger BEFORE probing,
// mixes probes into normal traffic, and — if a provider's answer deviates — reveals just that one
// leaf + proof as challenge evidence. Providers cannot see which requests are probes, and
// the platform cannot invent a probe after the fact.
import { randomBytes } from "node:crypto";
import { canaryLeafHash, merklePairHash, sha256Hex, verifyMerkleProof } from "../ledger/crypto.mjs";

export function normalizeOutput(text) {
  return String(text ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

export function leafOf({ salt, input, expected }) {
  return canaryLeafHash(salt, sha256Hex(JSON.stringify(input)), sha256Hex(normalizeOutput(expected)));
}

function buildLevels(leaves) {
  const levels = [leaves];
  while (levels.at(-1).length > 1) {
    const prev = levels.at(-1);
    const next = [];
    for (let i = 0; i < prev.length; i += 2) {
      next.push(i + 1 < prev.length ? merklePairHash(prev[i], prev[i + 1]) : prev[i]);
    }
    levels.push(next);
  }
  return levels;
}

/**
 * @param {{id: string, input: any, expected: string}[]} items
 * @returns {{root: string, items: Array, levels: Array}} items carry their secret salt — keep private.
 */
export function buildCanarySet(items) {
  if (!items.length) throw new Error("canary set is empty");
  const withSalt = items.map(item => ({ ...item, salt: item.salt || `0x${randomBytes(32).toString("hex")}` }));
  const leaves = withSalt.map(leafOf);
  const levels = buildLevels(leaves);
  return { root: levels.at(-1)[0], items: withSalt.map((item, index) => ({ ...item, leaf: leaves[index] })), levels };
}

export function proofFor(set, id) {
  let index = set.items.findIndex(item => item.id === id);
  if (index < 0) throw new Error(`unknown canary ${id}`);
  const proof = [];
  for (const level of set.levels.slice(0, -1)) {
    const sibling = index ^ 1;
    if (sibling < level.length) proof.push(level[sibling]);
    index = Math.floor(index / 2);
  }
  return proof;
}

export function verifyProof(root, leaf, proof) {
  return verifyMerkleProof(root, leaf, proof);
}

/** Build the structured reveal submitted to ledger.resolveChallenge(). */
export function buildCanaryReveal(set, id) {
  const item = set.items.find(entry => entry.id === id);
  if (!item) throw new Error(`unknown canary ${id}`);
  return {
    salt: item.salt,
    inputHash: sha256Hex(JSON.stringify(item.input)),
    expectedHash: sha256Hex(normalizeOutput(item.expected)),
    proof: proofFor(set, id),
  };
}

/**
 * Judges a provider's answer to a canary probe.
 * mode "exact": normalized string equality (deterministic models at temperature 0)
 * mode "overlap": token-overlap >= threshold (for providers with harmless formatting drift)
 */
export function judge(output, expected, { mode = "exact", threshold = 0.8 } = {}) {
  const a = normalizeOutput(output);
  const b = normalizeOutput(expected);
  if (mode === "exact") return { pass: a === b, score: a === b ? 1 : 0 };
  const ta = new Set(a.split(" "));
  const tb = new Set(b.split(" "));
  const common = [...tb].filter(token => ta.has(token)).length;
  const score = tb.size ? common / tb.size : 0;
  return { pass: score >= threshold, score };
}

/** Builds the evidence a challenger submits: the revealed leaf, its proof and the provider's signed receipt. */
export function buildEvidence(set, id, providerOutput, signedReceipt) {
  const item = set.items.find(entry => entry.id === id);
  return {
    canaryRoot: set.root,
    reveal: { id: item.id, salt: item.salt, input: item.input, expected: item.expected },
    leaf: item.leaf,
    proof: proofFor(set, id),
    providerOutput,
    verdict: judge(providerOutput, item.expected),
    receipt: signedReceipt,
  };
}
