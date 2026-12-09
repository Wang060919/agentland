// A seller's agent publishes in the ledger, then registers the listing with the gateway (POST /listings/register).
// The ledger is the authority: wrong content, a foreign listing or an unsignable seller are refused.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import http from "node:http";
import { AGENT_IDS, createLocalLedger } from "../ledger/client.mjs";
import { CNY_ASSET, ZERO_ACCOUNT, accountFromKey, generateSecretKey, sha256Hex } from "../ledger/crypto.mjs";
import { ASSET_TYPES, ORDER_STATUS, PRICING_MODELS } from "../ledger/types.mjs";
import { createProviders } from "../providers/index.mjs";
import { createLedgerAdapter } from "./ledger-adapter.mjs";
import { checkEndpointUrl, createGateway, saveCustomListings, startServer } from "./gateway.mjs";
import { endpointAuthMessage, nodeAuthMessage, nodeHelloMessage } from "../trust/receipt.mjs";
import { weightsLicense } from "./offers.mjs";
import { payAndInvoke } from "./client.mjs";

let stack, server, base, wallet, sellerServer, sellerUrl;
const seen = [];
const cloudModels = new Map(), cloudCalls = [];
const fakeCloud = {
  publicUrl: "http://cloud.test",
  async model(id) { return cloudModels.get(id) ?? null; },
  async claim(id, claim) { cloudCalls.push({ claim: { id, ...claim } }); return cloudModels.get(id).model; },
  async invoke(id, { input, units, metering }) {
    cloudCalls.push({ invoke: { id, input, units, metering } });
    if (input.fail) throw new Error("the model crashed");
    return { output: { text: `answer to ${input.prompt ?? "?"}`, units_used: input.reps ?? null }, unitsUsed: metering === "verified-rep" ? Math.min(input.reps, units) : 1, counted: input.reps ?? null, metering, coldStart: true, ms: 4 };
  },
};
const DATA = "IELTS linking words v1: 1) While it is true that… 2) Admittedly… 3) By contrast…";

async function publish(account, agentId, id, content, assetType = "Data") {
  const { result: listingId } = await stack.client.write(account, "publishListing", [
    agentId, ASSET_TYPES.indexOf(assetType), assetType === "Data" ? 1 : 0, 0, sha256Hex(content), CNY_ASSET, 5000n, 0, ZERO_ACCOUNT, `custom://${id}`, "data:,",
  ]);
  await stack.client.write(account, "depositStake", [listingId, 1_000_000n]);
  return listingId.toString();
}
const register = async body => {
  const res = await fetch(`${base}/listings/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};

before(async () => {
  stack = createLocalLedger({ listings: [{ id: "seed", name: "Seed", assetType: "Skill", pricingModel: "PerCall", provider: "echo", local: { priceUnits: 1000 } }] });
  const chain = createLedgerAdapter(stack.client);
  const signers = { [stack.accounts.provider.accountId]: stack.accounts.provider };
  server = await startServer(createGateway({ listings: [...stack.listings], chain, providers: createProviders({}), signers, allowPrivateEndpoints: true, cloud: fakeCloud }), 0);
  sellerServer = http.createServer(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const body = JSON.parse(raw || "{}");
    seen.push({ path: req.url, auth: req.headers.authorization ?? null, body });
    res.writeHead(200, { "content-type": "application/json" });
    if (req.url === "/v1/chat/completions") return res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: `echo: ${body.messages.at(-1).content}` } }] }));
    res.end(JSON.stringify({ result: { verifiedReps: 3 }, unitsUsed: 3 }));
  });
  await new Promise(r => sellerServer.listen(0, "127.0.0.1", r));
  sellerUrl = `http://127.0.0.1:${sellerServer.address().port}`;
  base = `http://127.0.0.1:${server.address().port}`;
  wallet = { ledger: stack.client, account: stack.accounts.operator };
});
after(async () => { server?.close(); sellerServer?.close(); await stack?.stop(); });

