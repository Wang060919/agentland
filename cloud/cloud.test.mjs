import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createCloudClient } from "./client.mjs";
import { createDeployments } from "./deployments.mjs";
import { createPythonEngine, PYTHON_DEFAULTS } from "./engines/python.mjs";
import { chatRequest } from "./engines/llama.mjs";
import { buildGguf, readGguf } from "./gguf.mjs";
import { inspectUpload, readManifest } from "./inspect.mjs";
import { hasSeatbelt, modelProfile } from "./sandbox.mjs";
import { createCloud, listen } from "./service.mjs";
import { createModelStore } from "./store.mjs";
import { extractZip, listZip, readZipFile, writeZip } from "./zip.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "agentland-cloud-test-"));
const manifest = (extra = {}) => JSON.stringify({ schema: "agentland-model/v1", name: "测试模型", nameEn: "Test model", engine: "python", entry: "predict.py", task: "pose", metering: "verified-rep", ...extra });
const ECHO_PY = `def load(model_dir):
    return {"weights": open(model_dir + "/weights.bin").read()}

def predict(state, payload):
    if payload.get("boom"):
        raise ValueError("boom")
    return {"echo": payload, "weights": state["weights"], "units_used": int(payload.get("reps", 0))}
`;
async function packageZip(dir, files = { "agentland-model.json": manifest(), "predict.py": ECHO_PY, "weights.bin": "w1" }, name = "pkg.zip") {
  const file = path.join(dir, name);
  await writeZip(file, Object.entries(files).map(([n, data]) => ({ name: n, data })));
  return file;
}
const tinyGguf = (arch = "qwen2") => buildGguf({ kv: { "general.architecture": arch, "general.name": "Tiny Chat", "general.file_type": 15, [`${arch}.context_length`]: 4096, "tokenizer.chat_template": "{{ messages }}", "tokenizer.ggml.tokens": ["a", "b", "c"] }, tensors: [{ name: "w", dims: [1000, 1000] }, { name: "b", dims: [1000] }] });

test("zip: written, listed, read and unpacked; checksums and sizes are checked", async () => {
  const dir = tmp();
  const file = await packageZip(dir, { "agentland-model.json": manifest(), "predict.py": ECHO_PY, "sub/deep.txt": "x".repeat(5000) });
  const entries = listZip(file);
  assert.deepEqual(entries.map(e => e.name), ["agentland-model.json", "predict.py", "sub/deep.txt"]);
  assert.equal(JSON.parse(readZipFile(file, entries[0]).toString()).name, "测试模型");
  const out = path.join(dir, "out");
  await extractZip(file, out, entries);
  assert.equal(readFileSync(path.join(out, "sub/deep.txt"), "utf8").length, 5000);
  // a flipped byte in the data fails the CRC
  const bytes = readFileSync(file);
  bytes[bytes.indexOf("def load") + 4] ^= 1;
  const bad = path.join(dir, "bad.zip"); writeFileSync(bad, bytes);
  await assert.rejects(extractZip(bad, path.join(dir, "out2")), /damaged/);
});

test("zip: path tricks, symlinks and duplicates are refused", async () => {
  const dir = tmp();
  const evil = async (name, patch) => {
    const file = await packageZip(dir, { [name]: "x" }, `${Math.random()}.zip`);
    const b = readFileSync(file); patch(b); writeFileSync(file, b); return file;
  };
  const traversal = await evil("aa/x", b => { let i; while ((i = b.indexOf("aa/x")) >= 0) b.write("../x", i); });
  assert.throws(() => listZip(traversal), /unsafe file name/);
  const absolute = await evil("aetc", b => { let i; while ((i = b.indexOf("aetc")) >= 0) b.write("/etc", i); });
  assert.throws(() => listZip(absolute), /unsafe file name/);
  const link = await evil("link", b => { const c = b.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])); b.writeUInt32LE((0o120777 << 16) >>> 0, c + 38); });
  assert.throws(() => listZip(link), /symbolic links/);
  const twice = path.join(dir, "twice.zip");
  await writeZip(twice, [{ name: "A.txt", data: "1" }, { name: "a.txt", data: "2" }]);
  assert.throws(() => listZip(twice), /names this file twice/);
});

test("gguf: the header says what the model is, without reading the weights", () => {
  const dir = tmp(), file = path.join(dir, "m.gguf");
  writeFileSync(file, tinyGguf());
  const info = readGguf(file);
  assert.equal(info.architecture, "qwen2");
  assert.equal(info.name, "Tiny Chat");
  assert.equal(info.quantization, "Q4_K_M");
  assert.equal(info.contextLength, 4096);
  assert.equal(info.parameters, 1_001_000);
  assert.equal(info.sizeLabel, "1M");
  assert.equal(info.chatTemplate, true);
  assert.equal(info.chat, true);
  // a header that claims more than the file holds is refused
  const truncated = path.join(dir, "t.gguf");
  writeFileSync(truncated, tinyGguf().subarray(0, 60));
  assert.throws(() => readGguf(truncated), /past the end|out of range/);
});

