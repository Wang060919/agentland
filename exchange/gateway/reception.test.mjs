// The shop's reception agent: what it may tell, how it answers without a model, and that only the seller sets its notes.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createLocalLedger } from "../ledger/client.mjs";
import { createLedgerAdapter } from "./ledger-adapter.mjs";
import { createGateway, startServer } from "./gateway.mjs";
import { createReception, receptionMessage, shopFacts } from "./reception.mjs";

const VIEW = { id: "resume", name: "简历体检", nameEn: "Resume check", description: "逐条指出简历的问题", descriptionEn: "Points out what is wrong with a resume", assetType: "Skill", price: "50000", settleAsset: "CNY", unit: "step", stake: "1000000", custom: { kind: "agent", references: 2, scripts: 1, defaultUnits: 8 } };

test("the reception is told only the public face of a listing", () => {
  const facts = shopFacts(VIEW, "en");
  assert.equal(facts.name, "Resume check");
  assert.deepEqual(facts.hosted, { stepsByDefault: 8 });
  assert.equal(facts.price, "¥0.05");
  assert.equal(facts.stake, "¥1.00");
  assert.equal(facts.settle, "CNY");
  assert.equal(JSON.stringify(facts).includes("references"), false);
});

test("without a model it answers from the listing, in the asker's language", async () => {
  const r = createReception();
  const [code, out] = await r.ask({ view: VIEW, question: "你们能看英文简历吗？" });
  assert.equal(code, 200);
  assert.equal(out.lang, "zh");
  assert.equal(out.fit, "maybe");
  assert.match(out.answer, /简历体检/);
  assert.equal((await r.ask({ view: VIEW, question: "  " }))[0], 400);
});

test("with a model: the seller's notes go along, the answer is clipped, an odd fit becomes maybe", async () => {
  let seen = null;
  const llm = { json: async p => { seen = p; return { answer: "Yes. ".repeat(400), fit: "certainly" }; } };
  const r = createReception({ llm, stateFile: path.join(mkdtempSync(path.join(tmpdir(), "reception-")), "r.json") });
  r.setNotes("resume", "We read English and Chinese resumes.");
  const [, out] = await r.ask({ view: VIEW, question: "Do you read English resumes?", lang: "en" });
  assert.match(seen.user, /English and Chinese/);
  assert.equal(out.fit, "maybe");
  assert.ok(out.answer.length <= 700);
});

test("a model that fails still leaves an answer", async () => {
  const r = createReception({ llm: { json: async () => { throw new Error("down"); } } });
  const [code, out] = await r.ask({ view: VIEW, question: "hi", lang: "en" });
  assert.equal(code, 200);
  assert.match(out.answer, /Resume check/);
});

test("a shop asked too often in a minute says so", async () => {
  let t = 0;
  const r = createReception({ now: () => t });
  for (let i = 0; i < 30; i++) assert.equal((await r.ask({ view: VIEW, question: "?" }))[0], 200);
  assert.equal((await r.ask({ view: VIEW, question: "?" }))[0], 429);
  t = 61_000;
  assert.equal((await r.ask({ view: VIEW, question: "?" }))[0], 200);
});

test("notes are kept across restarts", () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "reception-")), "r.json");
  createReception({ stateFile: file }).setNotes("a", "Open all night");
  assert.equal(createReception({ stateFile: file }).info("a").notes, "Open all night");
});

let stack, server, base;
before(async () => {
  stack = createLocalLedger({ listings: [{ id: "echo-skill", name: "回声", nameEn: "Echo", description: "原样返回", assetType: "Skill", pricingModel: "PerCall", provider: "echo", local: { priceUnits: 50000 } }] });
  const chain = createLedgerAdapter(stack.client);
  server = await startServer(createGateway({ listings: stack.listings, chain, providers: { echo: async i => ({ result: i, unitsUsed: 1 }) }, signers: {}, reception: createReception() }), 0);
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server?.close(); await stack?.stop(); });

const post = (at, body) => fetch(`${base}${at}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("any agent may ask a shop; the answer carries price and who answered", async () => {
  const res = await post("/listings/echo-skill/ask", { question: "What do you do?", lang: "en", agent: "77" });
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.by, "platform");
  assert.match(out.answer, /Echo/);
  assert.equal((await post("/listings/nope/ask", { question: "?" })).status, 404);
});

test("only the seller's account sets the reception's notes", async () => {
  const ledgerId = stack.ledgerId;
  const notes = "Answers within a second.";
  const message = receptionMessage({ ledgerId, listingId: "echo-skill", notes });
  const stranger = await stack.accounts.operator.signMessage({ message });
  assert.equal((await post("/listings/echo-skill/reception", { notes, signature: stranger })).status, 403);
  const seller = await stack.accounts.provider.signMessage({ message });
  const ok = await post("/listings/echo-skill/reception", { notes, signature: seller });
  assert.equal(ok.status, 200);
  assert.equal((await (await fetch(`${base}/listings/echo-skill/reception`)).json()).notes, notes);
});
