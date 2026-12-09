// Several conversations, like any chat app: each with its own messages, files and workspace, listed newest first
// under a title, renamed and deleted. What was attached is still there after a restart; pictures reach a model that
// can see them directly, and any other model through look_at_image. A conversation left alone gives its model
// process up and picks up again where it was.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseAttachments } from "./attachments.mjs";
import { createBrain } from "./brain.mjs";
import { createVision } from "./vision.mjs";
import { createWorkspaces } from "./workspace.mjs";

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a9b50000000049454e44ae426082", "hex");
const b64 = s => Buffer.from(s).toString("base64");

/** Stands in for the Agent SDK: reads its messages like the real one and answers each with a finished turn. */
function fakeSdk() {
  const queries = [];
  const runQuery = ({ prompt, options }) => {
    const q = { options, got: [], closed: false };
    queries.push(q);
    const it = (async function* () {
      await new Promise(r => setTimeout(r, 20));
      for await (const m of prompt) {
        if (q.closed) return;
        q.got.push(m.message.content);
        yield { type: "result", subtype: "success", duration_ms: 1 };
      }
    })();
    return Object.assign(it, { close: () => { q.closed = true; }, interrupt: async () => {} });
  };
  return { queries, runQuery };
}
const DEEPSEEK = { authToken: "t", baseUrl: "https://api.deepseek.com/anthropic", model: "deepseek-flash" };
const stub = extra => createBrain({ agent: { buyerAgentId: 77n, gatewayUrl: "http://127.0.0.1:9", account: { address: "0x1" }, name: "Dotti" }, auditorUrl: "http://127.0.0.1:9", config: DEEPSEEK, ...extra });
const until = async (what, ms = 3000) => { for (const end = Date.now() + ms; Date.now() < end;) { if (what()) return true; await new Promise(r => setTimeout(r, 10)); } return false; };
const turnEnds = (brain, id) => { const ends = []; brain.subscribe(id, 0, e => { if (e.type === "turn_end") ends.push(e); }); return ends; };

test("each conversation has its own messages; the list is newest first, titled from the first words; rename; delete with its files", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "convo-"));
  try {
    const workspaces = createWorkspaces({ root: path.join(dir, "workspaces"), runtime: "off" });
    const { queries, runQuery } = fakeSdk();
    const brain = stub({ stateDir: dir, runQuery, workspaces });
    const a = brain.create().id, b = brain.create().id;
    assert.notEqual(a, b);
    const endsA = turnEnds(brain, a);
    brain.send(a, "帮我分析这份销售数据，按地区汇总一下", { files: parseAttachments([{ path: "sales.csv", text: "region,amount\nEast,120\n" }]) });
    assert.ok(await until(() => endsA.length === 1));
    brain.send(b, "hello");
    assert.ok(await until(() => queries.length === 2 && queries[1].got.length === 1));
    assert.match(queries[0].got[0], /^帮我分析这份销售数据.*\n\n\[Attached: sales\.csv \(text, 23 B\)\]$/s);
    assert.deepEqual(queries[1].got, ["hello"], "the other conversation got only its own message");

    assert.deepEqual(brain.conversations().map(c => [c.id, c.title]), [[b, "hello"], [a, "帮我分析这份销售数据，按地区汇总一下"]]);
    assert.equal(brain.rename(a, "  销售\n分析 ").title, "销售 分析");
    assert.equal(brain.conversations().find(c => c.id === a).title, "销售 分析");
    assert.equal(workspaces.read(a, "uploads/sales.csv").toString(), "region,amount\nEast,120\n");

    assert.equal(brain.remove(a).ok, true);
    assert.deepEqual(brain.conversations().map(c => c.id), [b]);
    assert.deepEqual(workspaces.list(a), [], "its files went with it");
    assert.equal(existsSync(path.join(dir, "chat", `${a}.json`)), false);
    assert.equal(brain.remove(a).ok, false);
    brain.close();

    const later = stub({ stateDir: dir, workspaces });
    assert.deepEqual(later.conversations().map(c => [c.id, c.title]), [[b, "hello"]], "the list survives a restart");
    later.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("what was attached is still there after a restart; reading text, seeing a picture, a document left to run_code", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "convo-"));
  try {
    const workspaces = createWorkspaces({ root: path.join(dir, "workspaces"), runtime: "off" });
    const seen = [];
    const vision = { available: true, model: "test-vision", look: async p => { seen.push(p); return "A one-pixel picture."; } };
    const { runQuery } = fakeSdk();
    const first = stub({ stateDir: dir, runQuery, workspaces, vision });
    const id = first.create().id;
    const ends = turnEnds(first, id);
    const files = parseAttachments([{ path: "notes.md", text: "第一行\n第二行" }, { path: "photo.png", base64: PNG.toString("base64") }, { path: "report.pdf", base64: b64("%PDF-1.7\0…") }]);
    first.send(id, "看看这些", { files });
    assert.ok(await until(() => ends.length === 1));
    const user = [];
    first.subscribe(id, 0, e => { if (e.type === "user") user.push(e); });
    assert.deepEqual(user[0].files, [{ path: "notes.md", bytes: Buffer.byteLength("第一行\n第二行") }, { path: "photo.png", bytes: PNG.length, image: "uploads/photo.png" }, { path: "report.pdf", bytes: 12 }], "the log keeps names and where a picture is, never content");
    first.close();

    const again = stub({ stateDir: dir, workspaces, vision });
    assert.equal((await again.call(id, "read_attachment", { file: "notes.md" })).content, "第一行\n第二行");
    const look = await again.call(id, "look_at_image", { file: "photo.png", question: "What colour?" });
    assert.equal(look.answer, "A one-pixel picture.");
    assert.equal(look.view.path, "uploads/photo.png");
    assert.deepEqual(seen.map(p => [p.mime, p.base64 === PNG.toString("base64"), p.question]), [["image/png", true, "What colour?"]]);
    assert.match((await again.call(id, "read_attachment", { file: "report.pdf" })).error, /run_code/);
    assert.match((await again.call(id, "look_at_image", { file: "notes.md" })).error, /not a picture/);
    assert.match((await again.call(id, "look_at_image", { file: "../../secret.png" })).error, /no picture/);
    assert.equal(again.conversations()[0].title, "看看这些");
    again.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a picture reaches a model that can see (Claude) with the message; any other model is told to use look_at_image", async () => {
  const claude = fakeSdk();
  const native = stub({ config: { apiKey: "k", baseUrl: null, model: "claude-opus-5-5" }, runQuery: claude.runQuery });
  const id = native.create().id;
  native.send(id, "这是什么？", { files: parseAttachments([{ path: "p.png", base64: PNG.toString("base64") }]) });
  assert.ok(await until(() => claude.queries[0]?.got.length === 1));
  const [text, image] = claude.queries[0].got[0];
  assert.match(text.text, /^这是什么？\n\n\[Attached: p\.png \(image, /);
  assert.deepEqual(image, { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } });
  native.close();

  const other = fakeSdk();
  const blind = stub({ runQuery: other.runQuery, vision: { available: true, model: "v", look: async () => "x" } });
  const id2 = blind.create().id;
  blind.send(id2, "这是什么？", { files: parseAttachments([{ path: "p.png", base64: PNG.toString("base64") }]) });
  assert.ok(await until(() => other.queries[0]?.got.length === 1));
  assert.equal(typeof other.queries[0].got[0], "string", "a model that cannot see gets words only");
  assert.match(other.queries[0].options.systemPrompt, /look_at_image/);
  blind.close();
});