test("inspect: a GGUF is a chat model, a zip with a manifest is a package; anything else is refused", async () => {
  const dir = tmp();
  const g = path.join(dir, "m.gguf"); writeFileSync(g, tinyGguf());
  assert.equal(inspectUpload(g).engine, "llama");
  const clip = path.join(dir, "clip.gguf"); writeFileSync(clip, tinyGguf("clip"));
  assert.throws(() => inspectUpload(clip), /not a chat model/);
  const p = inspectUpload(await packageZip(dir));
  assert.equal(p.engine, "python");
  assert.equal(p.manifest.metering, "verified-rep");
  assert.deepEqual(p.manifest.resources, { memoryMb: 2048, timeoutSeconds: 60 });
  // zipping a folder puts everything under one top folder: that is fine
  const wrapped = path.join(dir, "wrapped.zip");
  await writeZip(wrapped, [{ name: "pose/agentland-model.json", data: manifest() }, { name: "pose/predict.py", data: ECHO_PY }]);
  assert.equal(inspectUpload(wrapped).root, "pose/");
  const noEntry = await packageZip(dir, { "agentland-model.json": manifest() }, "noentry.zip");
  assert.throws(() => inspectUpload(noEntry), /entry file predict.py is not in the package/);
  const text = path.join(dir, "notes.txt"); writeFileSync(text, "hello");
  assert.throws(() => inspectUpload(text), /upload a GGUF model file/);
  assert.throws(() => readManifest(manifest({ engine: "node" }), new Set(["predict.py"])), /"engine" must be "python"/);
  assert.throws(() => readManifest(manifest({ resources: { memoryMb: 1e9 } }), new Set(["predict.py"])), /memoryMb/);
});

test("store: uploads are hashed, kept under their SHA-256, deduplicated, size-limited and swept", async () => {
  const dir = tmp();
  let clock = 1_000;
  const store = createModelStore({ dir: path.join(dir, "store"), maxBytes: 200_000, now: () => clock, ttlMs: 60_000, trialCalls: 2 });
  const pkg = await packageZip(dir);
  const first = await store.receive(Readable.from([readFileSync(pkg)]), { fileName: "pkg.zip" });
  assert.equal(first.created, true);
  assert.match(first.model.id, /^0x[0-9a-f]{64}$/);
  assert.equal(first.model.package.name, "测试模型");
  assert.equal(existsSync(path.join(store.packageDirOf(first.model.id), "predict.py")), true);
  assert.equal(statSync(path.join(store.packageDirOf(first.model.id), "predict.py")).mode & 0o222, 0, "an unpacked package is read-only");
  const again = await store.receive(Readable.from([readFileSync(pkg)]), { fileName: "copy.zip" });
  assert.equal(again.created, false);
  assert.equal(again.model.id, first.model.id);
  await assert.rejects(store.receive(Readable.from([Buffer.alloc(300_000)])), e => e.code === 413);
  await assert.rejects(store.receive(Readable.from([Buffer.from("not a model")])), e => e.code === 422);
  await assert.rejects(store.receive(Readable.from([Buffer.alloc(10)]), { declaredBytes: 300_000 }), e => e.code === 413);
  // trial calls are limited; a claimed model survives the sweep, an unclaimed one does not
  assert.equal(store.spendTrial(first.model.id), true);
  assert.equal(store.spendTrial(first.model.id), true);
  assert.equal(store.spendTrial(first.model.id), false);
  const g = path.join(dir, "m.gguf"); writeFileSync(g, tinyGguf());
  const gguf = await store.receive(Readable.from([readFileSync(g)]), { fileName: "m.gguf" });
  store.claim(gguf.model.id, { catalogId: "model-tiny", ledgerListingId: "7", exchange: "0xABC", owner: "0x1" });
  assert.equal(store.get(gguf.model.id).pinned, true);
  clock += 120_000;
  assert.deepEqual(store.sweep(), [first.model.id]);
  assert.equal(store.get(first.model.id), undefined);
  assert.equal(existsSync(path.join(dir, "store", "packages", first.model.id.slice(2))), false);
  // records survive a restart
  const reopened = createModelStore({ dir: path.join(dir, "store") });
  assert.equal(reopened.get(gguf.model.id).listings[0].catalogId, "model-tiny");
});