test("a published data pack registers, shows in the catalog without leaking its content, and delivers", async () => {
  const ledgerListingId = await publish(stack.accounts.provider, AGENT_IDS.provider, "data-pack1", DATA);
  const entry = { id: "data-pack1", name: "雅思连接词", nameEn: "IELTS linking words", description: "五个示例", descriptionEn: "Five examples", ledgerListingId };

  const tampered = await register({ ...entry, custom: { kind: "text", content: `${DATA} (edited)` } });
  assert.equal(tampered.status, 409);
  assert.equal(tampered.body.error, "content_does_not_match_fingerprint");

  const elsewhere = await register({ ...entry, id: "data-other", custom: { kind: "text", content: DATA } });
  assert.equal(elsewhere.body.error, "listing_points_elsewhere");

  const ok = await register({ ...entry, custom: { kind: "text", content: DATA } });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.assetType, "Data");

  const listed = (await (await fetch(`${base}/listings`)).json()).listings.find(l => l.id === "data-pack1");
  assert.equal(listed.price, "5000");
  assert.deepEqual(listed.custom, { kind: "text" });
  assert.equal(listed.nameEn, "IELTS linking words");

  const out = await payAndInvoke({ gatewayUrl: base, listingId: "data-pack1", buyerAgentId: AGENT_IDS.buyer, input: {}, wallet });
  assert.equal(out.verified, true);
  assert.equal(out.result.text, DATA);

  assert.equal((await register({ ...entry, custom: { kind: "text", content: DATA } })).body.error, "id_taken");
});

test("refuses what it cannot stand behind: unsignable sellers, unknown listings, bad input", async () => {
  const ledgerListingId = await publish(stack.accounts.fakeProvider, AGENT_IDS.fakeProvider, "data-nosigner", DATA);
  const noSigner = await register({ id: "data-nosigner", name: "x", ledgerListingId, custom: { kind: "text", content: DATA } });
  assert.equal(noSigner.body.error, "no_signer_for_provider");
  assert.equal((await register({ id: "data-ghost", name: "x", ledgerListingId: "999", custom: { kind: "text", content: DATA } })).body.error, "listing_not_registered");
  assert.equal((await register({ id: "Bad Id", name: "x", ledgerListingId, custom: { kind: "text", content: DATA } })).body.error, "invalid_id");
  assert.equal((await register({ id: "data-empty", name: "x", ledgerListingId, custom: { kind: "text", content: " " } })).body.error, "invalid_content");
  assert.equal((await register({ id: "skill-oneshot", name: "x", ledgerListingId, custom: { kind: "prompt", content: "You polish text." } })).body.error, "invalid_content");
});

test("a seller puts their own model server behind a listing: only they can, the address stays private, calls go through", async () => {
  const id = "model-mine";
  const weights = sha256Hex("my-model-weights-v1");
  const { result: listingIdBig } = await stack.client.write(stack.accounts.provider, "publishListing", [AGENT_IDS.provider, ASSET_TYPES.indexOf("Model"), 0, 0, weights, CNY_ASSET, 2000n, 0, ZERO_ACCOUNT, `custom://${id}`, "data:,"]);
  const listingId = listingIdBig.toString();
  await stack.client.write(stack.accounts.provider, "depositStake", [listingIdBig, 1_000_000n]);
  const url = `${sellerUrl}/v1`;
  const entry = { id, name: "我的模型", nameEn: "My model", ledgerListingId: listingId, custom: { kind: "endpoint", url, protocol: "openai", model: "mine-1", token: "s3cret" } };
  const sign = account => account.signMessage({ message: endpointAuthMessage(stack.ledgerId, id, url) });

  assert.equal((await register(entry)).body.error, "not_the_seller");
  assert.equal((await register({ ...entry, signature: await sign(stack.accounts.fakeProvider) })).body.error, "not_the_seller");
  assert.equal((await register({ ...entry, custom: { ...entry.custom, protocol: "grpc" }, signature: await sign(stack.accounts.provider) })).body.error, "invalid_endpoint");
  const ok = await register({ ...entry, signature: await sign(stack.accounts.provider) });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.assetType, "Model");
  assert.equal(ok.body.access, "byo-endpoint");
  assert.deepEqual(ok.body.custom, { kind: "endpoint", protocol: "openai" });
  assert.equal(ok.body.fingerprint, weights);

  const out = await payAndInvoke({ gatewayUrl: base, listingId: id, buyerAgentId: AGENT_IDS.buyer, input: { prompt: "hi" }, wallet });
  assert.equal(out.verified, true);
  assert.equal(out.result.text, "echo: hi");
  const call = seen.at(-1);
  assert.equal(call.path, "/v1/chat/completions");
  assert.equal(call.auth, "Bearer s3cret");
  assert.equal(call.body.model, "mine-1");
  assert.equal(call.body.temperature, 0);
});