test("a conversation left alone gives its model process up, and picks up again knowing what was said", async () => {
  const { queries, runQuery } = fakeSdk();
  const brain = stub({ runQuery, idleMs: 40 });
  const id = brain.create().id;
  const ends = turnEnds(brain, id);
  brain.send(id, "记住：我叫小王");
  assert.ok(await until(() => ends.length === 1));
  assert.ok(await until(() => queries[0].closed, 2000), "the idle process was closed");
  brain.send(id, "我叫什么？");
  assert.ok(await until(() => queries.length === 2 && queries[1].got.length === 1));
  assert.deepEqual(queries[1].got, ["我叫什么？"]);
  assert.match(queries[1].options.systemPrompt, /Conversation so far[\s\S]*记住：我叫小王/);
  brain.close();
});

test("vision: an OpenAI-compatible endpoint when configured, otherwise Gemini", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify(url.includes("generativelanguage") ? { candidates: [{ content: { parts: [{ text: "gemini saw it" }] } }] } : { choices: [{ message: { content: "openai saw it" } }] }), { status: 200 }); };
  const openai = createVision({ VISION_BASE_URL: "https://vision.example/v1/", VISION_API_KEY: "k1", VISION_MODEL: "qwen-vl-max" }, { fetchImpl });
  assert.equal(openai.model, "qwen-vl-max");
  assert.equal(await openai.look({ mime: "image/png", base64: "AAAA", question: "数一数" }), "openai saw it");
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(calls[0].url, "https://vision.example/v1/chat/completions");
  assert.equal(calls[0].init.headers.authorization, "Bearer k1");
  assert.deepEqual(sent.messages[0].content, [{ type: "text", text: "数一数" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }]);

  const gemini = createVision({ GEMINI_API_KEY: "g1" }, { fetchImpl });
  assert.equal(await gemini.look({ mime: "image/jpeg", base64: "BBBB" }), "gemini saw it");
  assert.match(calls[1].url, /models\/gemini-2\.5-flash:generateContent$/);
  assert.equal(calls[1].init.headers["x-goog-api-key"], "g1");
  assert.deepEqual(JSON.parse(calls[1].init.body).contents[0].parts[0], { inline_data: { mime_type: "image/jpeg", data: "BBBB" } });
  await assert.rejects(gemini.look({ mime: "image/svg+xml", base64: "x" }), /only PNG, JPEG, GIF and WebP/);
  const refused = createVision({ GEMINI_API_KEY: "old" }, { fetchImpl: async () => new Response(JSON.stringify({ error: { message: "API key not valid. Please pass a valid API key." } }), { status: 400 }) });
  await assert.rejects(refused.look({ mime: "image/png", base64: "AAAA" }), e => e.code === "vision_key" && /GEMINI_API_KEY, or VISION_BASE_URL/.test(e.message), "the owner is told which setting to fix");
});

test("attachments: a picture is known by its bytes, not its name; a message has a size limit", () => {
  const [png, fake, zip, doc] = parseAttachments([
    { path: "a.png", base64: PNG.toString("base64") },
    { path: "b.png", base64: b64("not a picture") },
    { path: "c.zip", base64: b64("PK\u0003\u0004") },
    { path: "d.xlsx", base64: b64("PK\u0003\u0004 sheet") },
  ]);
  assert.deepEqual([png.kind, png.mime], ["image", "image/png"]);
  assert.equal(fake.kind, "document");
  assert.equal(zip.kind, "zip");
  assert.equal(doc.kind, "document");
  assert.throws(() => parseAttachments([{ path: "big.bin", base64: Buffer.alloc(13_000_000).toString("base64") }]), e => e.code === 413);
  assert.throws(() => parseAttachments([{ path: "x.png", base64: "not base64!" }]), /not valid base64/);
});