/** An engine that pretends to load models: enough to test the lifecycle without a model server. */
function fakeEngine({ startMs = 0, fail = false } = {}) {
  const engine = { id: "fake", runtime: "fake", isolation: "none", available: true, starts: 0, stops: 0, live: new Set(), crash: null };
  engine.start = async ({ id }) => {
    engine.starts += 1;
    if (fail) throw new Error("cannot load");
    await new Promise(r => setTimeout(r, startMs));
    let exit; const exited = new Promise(r => { exit = r; });
    engine.live.add(id);
    engine.crash = () => { engine.live.delete(id); exit({ code: 1 }); };
    return {
      runtime: "fake", exited, logs: () => [],
      call: async input => ({ output: { id, input }, counted: input?.reps ?? null, ms: 1 }),
      stop: async () => { engine.stops += 1; engine.live.delete(id); exit({ code: 0 }); },
    };
  };
  return engine;
}
const fakeStore = (models) => ({
  record: id => models[id] ?? null, fileOf: () => "/x", packageDirOf: () => "/x",
});

test("deployments: start on the first call, stop when idle, make room least-recently-used first, recover from a crash", async () => {
  let clock = 0;
  const engine = fakeEngine({ startMs: 20 });
  const models = { "0xa": { kind: "package", engine: "fake", manifest: { resources: { memoryMb: 600 } } }, "0xb": { kind: "package", engine: "fake", manifest: { resources: { memoryMb: 600 } } }, "0xc": { kind: "package", engine: "fake", manifest: { resources: { memoryMb: 600 } } } };
  const d = createDeployments({ store: fakeStore(models), engines: { fake: engine }, scratchDir: tmp(), memoryBudgetMb: 1300, idleMs: 1000, now: () => clock });
  const [r1, r2] = await Promise.all([d.call("0xa", { n: 1 }), d.call("0xa", { n: 2 })]);
  assert.equal(engine.starts, 1, "two calls at once share one start");
  assert.equal(r1.coldStart, true);
  assert.equal(r2.coldStart, false);
  assert.deepEqual(r2.output.input, { n: 2 });
  clock += 10; await d.call("0xb", {});
  clock += 10; await d.call("0xa", {}); // a is now the most recent
  clock += 10; await d.call("0xc", {}); // over budget: b (least recently used) makes room
  assert.deepEqual([...engine.live].sort(), ["0xa", "0xc"]);
  assert.equal(d.status("0xb").state, "cold");
  clock += 5000; await d.sweep();
  assert.equal(engine.live.size, 0, "idle models are stopped");
  await d.call("0xa", {});
  engine.crash();
  await new Promise(r => setTimeout(r, 5));
  assert.equal(d.status("0xa").state, "cold");
  assert.match(d.status("0xa").lastError, /stopped unexpectedly/);
  assert.equal((await d.call("0xa", {})).coldStart, true, "the next call starts it again");
  await d.stopAll();
});

test("deployments: a model that keeps failing to start is paused instead of retried on every call", async () => {
  const engine = fakeEngine({ fail: true });
  const d = createDeployments({ store: fakeStore({ "0xa": { kind: "package", engine: "fake", manifest: { resources: { memoryMb: 100 } } } }), engines: { fake: engine }, scratchDir: tmp(), memoryBudgetMb: 1000 });
  for (let i = 0; i < 3; i++) await assert.rejects(d.call("0xa", {}), /cannot load/);
  await assert.rejects(d.call("0xa", {}), /paused/);
  assert.equal(engine.starts, 3);
  const big = createDeployments({ store: fakeStore({ "0xa": { kind: "package", engine: "fake", manifest: { resources: { memoryMb: 5000 } } } }), engines: { fake: fakeEngine() }, scratchDir: tmp(), memoryBudgetMb: 1000 });
  await assert.rejects(big.call("0xa", {}), e => e.code === 507);
});

