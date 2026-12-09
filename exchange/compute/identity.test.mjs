// A machine that pulls the module layout keeps its node identity and saved options (exchange/compute/identity.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONFIG_FILE, KEY_FILE, adoptLegacy, loadNodeIdentity } from "./identity.mjs";

test("the identity and config left in compute/ move to exchange/compute/ once, and the node id stays the same", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "al-legacy-"));
  try {
    const before = loadNodeIdentity(path.join(repo, "compute/node.key.json"));
    mkdirSync(path.join(repo, "compute"), { recursive: true });
    writeFileSync(path.join(repo, "compute/node.config.json"), JSON.stringify({ owner: "al_0000000000000000000000000000000000000001" }));
    const keyFile = adoptLegacy(repo, KEY_FILE), configFile = adoptLegacy(repo, CONFIG_FILE);
    assert.equal(keyFile, path.join(repo, "exchange/compute/node.key.json"));
    assert.equal(existsSync(path.join(repo, "compute/node.key.json")), false);
    assert.equal(loadNodeIdentity(keyFile).nodeId, before.nodeId);
    assert.equal(JSON.parse(readFileSync(configFile, "utf8")).owner, "al_0000000000000000000000000000000000000001");
    // already moved: nothing happens; a stray old copy is left alone rather than overwriting the new one
    writeFileSync(path.join(repo, "compute/node.key.json"), "{}");
    assert.equal(adoptLegacy(repo, KEY_FILE), keyFile);
    assert.equal(loadNodeIdentity(keyFile).nodeId, before.nodeId);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("with nothing to move, the node gets the new path and creates its identity there", () => {
  const repo = mkdtempSync(path.join(os.tmpdir(), "al-legacy-"));
  try {
    const file = adoptLegacy(repo, KEY_FILE);
    assert.equal(existsSync(file), false);
    assert.equal(loadNodeIdentity(file).created, true);
    assert.equal(existsSync(path.join(repo, "exchange/compute/node.key.json")), true);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