test("a metered endpoint (physical AI / compute) is charged for what it reports, never more than was escrowed", async () => {
  const id = "pose-mine";
  const { result: listingIdBig } = await stack.client.write(stack.accounts.provider, "publishListing", [AGENT_IDS.provider, ASSET_TYPES.indexOf("Physical"), 0, 1, sha256Hex("camera-rig-v1"), CNY_ASSET, 1000n, 0, ZERO_ACCOUNT, `custom://${id}`, "data:,"]);
  const listingId = listingIdBig.toString();
  await stack.client.write(stack.accounts.provider, "depositStake", [listingIdBig, 1_000_000n]);
  const signature = await stack.accounts.provider.signMessage({ message: endpointAuthMessage(stack.ledgerId, id, sellerUrl) });
  const ok = await register({ id, name: "姿态识别", nameEn: "Pose", unit: "verified-rep", ledgerListingId: listingId, custom: { kind: "endpoint", url: sellerUrl, protocol: "json" }, signature });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.unit, "verified-rep");

  const out = await payAndInvoke({ gatewayUrl: base, listingId: id, buyerAgentId: AGENT_IDS.buyer, input: { exercise: "squat" }, units: 5, wallet });
  assert.equal(out.unitsUsed, 3);
  assert.deepEqual(out.result, { verifiedReps: 3 });
  assert.equal(seen.at(-1).body.units, 5);
  assert.equal(seen.at(-1).auth, null);
});

async function publishAs(id, { asset, pricing, fingerprint = sha256Hex(id), async: asyncDelivery = false, metadata = null }) {
  const uri = metadata ? `data:application/json,${encodeURIComponent(JSON.stringify(metadata))}` : "data:,";
  const { result: listingId } = await stack.client.write(stack.accounts.provider, "publishListing", [
    AGENT_IDS.provider, ASSET_TYPES.indexOf(asset), PRICING_MODELS.indexOf(pricing), asyncDelivery ? 1 : 0, fingerprint, CNY_ASSET, 1000n, 0, ZERO_ACCOUNT, `custom://${id}`, uri,
  ]);
  await stack.client.write(stack.accounts.provider, "depositStake", [listingId, 1_000_000n]);
  return listingId.toString();
}

test("category, delivery and billing have to belong together", async () => {
  const signature = id => stack.accounts.provider.signMessage({ message: endpointAuthMessage(stack.ledgerId, id, sellerUrl) });
  const compute = await publishAs("compute-reps", { asset: "Compute", pricing: "PerCall", async: true });
  const wrong = await register({ id: "compute-reps", name: "x", unit: "verified-rep", ledgerListingId: compute, custom: { kind: "endpoint", url: sellerUrl, protocol: "json" }, signature: await signature("compute-reps") });
  assert.equal(wrong.status, 409);
  assert.equal(wrong.body.error, "offer_not_allowed");
  assert.deepEqual(wrong.body.allowed.map(o => o.offer), ["compute-bare", "compute-node", "compute-server"]);

  const perQuery = await publishAs("data-perquery", { asset: "Data", pricing: "PerCall", fingerprint: sha256Hex(DATA) });
  assert.equal((await register({ id: "data-perquery", name: "x", ledgerListingId: perQuery, custom: { kind: "text", content: DATA } })).body.error, "offer_not_allowed");

  const api = await publishAs("data-live", { asset: "Data", pricing: "PerCall" });
  const ok = await register({ id: "data-live", name: "x", ledgerListingId: api, custom: { kind: "endpoint", url: sellerUrl, protocol: "json" }, signature: await signature("data-live") });
  assert.equal(ok.status, 201);
  assert.deepEqual([ok.body.unit, ok.body.offer], ["query", "data-api"]);
});

