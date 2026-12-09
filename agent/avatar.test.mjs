import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAvatarStudio } from "./avatar.mjs";

const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const dir = () => mkdtempSync(path.join(os.tmpdir(), "avatar-"));

test("profile defaults to Dotti, saves a name and a PNG look, and resets", () => {
  const s = createAvatarStudio({ stateDir: dir() });
  assert.equal(s.profile().name, "Dotti");
  assert.equal(s.profile().avatar, false);
  const p = s.save({ name: "  仙仙  ", avatar: PNG });
  assert.equal(p.name, "仙仙");
  assert.equal(p.avatar, true);
  assert.ok(s.avatarPng().length > 0);
  assert.equal(s.save({ avatar: null }).avatar, false);
  assert.equal(s.profile().name, "仙仙", "resetting the look keeps the name");
  assert.throws(() => s.save({ name: "   " }), /empty/);
  assert.throws(() => s.save({ avatar: "data:image/jpeg;base64,AAAA" }), /PNG/);
  assert.throws(() => s.save({ avatar: "https://example.com/x.png" }), /data URL/);
});

test("stylize sends the photo with the style prompt and returns the model's image", async () => {
  let sent;
  const fetchImpl = async (url, init) => {
    sent = { url, headers: init.headers, body: JSON.parse(init.body) };
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: "here" }, { inlineData: { mimeType: "image/png", data: "QUJD" } }] } }] }) };
  };
  const s = createAvatarStudio({ stateDir: dir(), env: { GEMINI_API_KEY: "test-key" }, fetchImpl });
  const r = await s.stylize(PNG);
  assert.equal(r.image, "data:image/png;base64,QUJD");
  assert.match(sent.url, /gemini-2\.5-flash-image:generateContent$/);
  assert.equal(sent.headers["x-goog-api-key"], "test-key");
  const parts = sent.body.contents[0].parts;
  assert.match(parts[0].text, /#00FF00/);
  assert.equal(parts[1].inline_data.mime_type, "image/png");
  await assert.rejects(s.stylize("not an image"), /data URL/);
});
