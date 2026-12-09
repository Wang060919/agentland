import assert from "node:assert/strict";
import { test } from "node:test";
import { sha256Hex } from "../ledger/crypto.mjs";
import { ASSET_TYPES, PRICING_MODELS } from "../ledger/types.mjs";
import { OFFERS, findOffer, listingJobs, nodeJobsFor, offersFor, parseWeightsLicense, weightsLicense } from "./offers.mjs";

test("the categories are exactly the ledger's asset types, and every billing option exists in the ledger", () => {
  assert.deepEqual([...new Set(OFFERS.map(o => o.asset))].sort(), [...ASSET_TYPES].sort());
  for (const a of ASSET_TYPES) assert.ok(offersFor(a).length > 0, `${a} can be sold`);
  for (const o of OFFERS) {
    assert.ok(o.billing.length > 0);
    for (const b of o.billing) assert.ok(PRICING_MODELS.includes(b.pricing), `${o.id}: ${b.pricing}`);
  }
  assert.equal(new Set(OFFERS.map(o => o.id)).size, OFFERS.length);
  assert.ok(offersFor("Model").every(o => o.weights), "every way of selling a model commits its weights hash");
});

test("only sensible combinations match", () => {
  const ok = q => findOffer(q)?.offer.id ?? null;
  assert.equal(ok({ asset: "Compute", pricing: "PerMinute", kind: "node" }), "compute-node");
  assert.equal(ok({ asset: "Physical", pricing: "PerCall", kind: "endpoint", protocol: "json", unit: "verified-rep" }), "physical-device");
  assert.equal(ok({ asset: "Data", pricing: "License", kind: "text" }), "data-pack");
  assert.equal(ok({ asset: "Data", pricing: "PerCall", kind: "endpoint", protocol: "json" }), "data-api");
  // the mistakes the old form allowed
  assert.equal(ok({ asset: "Compute", pricing: "PerCall", kind: "endpoint", protocol: "json", unit: "verified-rep" }), null, "compute is not billed by verified actions");
  assert.equal(ok({ asset: "Data", pricing: "PerCall", kind: "text" }), null, "a fixed pack is not sold per query");
  assert.equal(ok({ asset: "Model", pricing: "License", kind: "text" }), null, "weights go through a weights licence");
  assert.equal(ok({ asset: "Physical", pricing: "PerMinute", kind: "node" }), null);
  assert.equal(ok({ asset: "Skill", pricing: "PerCall", kind: "text" }), null);
  assert.equal(findOffer({ asset: "Compute", pricing: "PerCall", kind: "endpoint", protocol: "json" }).billing.unit, "call", "a missing unit is filled in");
  assert.deepEqual([nodeJobsFor("Model"), nodeJobsFor("Compute"), nodeJobsFor("Data")], [["chat"], ["run", "agent"], []]);
  // a computer is sold as a bare environment (your code) or with coding agents in it (your task)
  assert.equal(ok({ asset: "Compute", pricing: "PerMinute", kind: "node", env: "bare" }), "compute-bare");
  assert.equal(ok({ asset: "Compute", pricing: "PerMinute", kind: "node", env: "agent" }), "compute-node");
  assert.deepEqual([nodeJobsFor("Compute", "bare"), listingJobs({ offer: "compute-bare" }, "Compute"), listingJobs({ offer: "compute-node" }, "Compute"), listingJobs({ custom: { kind: "node" } }, "Compute")], [["run"], ["run"], ["run", "agent"], ["run", "agent"]]);
  // a model the platform hosts: per call, or per verified action the model counts
  assert.equal(ok({ asset: "Model", pricing: "PerCall", kind: "cloud" }), "model-cloud");
  assert.equal(findOffer({ asset: "Model", pricing: "PerCall", kind: "cloud", unit: "verified-rep" }).billing.unit, "verified-rep");
  assert.equal(ok({ asset: "Model", pricing: "PerMinute", kind: "cloud" }), null);
});

test("a weights licence is one exact text; anything else is refused", () => {
  const sha256 = sha256Hex("weights");
  const text = weightsLicense({ download: " https://example.com/w.safetensors ", sha256: sha256.toUpperCase().replace("0X", "0x"), terms: "non-commercial" });
  assert.deepEqual(parseWeightsLicense(text), { download: "https://example.com/w.safetensors", sha256, terms: "non-commercial" });
  assert.equal(text, weightsLicense({ download: "https://example.com/w.safetensors", sha256, terms: "non-commercial" }));
  for (const bad of ["not json", "{}", weightsLicense({ download: "ftp://x/y", sha256 }), weightsLicense({ download: "javascript:alert(1)", sha256 }), weightsLicense({ download: "https://x.y/z", sha256: "0x12" })]) assert.equal(parseWeightsLicense(bad), null);
});