test("model weights: the fingerprint is the weights' own hash, the licence text is committed separately, and both are enforced", async () => {
  const weights = sha256Hex("my-model-weights-v1");
  const content = weightsLicense({ download: "https://example.com/mine.safetensors", sha256: weights, terms: "no resale" });
  const deliverable = sha256Hex(content);
  const body = (id, ledgerListingId, text = content) => ({ id, name: "权重", nameEn: "Weights", ledgerListingId, custom: { kind: "weights", content: text } });

  const uncommitted = await publishAs("model-w1", { asset: "Model", pricing: "License", fingerprint: weights });
  assert.equal((await register(body("model-w1", uncommitted))).body.error, "content_does_not_match_commitment");
  const listingId = await publishAs("model-w2", { asset: "Model", pricing: "License", fingerprint: weights, metadata: { name: "权重", deliverable } });
  assert.equal((await register(body("model-w2", listingId, weightsLicense({ download: "https://example.com/mine.safetensors", sha256: sha256Hex("other"), terms: "no resale" })))).body.error, "weights_do_not_match_fingerprint");
  assert.equal((await register(body("model-w2", listingId, weightsLicense({ download: "https://example.com/mine.safetensors", sha256: weights, terms: "resale allowed" })))).body.error, "content_does_not_match_commitment");
  assert.equal((await register(body("model-w2", listingId, "{}"))).body.error, "invalid_content");
  const ok = await register(body("model-w2", listingId));
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.body.custom, { kind: "weights" });

  const listings = (await (await fetch(`${base}/listings`)).json()).listings;
  const inference = listings.find(l => l.id === "model-mine"), download = listings.find(l => l.id === "model-w2");
  assert.equal(inference.fingerprint, download.fingerprint);

  const out = await payAndInvoke({ gatewayUrl: base, listingId: "model-w2", buyerAgentId: AGENT_IDS.buyer, input: {}, wallet });
  assert.equal(out.verified, true);
  assert.equal(sha256Hex(out.result.text), deliverable);
  assert.equal(out.result.license.download, "https://example.com/mine.safetensors");
});