test("service: upload, look up, try; the gateway's calls need the token and are billed per call or per verified action", async () => {
  const engine = fakeEngine();
  const cloud = createCloud({ stateDir: tmp(), token: "secret-token-0123456789", engines: { python: engine, llama: engine } });
  const server = await listen(cloud.handler, 0, "127.0.0.1");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const dir = tmp(), pkg = readFileSync(await packageZip(dir));
    const up = await fetch(`${base}/models`, { method: "POST", headers: { "x-file-name": "pkg.zip" }, body: pkg });
    assert.equal(up.status, 201);
    const { model } = await up.json();
    assert.equal((await fetch(`${base}/models`, { method: "POST", body: pkg })).status, 200, "the same bytes again");
    const bad = await fetch(`${base}/models`, { method: "POST", body: "plain text" });
    assert.equal(bad.status, 422);
    assert.match((await bad.json()).message, /GGUF/);
    const got = await (await fetch(`${base}/models/${model.id}`)).json();
    assert.equal(got.model.package.nameEn, "Test model");
    assert.equal(got.deployment.state, "cold");
    const trial = await (await fetch(`${base}/models/${model.id}/try`, { method: "POST", body: JSON.stringify({ input: { reps: 0 } }) })).json();
    assert.equal(trial.unitsUsed, 1, "a trial is never billed, whatever it counts");
    assert.equal(trial.coldStart, true);

    const client = createCloudClient({ url: base, token: "secret-token-0123456789" });
    const stranger = createCloudClient({ url: base, token: "wrong-token-0123456789" });
    await assert.rejects(stranger.invoke(model.id, { input: {} }), /unauthorised/);
    await client.claim(model.id, { catalogId: "pose-1", ledgerListingId: "9", exchange: "0xabc", owner: "0x1" });
    assert.equal((await client.model(model.id, { fresh: true })).model.pinned, true);
    const perRep = await client.invoke(model.id, { input: { reps: 12 }, units: 10, metering: "verified-rep" });
    assert.deepEqual([perRep.unitsUsed, perRep.counted], [10, 12], "capped at what was paid for");
    assert.equal((await client.invoke(model.id, { input: { reps: 12 }, units: 10, metering: "call" })).unitsUsed, 1);
    await assert.rejects(client.invoke(model.id, { input: { reps: 0 }, units: 5, metering: "verified-rep" }), /counted no verified actions/);
    assert.equal(await client.model(`0x${"0".repeat(64)}`), null);
  } finally {
    await cloud.close(); server.close();
  }
});

test("llama: what a buyer sends is cut down to messages and a few sampling settings", () => {
  const r = chatRequest({ messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }, { role: "tool", content: { x: 1 } }], max_tokens: 99_999, temperature: 9, stream: true, model: "other" });
  assert.deepEqual(r.messages.map(m => m.role), ["system", "user", "user"]);
  assert.equal(r.max_tokens, 4096);
  assert.equal(r.temperature, 2);
  assert.equal("stream" in r, false);
  assert.equal(chatRequest({ prompt: "hello" }).messages[0].content, "hello");
  assert.throws(() => chatRequest({ messages: [{ role: "system", content: "x" }] }), /messages/);
});

test("sandbox profile: no network unless a port is given, and then only that port on localhost", () => {
  const closed = modelProfile({ readable: ["/m"], scratch: "/s" });
  assert.match(closed, /\(deny network\*\)/);
  assert.doesNotMatch(closed, /allow network/);
  const open = modelProfile({ readable: ["/m"], scratch: "/s", port: 4321 });
  assert.match(open, /allow network-bind \(local ip "localhost:4321"\)/);
  assert.match(open, /deny file-read\* \(subpath "\/Users"\)/);
});

// A real worker in the real sandbox: only where the macOS sandbox and the cloud's Python environment exist.
const realPython = hasSeatbelt() && existsSync(path.join(PYTHON_DEFAULTS.venv, "bin", "python"));
test("python engine: a package loads once, answers over stdio, survives a failing request, and cannot reach the network", { skip: !realPython && "needs macOS and npm run cloud:setup" }, async () => {
  const dir = tmp();
  const store = createModelStore({ dir: path.join(dir, "store") });
  const probe = `${ECHO_PY}
import os
def network(state, payload):
    import socket
    try:
        socket.create_connection(("127.0.0.1", ${Number(process.env.PORT || 8787)}), timeout=2); return "REACHED"
    except Exception as error:
        return type(error).__name__
_predict = predict
def predict(state, payload):
    out = _predict(state, payload)
    out["network"] = network(state, payload)
    try:
        open(${JSON.stringify(path.join(os.homedir(), ".zshrc"))}).read(); out["home"] = "READ"
    except Exception:
        out["home"] = "blocked"
    import tempfile
    try:
        with tempfile.NamedTemporaryFile(dir=os.environ.get("TMPDIR")) as f:
            f.write(b"x"); out["scratch"] = "written"
    except Exception as error:
        out["scratch"] = type(error).__name__
    return out
`;
  const { model } = await store.receive(Readable.from([readFileSync(await packageZip(dir, { "agentland-model.json": manifest(), "predict.py": probe, "weights.bin": "w1" }))]));
  const engine = createPythonEngine({ runtime: "process" });
  const handle = await engine.start({ id: model.id, dir: store.packageDirOf(model.id), manifest: store.record(model.id).manifest, scratch: mkdtempSync(path.join(dir, "scratch-")) });
  try {
    const r = await handle.call({ reps: 3 });
    assert.equal(r.output.weights, "w1");
    assert.equal(r.counted, 3);
    assert.equal(r.output.network, "PermissionError", "no network inside the sandbox");
    assert.equal(r.output.home, "blocked");
    assert.equal(r.output.scratch, "written", "its own scratch folder is writable, even under /var (a link into /private)");
    await assert.rejects(handle.call({ boom: true }), /ValueError: boom/);
    assert.equal((await handle.call({ reps: 1 })).counted, 1, "still serving after a failed request");
  } finally { await handle.stop(); }
});
