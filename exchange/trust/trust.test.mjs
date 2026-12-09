import assert from "node:assert/strict";
import test from "node:test";
import { accountFromKey, sha256Hex } from "../ledger/crypto.mjs";
import { DEV_KEYS } from "../ledger/dev-keys.mjs";
import { buildReceipt, receiptDomain, signReceipt, verifyReceipt } from "./receipt.mjs";
import { buildCanarySet, buildEvidence, judge, leafOf, proofFor, verifyProof } from "./canary.mjs";

const provider = accountFromKey(DEV_KEYS.provider);
const stranger = accountFromKey(DEV_KEYS.fakeProvider);
const domain = receiptDomain({ ledgerId: "agentland-alipay-test" });
const FINGERPRINT = sha256Hex("wordlink-1.5b-weights-v1");

test("provider-signed receipt verifies and binds request, output and fingerprint", async () => {
  const receipt = buildReceipt({ orderId: 7, listingId: 3, providerAgentId: 1, fingerprint: FINGERPRINT, request: { word: "serendipity" }, output: { definition: "a happy accident" } });
  const signed = await signReceipt(provider, domain, receipt);
  assert.match(signed.digest, /^0x[0-9a-f]{64}$/);
  const ok = await verifyReceipt(domain, receipt, signed.signature, provider.accountId, { orderId: 7n, fingerprint: FINGERPRINT });
  assert.equal(ok.ok, true);
});

test("receipt fails when signed by someone else or when the output is swapped", async () => {
  const receipt = buildReceipt({ orderId: 1, listingId: 1, providerAgentId: 1, fingerprint: FINGERPRINT, request: "q", output: "a" });
  const forged = await signReceipt(stranger, domain, receipt);
  assert.equal((await verifyReceipt(domain, receipt, forged.signature, provider.accountId)).ok, false);

  const genuine = await signReceipt(provider, domain, receipt);
  const swapped = { ...receipt, outputHash: sha256Hex("different output") };
  assert.equal((await verifyReceipt(domain, swapped, genuine.signature, provider.accountId)).ok, false);
});

test("canary commit–reveal: any single probe can be revealed with a Merkle proof", () => {
  const set = buildCanarySet([
    { id: "c1", input: { word: "ephemeral" }, expected: "lasting a very short time" },
    { id: "c2", input: { word: "ubiquitous" }, expected: "present everywhere" },
    { id: "c3", input: { word: "candid" }, expected: "truthful and straightforward" },
  ]);
  for (const item of set.items) {
    assert.equal(leafOf(item), item.leaf);
    assert.equal(verifyProof(set.root, item.leaf, proofFor(set, item.id)), true);
  }
  assert.equal(verifyProof(set.root, sha256Hex("invented later"), proofFor(set, "c1")), false);
});

test("judge catches a substituted model and builds challenge evidence", async () => {
  assert.equal(judge("  Present   EVERYWHERE ", "present everywhere").pass, true);
  assert.equal(judge("something that is common", "present everywhere").pass, false);
  assert.equal(judge("it is present nearly everywhere", "present everywhere", { mode: "overlap" }).pass, true);

  const set = buildCanarySet([{ id: "c2", input: { word: "ubiquitous" }, expected: "present everywhere" }, { id: "c9", input: { word: "x" }, expected: "y" }]);
  const receipt = buildReceipt({ orderId: 2, listingId: 3, providerAgentId: 1, fingerprint: FINGERPRINT, request: { word: "ubiquitous" }, output: "very big" });
  const signed = await signReceipt(provider, domain, receipt);
  const evidence = buildEvidence(set, "c2", "very big", signed);
  assert.equal(evidence.verdict.pass, false);
  assert.equal(verifyProof(evidence.canaryRoot, evidence.leaf, evidence.proof), true);
});
