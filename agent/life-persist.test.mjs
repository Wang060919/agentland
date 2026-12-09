// Diary, shops Dotti has met, and suggestions the owner already answered must survive a process restart.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createLife } from "./life.mjs";

const agent = {
  publicClient: {}, exchange: "0x", account: { address: "0xabc" },
  buyerAgentId: 77n, gatewayUrl: "http://127.0.0.1:9", name: "Dotti",
};

test("diary and shops Dotti has met are still there after a restart", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "life-"));
  const stateFile = path.join(dir, "life.json");
  try {
    const life = createLife({ agent, auditorUrl: null, stateFile, now: () => 1000 });
    life.note("discover", "发现「甲」", "Found A", { listingId: "shop-a" });
    life.discovered.set("shop-a", { at: 1000, price: 2000n, stake: 10n, sold: 0, lost: 0, canary: true });
    life.ordered.add("shop-a");
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(saved.schema, "agentland-life/v1");
    assert.equal(saved.discovered["shop-a"].price, "2000");

    const again = createLife({ agent, auditorUrl: null, stateFile, now: () => 2000 });
    const snap = again.snapshot();
    assert.equal(snap.diary.at(-1).en, "Found A");
    assert.equal(snap.discovered["shop-a"].price, "2000");
    assert.equal(snap.discovered["shop-a"].stake, "10");
    assert.equal(snap.discovered["shop-a"].canary, true);
    assert.equal(snap.stats.visits, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a suggestion the owner already dismissed stays dismissed", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "life-"));
  const stateFile = path.join(dir, "life.json");
  try {
    writeFileSync(stateFile, `${JSON.stringify({
      schema: "agentland-life/v1",
      ticks: 4,
      stats: { visits: 3, accepted: 0, dismissed: 1 },
      activity: { type: "resting", at: "home", since: 1, line: { zh: "在家待命", en: "Waiting at home" } },
      diary: [{ at: 1, kind: "dismiss", zh: "你没采纳", en: "You passed" }],
      closed: ["try:shop"],
      ordered: [],
      discovered: {},
      suggestions: [{ id: "try:shop", status: "dismissed", createdAt: 1, title: { zh: "试一次", en: "Try once" } }],
    })}\n`);
    const life = createLife({ agent, auditorUrl: null, stateFile, now: () => 3000 });
    const snap = life.snapshot();
    assert.equal(snap.history.length, 1);
    assert.equal(snap.history[0].id, "try:shop");
    assert.equal(snap.suggestions.length, 0);
    assert.equal(snap.stats.dismissed, 1);
    assert.equal(life.dismiss("try:shop").ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
