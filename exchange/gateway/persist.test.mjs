// Seller-registered listings (skill packs, data, a seller's own server) must still be in the catalog after a restart.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createGateway, loadCustomListings, saveCustomListings, startServer } from "./gateway.mjs";

const seed = () => [{ id: "seed", name: "Seed", nameEn: "Seed", description: "", descriptionEn: "", unit: "call", provider: "echo" }];

test("a registered data pack comes back, and its content stays off the public catalog", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gw-"));
  const stateFile = path.join(dir, "gateway-listings.json");
  const serverRef = { current: null };
  try {
    saveCustomListings([
      ...seed(),
      { id: "data-notes", name: "笔记", nameEn: "Notes", description: "d", descriptionEn: "d", unit: "call", provider: "custom", access: "hosted", ledgerListingId: "3", custom: { kind: "text", content: "secret linking words" } },
    ], new Set(["seed"]), stateFile);
    const chain = { ledgerId: "agentland-alipay-test-1", exchangeAddress: "agentland-alipay-test-1", getListing: async () => { throw new Error("offline"); } };
    serverRef.current = await startServer(createGateway({ listings: seed(), chain, providers: {}, signers: {}, stateFile }), 0);
    const body = await (await fetch(`http://127.0.0.1:${serverRef.current.address().port}/listings`)).json();
    const restored = body.listings.find(l => l.id === "data-notes");
    assert.ok(restored, "the registered listing is back in the catalog");
    assert.equal(restored.custom.kind, "text");
    assert.equal(restored.custom.content, undefined, "content is delivered only after payment");
    assert.equal(body.listings.filter(l => l.id === "seed").length, 1);
  } finally {
    serverRef.current?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a seed id on disk does not replace the catalog copy", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gw-"));
  try {
    const stateFile = path.join(dir, "gateway-listings.json");
    const listings = seed();
    writeFileSync(stateFile, `${JSON.stringify({ schema: "agentland-gateway-listings/v1", listings: [{ id: "seed", name: "replaced" }, { id: "extra", name: "Extra", nameEn: "Extra" }] })}\n`);
    const { byId, seedIds } = loadCustomListings(listings, stateFile);
    assert.equal(byId.get("seed").name, "Seed");
    assert.equal(byId.get("extra").name, "Extra");
    assert.equal(seedIds.has("extra"), false);
    assert.equal(listings.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved listing is never served against somebody else's listing on another chain", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gw-"));
  const stateFile = path.join(dir, "gateway-listings.json");
  let server = null;
  try {
    const saved = (id, ledgerListingId) => ({ id, name: id, nameEn: id, description: "", descriptionEn: "", unit: "license", provider: "custom", access: "hosted", ledgerListingId, custom: { kind: "text", content: "old content" } });
    saveCustomListings([saved("data-old-aaaaaa", "12"), saved("data-here-cccccc", "13"), saved("data-unknown-dddddd", "99")], new Set(), stateFile);
    assert.equal(statSync(stateFile).mode & 0o077, 0, "it may hold a seller's server token: owner-only");
    const ledgerListing = callbackURI => ({ provider: `al_${"33".repeat(20)}`, providerAgentId: 80n, assetType: 2, pricingModel: 2, price: 10000n, stake: 1n, settleAsset: "CNY", fingerprint: `0x${"55".repeat(32)}`, active: true, callbackURI });
    const chain = {
      ledgerId: "agentland-alipay-test-2", exchangeAddress: "agentland-alipay-test-2",
      getListing: async id => {
        if (id === 12n) return ledgerListing("custom://compute-sandbox-bbbbbb"); // in this ledger #12 is another seller's
        if (id === 13n) return ledgerListing("custom://data-here-cccccc");
        throw new Error("fetch failed"); // the ledger could not be reached: say nothing about the listing
      },
    };
    server = await startServer(createGateway({ listings: [], chain, providers: {}, signers: {}, stateFile }), 0);
    const base = `http://127.0.0.1:${server.address().port}`;
    const ask = id => fetch(`${base}/invoke/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyerAgentId: "1", input: {} }) });
    assert.deepEqual((await (await fetch(`${base}/listings`)).json()).listings.map(l => l.id), ["data-here-cccccc", "data-unknown-dddddd"], "an unreachable chain hides nothing");
    const res = await ask("data-old-aaaaaa");
    assert.equal(res.status, 410, "nobody is quoted a price for another seller's listing");
    assert.equal((await res.json()).error, "listing_not_on_this_ledger");
    assert.equal((await ask("data-unknown-dddddd")).status, 500, "and quotes nothing it cannot check");
    assert.equal((await ask("data-here-cccccc")).status, 402);
  } finally {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