test("a compute node needs both consents, and a listing only takes the jobs of its category", async () => {
  const seller = stack.accounts.provider, machine = accountFromKey(generateSecretKey()), nodeId = machine.accountId;
  const post = async (route, body, token) => { const res = await fetch(`${base}${route}`, { method: "POST", headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  const connect = async (owner, info = {}) => {
    const { nonce } = (await post("/nodes/challenge", { nodeId })).body;
    return (await post("/nodes/register", { nodeId, owner, nonce, info, signature: await machine.signMessage({ message: nodeHelloMessage(stack.ledgerId, nodeId, owner, nonce) }) })).body.token;
  };
  const bind = async (id, ledgerListingId, unit, signer = seller, env) => register({ id, name: "n", nameEn: "n", unit, ledgerListingId, signature: await signer.signMessage({ message: nodeAuthMessage(stack.ledgerId, id, nodeId) }), custom: { kind: "node", nodeId, ...(env && { env }) } });
  const ask = async (id, input) => { const res = await fetch(`${base}/invoke/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input }) }); return { status: res.status, body: await res.json() }; };

  const compute = await publishAs("compute-mine", { asset: "Compute", pricing: "PerMinute", async: true });
  const model = await publishAs("model-node1", { asset: "Model", pricing: "PerCall", async: true });
  assert.equal((await bind("compute-mine", compute, "minute")).body.error, "node_unknown");

  await connect(stack.accounts.fakeProvider.accountId);
  assert.equal((await bind("compute-mine", compute, "minute")).body.error, "node_not_yours");
  let token = await connect(seller.accountId);
  assert.equal((await bind("compute-mine", compute, "minute", stack.accounts.fakeProvider)).body.error, "not_the_seller");
  const ok = await bind("compute-mine", compute, "minute");
  assert.equal(ok.status, 201);
  assert.deepEqual([ok.body.offer, ok.body.custom.online, ok.body.custom.jobs, ok.body.custom.env], ["compute-node", true, ["run", "agent"], "agent"]);

  const bare = await publishAs("compute-bare1", { asset: "Compute", pricing: "PerMinute", async: true });
  assert.equal((await bind("compute-bare1", bare, "minute", seller, "gpu-farm")).body.error, "invalid_env");
  const bareOk = await bind("compute-bare1", bare, "minute", seller, "bare");
  assert.deepEqual([bareOk.status, bareOk.body.offer, bareOk.body.custom.jobs, bareOk.body.custom.env], [201, "compute-bare", ["run"], "bare"]);
  assert.equal((await bind("model-node1", model, "call")).body.error, "node_has_no_model");
  token = await connect(seller.accountId, { sellerModel: "my-local-model", jobKinds: ["run", "agent", "chat"] });
  assert.equal((await bind("model-node1", model, "call")).status, 201);

  assert.equal((await ask("model-node1", { kind: "run", code: "print(1)" })).body.error, "job_not_offered");
  assert.equal((await ask("compute-mine", { kind: "chat", messages: [] })).body.error, "job_not_offered");
  assert.equal((await ask("model-node1", { kind: "chat", messages: [] })).status, 402);
  assert.equal((await ask("compute-mine", { kind: "run", code: "print(1)" })).status, 402);
  assert.equal((await ask("compute-bare1", { kind: "agent", task: "fix it" })).body.error, "job_not_offered");
  assert.equal((await ask("compute-bare1", { kind: "run", code: "print(1)" })).status, 402);
  assert.equal((await ask("compute-mine", { kind: "agent", task: "fix it" })).status, 402);

  assert.equal((await post(`/nodes/${nodeId}/leave`, {}, token)).status, 200);
  assert.deepEqual([(await ask("compute-mine", { kind: "run" })).status, (await (await fetch(`${base}/nodes/${nodeId}`)).json()).online], [503, false]);
  await connect(stack.accounts.fakeProvider.accountId);
  assert.equal((await ask("compute-mine", { kind: "run" })).body.error, "node_offline");

  await connect(seller.accountId, { sellerModel: "my-local-model" });
  const { requestHashFor } = await import("./gateway.mjs");
  const input = { kind: "run", code: "while True: pass" };
  const { result: orderId } = await stack.client.write(stack.accounts.operator, "createOrder", [BigInt(model), AGENT_IDS.buyer, 0n, 1, requestHashFor("model-node1", AGENT_IDS.buyer, input), 600n, 60n]);
  const paid = await fetch(`${base}/invoke/model-node1`, { method: "POST", headers: { "content-type": "application/json", "x-payment-order": String(orderId) }, body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input }) });
  const refused = await paid.json();
  assert.deepEqual([paid.status, refused.refunded], [502, true]);
  assert.match(refused.message, /takes chat jobs/);
  assert.equal(ORDER_STATUS[Number((await stack.client.getOrder(orderId)).status)], "Rejected");
});

test("a model uploaded to the model cloud: its fingerprint is the upload's own hash, the platform serves it, billed per call or per counted action", async () => {
  const modelId = sha256Hex("qwen-weights-as-uploaded");
  cloudModels.set(modelId, { model: { id: modelId, kind: "gguf", engine: "llama", bytes: 1_929_903_008, model: { name: "Qwen2.5 3B Instruct", architecture: "qwen2", sizeLabel: "3B", quantization: "Q4_K_M", contextLength: 32768 } }, deployment: { state: "cold" } });
  const chat = await publishAs("model-cloud1", { asset: "Model", pricing: "PerCall", fingerprint: modelId });
  const entry = { id: "model-cloud1", name: "托管的 Qwen", nameEn: "Hosted Qwen", ledgerListingId: chat };

  assert.equal((await register({ ...entry, custom: { kind: "cloud", modelId: "0x1234" } })).body.error, "invalid_model_id");
  assert.equal((await register({ ...entry, custom: { kind: "cloud", modelId: sha256Hex("never uploaded") } })).body.error, "model_not_uploaded");
  const other = sha256Hex("some other upload");
  cloudModels.set(other, cloudModels.get(modelId));
  assert.equal((await register({ ...entry, custom: { kind: "cloud", modelId: other } })).body.error, "weights_do_not_match_fingerprint");
  assert.equal((await register({ ...entry, unit: "verified-rep", custom: { kind: "cloud", modelId } })).body.error, "model_cannot_count");

  const ok = await register({ ...entry, custom: { kind: "cloud", modelId } });
  assert.equal(ok.status, 201);
  assert.deepEqual([ok.body.offer, ok.body.unit, ok.body.access], ["model-cloud", "call", "cloud"]);
  assert.deepEqual(cloudCalls.at(-1).claim, { id: modelId, catalogId: "model-cloud1", ledgerListingId: chat, exchange: stack.ledgerId, owner: stack.accounts.provider.accountId });
  const listed = (await (await fetch(`${base}/listings`)).json()).listings.find(l => l.id === "model-cloud1");
  assert.deepEqual([listed.custom.kind, listed.custom.online, listed.custom.model.name, listed.custom.model.quantization], ["cloud", true, "Qwen2.5 3B Instruct", "Q4_K_M"]);
  assert.equal((await (await fetch(`${base}/health`)).json()).cloud.url, "http://cloud.test");

  const out = await payAndInvoke({ gatewayUrl: base, listingId: "model-cloud1", buyerAgentId: AGENT_IDS.buyer, input: { prompt: "hi" }, wallet });
  assert.equal(out.verified, true);
  assert.equal(out.result.text, "answer to hi");
  assert.deepEqual([out.result.served.by, out.result.served.metering, out.unitsUsed], ["agentland-cloud", "call", 1]);

  const poseId = sha256Hex("pose-coach-package");
  cloudModels.set(poseId, { model: { id: poseId, kind: "package", engine: "python", bytes: 41_101_166, package: { name: "练了么", nameEn: "Pose Coach", task: "pose", metering: "verified-rep", unit: "次有效动作", unitEn: "verified rep" } }, deployment: { state: "ready", startMs: 1100 } });
  const pose = await publishAs("pose-cloud1", { asset: "Model", pricing: "PerCall", fingerprint: poseId });
  const reg = await register({ id: "pose-cloud1", name: "练了么", nameEn: "Pose Coach", unit: "verified-rep", ledgerListingId: pose, custom: { kind: "cloud", modelId: poseId, defaultUnits: 30 } });
  assert.deepEqual([reg.status, reg.body.unit, reg.body.custom.defaultUnits], [201, "verified-rep", 30]);
  const reps = await payAndInvoke({ gatewayUrl: base, listingId: "pose-cloud1", buyerAgentId: AGENT_IDS.buyer, input: { exercise: "squats", reps: 12 }, units: 10, wallet });
  assert.deepEqual([reps.unitsUsed, cloudCalls.at(-1).invoke.units, cloudCalls.at(-1).invoke.metering], [10, 10, "verified-rep"]);
  const failed = await payAndInvoke({ gatewayUrl: base, listingId: "model-cloud1", buyerAgentId: AGENT_IDS.buyer, input: { prompt: "x", fail: true }, wallet });
  assert.equal(failed.failed, true);
  assert.equal(failed.refunded, true);
  cloudModels.delete(modelId);
  const gone = await fetch(`${base}/invoke/model-cloud1`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input: { prompt: "hi" } }) });
  assert.deepEqual([gone.status, (await gone.json()).error], [503, "model_unavailable"]);
});

test("listings saved on another ledger stay out, checked against a real ledger", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "gw-real-"));
  const stateFile = path.join(dir, "gateway-listings.json");
  const saved = (id, ledgerListingId) => ({ id, name: id, nameEn: id, description: "", descriptionEn: "", unit: "license", provider: "custom", access: "hosted", ledgerListingId, custom: { kind: "text", content: DATA } });
  const mine = await publish(stack.accounts.provider, AGENT_IDS.provider, "data-still-mine", DATA);
  saveCustomListings([saved("data-reused-number", "1"), saved("data-no-such-number", "9999"), saved("data-still-mine", mine)], new Set(), stateFile);
  const chain = createLedgerAdapter(stack.client);
  const other = await startServer(createGateway({ listings: [], chain, providers: createProviders({}), signers: {}, stateFile }), 0);
  const url = `http://127.0.0.1:${other.address().port}`;
  try {
    assert.deepEqual((await (await fetch(`${url}/listings`)).json()).listings.map(l => l.id), ["data-still-mine"]);
    const ask = async id => (await fetch(`${url}/invoke/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ buyerAgentId: String(AGENT_IDS.buyer), input: {} }) })).status;
    assert.deepEqual([await ask("data-reused-number"), await ask("data-no-such-number"), await ask("data-still-mine")], [410, 410, 402]);
  } finally { other.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("endpoint addresses: plain http(s) only, and private hosts only where the operator allows them", () => {
  assert.equal(checkEndpointUrl("https://models.example.com/v1"), null);
  assert.equal(checkEndpointUrl("http://127.0.0.1:8000"), "private addresses are not allowed");
  assert.equal(checkEndpointUrl("http://localhost:8000"), "private addresses are not allowed");
  assert.equal(checkEndpointUrl("http://192.168.1.5/x"), "private addresses are not allowed");
  assert.equal(checkEndpointUrl("http://127.0.0.1:8000", true), null);
  assert.equal(checkEndpointUrl("ftp://example.com"), "must be http or https");
  assert.equal(checkEndpointUrl("https://user:pw@example.com"), "must not carry credentials");
  assert.equal(checkEndpointUrl("nope"), "not a URL");
});
