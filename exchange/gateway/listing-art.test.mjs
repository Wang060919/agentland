// Pictures for sellers' skills (listing-art.mjs), against a stand-in image model: no key, no network, no cost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { artPrompt, createListingArt, decodePng, encodePng, imageApiConfig } from "./listing-art.mjs";

/** A 1024×1024 transparent picture with a 200×100 drawing in it. */
function picture() {
  const width = 1024, height = 1024, data = Buffer.alloc(width * height * 4);
  for (let y = 400; y < 500; y++) for (let x = 300; x < 500; x++) { const o = (y * width + x) * 4; data[o] = 200; data[o + 1] = 80; data[o + 2] = 40; data[o + 3] = 255; }
  data[3] = 10; // the haze image models leave: cleared, not part of the drawing
  return encodePng({ width, height, data });
}
const api = { url: "http://image.test", key: "k", model: "m" };
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise(r => setTimeout(r, 10)); } };

test("a skill gets one picture, cut to its drawing and shrunk, and asking twice asks the model once", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "listing-art-"));
  try {
    const asked = [];
    const fetchImpl = async (url, init) => { asked.push(JSON.parse(init.body)); return new Response(JSON.stringify({ data: [{ b64_json: picture().toString("base64") }] }), { status: 200 }); };
    const art = createListingArt({ dir, api, maxSide: 100, fetchImpl });
    const listing = { id: "notes-to-todos-1a2b", name: "会议记录转待办清单", description: "把会议记录整理成待办" };
    assert.equal(art.pathFor(listing.id), null);
    assert.equal(art.ensure(listing), true);
    assert.equal(art.ensure(listing), false); // already on its way
    await until(() => art.pending() === 0);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].background, "transparent");
    assert.match(asked[0].prompt, /会议记录转待办清单/);
    const png = decodePng(art.read(listing.id));
    assert.deepEqual([png.width, png.height], [100, 50]);
    assert.match(art.pathFor(listing.id), /^\/listings\/notes-to-todos-1a2b\/art\?v=\d+$/);
    assert.equal(art.ensure(listing), false); // it has one
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a model that keeps failing is asked at most `attempts` times; odd ids and no key ask nothing", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "listing-art-"));
  try {
    let calls = 0;
    const art = createListingArt({ dir, api, attempts: 2, fetchImpl: async () => { calls++; return new Response("{}", { status: 524 }); } });
    art.ensure({ id: "x" }); await until(() => art.pending() === 0);
    art.ensure({ id: "x" }); await until(() => art.pending() === 0);
    assert.equal(art.ensure({ id: "x" }), false);
    assert.equal(calls, 2);
    assert.equal(art.ensure({ id: "../etc/passwd" }), false);
    assert.equal(createListingArt({ dir, api: null }).ensure({ id: "y" }), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("settings come from the environment, then .env.art; LISTING_ART=off turns it off", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "listing-art-"));
  try {
    assert.equal(imageApiConfig({}, dir), null);
    writeFileSync(path.join(dir, ".env.art"), "IMAGE_API_URL=https://img.example/\nIMAGE_API_KEY= # empty comment\n");
    assert.equal(imageApiConfig({}, dir), null);
    writeFileSync(path.join(dir, ".env.art"), "IMAGE_API_URL=https://img.example/\nIMAGE_API_KEY=secret # trailing note\n");
    assert.deepEqual(imageApiConfig({}, dir), { url: "https://img.example", key: "secret", model: "gpt-image-2.5" });
    assert.equal(imageApiConfig({ IMAGE_MODEL: "other" }, dir).model, "other");
    assert.equal(imageApiConfig({ LISTING_ART: "off" }, dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the prompt keeps the house style and asks for no words", () => {
  const p = artPrompt({ name: "A", description: "B".repeat(1000) });
  assert.ok(p.length < 1400);
  assert.match(p, /no text, no letters/);
});
