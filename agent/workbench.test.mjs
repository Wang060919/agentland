// The workbench's routes, over real HTTP against the real service: the workspace's files, the computer's streams,
// and a previewed web app at its own address. The computer itself is a stand-in here (computer.test.mjs has the real one).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { LEDGER_ID, accountFromKey, generateSecretKey } from "../exchange/ledger/crypto.mjs";
import { createOwnerAuth } from "./auth.mjs";
import { createFiles } from "./files.mjs";
import { createAgentService, listen } from "./service.mjs";
import { signInMessage } from "./sign-in.mjs";
import { previewOptions } from "./workbench.mjs";
import { createWorkspaces } from "./workspace.mjs";

const owner = accountFromKey(generateSecretKey()), stranger = accountFromKey(generateSecretKey());
const PAGE = "http://localhost:5180", TOKEN = "0123456789abcdef0123456789abcdef";
const about = { agentId: "61", ledgerId: LEDGER_ID };
let tmp, svc, server, port, door, doorSaw, pc, originals, asOwner, asCustomer;

function raw(method, at, { headers = {}, body, until = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: at, headers: { host: `localhost:${port}`, ...headers }, timeout: 5000, agent: false }, res => {
      const chunks = [];
      res.on("data", c => { chunks.push(c); if (until && Buffer.concat(chunks).toString("utf8").includes(until)) res.destroy(); });
      res.on("close", () => { const buf = Buffer.concat(chunks), text = buf.toString("utf8"); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, headers: res.headers, text, buf, json }); });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("no answer")));
    req.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
  });
}
const get = (at, headers = asOwner, more = {}) => raw("GET", at, { headers, ...more });
const post = (at, body, headers = asOwner) => raw("POST", at, { body, headers });
/** The events of a stream, read until one of them matches. */
const events = async (at, until, headers = asOwner) => (await get(at, headers, { until })).text.split("\n\n").filter(b => b.startsWith("data: ")).map(b => JSON.parse(b.slice(6)));
async function signIn(account) {
  const headers = { origin: PAGE };
  const asked = (await post("/auth/challenge", { address: account.address }, headers)).json;
  const signature = await account.signMessage({ message: signInMessage({ ...asked, site: PAGE }) });
  return { authorization: `Bearer ${(await post("/auth/login", { address: account.address, nonce: asked.nonce, signature }, headers)).json.token}`, origin: PAGE };
}

function fakeComputers() {
  const control = { who: "agent", reason: null, since: 1 }, told = new Set(), calls = [];
  const on = { screen: null, term: null, log: null };
  return {
    calls, on,
    settled: Promise.resolve(), live: () => false, available: async () => ({ ok: true }),
    describe: () => ({ enabled: true, network: "filtered", image: "img", docker: true, idleMinutes: 20 }),
    status: async () => ({ available: true, why: null, state: "running", network: "filtered", jobs: [{ id: "job1", command: "npm run dev", alive: true }], control: { ...control } }),
    ensure: async id => { calls.push(["wake", id]); }, stop: async id => { calls.push(["sleep", id]); }, remove: async id => { calls.push(["rebuild", id]); },
    followLog: (id, fn) => { fn("$ earlier\r\n"); on.log = fn; return () => { on.log = null; calls.push(["log-off", id]); }; },
    terminal: async (id, fn) => { fn({ d: Buffer.from("hello").toString("base64") }); on.term = fn; return () => { on.term = null; calls.push(["term-off", id]); }; },
    terminalInput: (id, m) => { calls.push(["type", id, m]); return true; },
    watchScreen: async (id, fn) => { fn({ t: "page", url: "https://example.com/", title: "Example", tabs: [] }); on.screen = fn; return () => { on.screen = null; calls.push(["screen-off", id]); }; },
    screenInput: async (id, m) => (control.who === "owner" ? (calls.push(["input", id, m]), { ok: true }) : { ok: false, error: "not_in_control" }),
    controlOf: () => ({ ...control }),
    setControl: (id, who) => { Object.assign(control, { who, since: 2 }); for (const fn of told) fn({ ...control }); return { ...control }; },
    onControl: (id, fn) => { told.add(fn); return () => told.delete(fn); },
    jobOutput: (id, job) => { if (job !== "job1") throw new Error(`no command "${job}" was left running`); return { job: { id: "job1" }, output: "ready on 3000" }; },
    stopJob: async (id, job) => { if (job !== "job1") throw new Error(`no command "${job}" was left running`); calls.push(["stop-job", job]); return { id: "job1" }; },
    preview: (id, p) => { const n = Number(p); if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${p} is not a port a web app can be served on`); calls.push(["preview", id, n]); return TOKEN; },
    previewTarget: async token => (token === TOKEN ? { hostPort: door.address().port, key: "door-key", port: 3000, id: "owner" } : null),
    close() {},
  };
}

before(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "al-bench-"));
  // what the computer's door and the app behind it would be: it lets in the service's key only
  doorSaw = [];
  door = http.createServer((req, res) => {
    if (req.headers["x-al-key"] !== "door-key" || req.headers["x-al-port"] !== "3000") return void res.writeHead(403).end("not for you");
    doorSaw.push({ url: req.url, host: req.headers.host, origin: req.headers.origin, forwarded: req.headers["x-forwarded-host"], authorization: req.headers.authorization });
    if (req.url === "/login") return void res.writeHead(302, { location: "http://localhost:3000/next?a=1" }).end();
    if (req.url === "/down") return void res.writeHead(502, { "content-type": "text/plain", "x-al-door": "no-answer" }).end("Nothing answers on port 3000 (ECONNREFUSED).");
    res.writeHead(200, { "content-type": "text/html", "x-frame-options": "DENY", "content-security-policy": "default-src 'self'; frame-ancestors 'none', script-src 'self'" });
    res.end("<h1>the app</h1>");
  });
  door.on("upgrade", (req, socket) => {
    if (req.headers["x-al-key"] !== "door-key") return void socket.destroy();
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nx-saw-host: ${req.headers.host}\r\n\r\n`);
    socket.on("data", d => socket.write(`echo:${d}`));
    socket.on("end", () => socket.end());
    socket.on("error", () => {});
  });
  await new Promise(r => door.listen(0, "127.0.0.1", r));

  const workspaces = createWorkspaces({ root: tmp, runtime: "off" });
  pc = fakeComputers();
  originals = new Map([["app/main.py", "print('old')\n"], ["app/new.py", null]]);
  const brain = {
    config: { model: "m" }, attach() {}, isActive: () => false, busy: () => [], close() {}, conversations: () => [], vision: null, limits: { maxSteps: 150, helpers: true },
    workspaces, computers: pc, files: createFiles({ workspaces, computers: null }),
    original: (id, rel) => (id === "owner" && originals.has(rel) ? originals.get(rel) : undefined), changedFiles: id => (id === "owner" ? [...originals.keys()] : []),
  };
  const auth = createOwnerAuth({ owner: async () => owner.address, about, log: () => {} });
  svc = createAgentService({ runTask: async () => ({}) }, { brain: () => brain, auth, recheckMs: 60 });
  server = await listen(svc.handler, 0, "127.0.0.1", { upgrade: svc.upgrade });
  port = server.address().port;
  asOwner = await signIn(owner);
  asCustomer = await signIn(stranger);
});
after(() => { svc.stop(); server.closeAllConnections(); server.close(); door.closeAllConnections(); door.close(); rmSync(tmp, { recursive: true, force: true }); });

test("the owner's files: written, listed, read whole and in parts, moved, removed", async () => {
  assert.deepEqual((await get("/work/list?session=owner")).json, { dir: "", entries: [] }, "a conversation with no files has none, and gets no folder for being asked");
  assert.deepEqual((await post("/work/write", { session: "owner", path: "app/main.py", text: "print('héllo')\n" })).json, { path: "app/main.py", bytes: 16, created: true });
  assert.equal((await post("/work/write", { session: "owner", path: "/app/./data.bin", base64: Buffer.from([0, 1, 2, 250]).toString("base64") })).json.path, "app/data.bin");
  assert.equal((await post("/work/write", { session: "owner", path: "app/main.py", text: "print('new')\n" })).json.created, false);
  assert.equal((await post("/work/mkdir", { session: "owner", path: "docs/drafts" })).status, 200);

  const root = (await get("/work/list?session=owner")).json.entries.map(e => `${e.type} ${e.name}`);
  assert.deepEqual(root, ["dir app", "dir docs", "dir outputs", "dir uploads"], "the runner's own folders are not shown");
  const app = (await get("/work/list?session=owner&dir=app")).json;
  assert.deepEqual(app.entries.map(e => [e.name, e.type, e.bytes]), [["data.bin", "file", 4], ["main.py", "file", 13]]);
  assert.deepEqual((await get("/work/files?session=owner")).json.files.map(f => f.path).sort(), ["app/data.bin", "app/main.py"]);

  const whole = await get("/work/file?session=owner&path=app/main.py");
  assert.deepEqual([whole.status, whole.text, whole.headers["x-file-size"], whole.headers["content-type"]], [200, "print('new')\n", "13", "application/octet-stream"]);
  assert.match(whole.headers["content-disposition"], /^attachment/);
  assert.match(whole.headers["content-security-policy"], /sandbox/, "never a page of this site, whatever is in it");
  assert.equal(whole.headers["access-control-expose-headers"], "x-file-size, x-file-mtime");
  const part = await get("/work/file?session=owner&path=app/main.py&offset=7&length=3");
  assert.deepEqual([part.text, part.headers["x-file-size"]], ["new", "13"]);
  assert.deepEqual([...(await get("/work/file?session=owner&path=app/data.bin")).buf], [0, 1, 2, 250]);

  assert.deepEqual((await post("/work/move", { session: "owner", from: "app/data.bin", to: "docs/data.bin" })).json, { from: "app/data.bin", path: "docs/data.bin" });
  assert.equal((await post("/work/move", { session: "owner", from: "app/main.py", to: "docs/data.bin" })).status, 409, "nothing is overwritten by a move");
  assert.deepEqual((await post("/work/remove", { session: "owner", path: "docs" })).json, { path: "docs", type: "dir" });
  assert.equal((await get("/work/file?session=owner&path=docs/data.bin")).status, 404);
});

test("what the files refuse: other places, links, too much, and conversations that are not ids", async () => {
  await post("/work/write", { session: "owner", path: "notes.txt", text: "mine" });
  const outside = path.join(tmp, "secret.txt");
  writeFileSync(outside, "the host's secret");
  symlinkSync(outside, path.join(tmp, "owner", "link.txt"));
  symlinkSync(tmp, path.join(tmp, "owner", "up"));
  for (const at of ["link.txt", "up/secret.txt", "../secret.txt", "/etc/passwd", "up/owner/notes.txt"]) {
    const r = await get(`/work/file?session=owner&path=${encodeURIComponent(at)}`);
    assert.ok([403, 404].includes(r.status) && !r.text.includes("the host's"), `${at} → ${r.status} ${r.text}`);
  }
  assert.ok([400, 403].includes((await post("/work/write", { session: "owner", path: "up/planted.txt", text: "x" })).status));
  assert.equal((await post("/work/move", { session: "owner", from: "notes.txt", to: "up/notes.txt" })).status >= 400, true);
  assert.deepEqual([existsSync(path.join(tmp, "planted.txt")), existsSync(path.join(tmp, "notes.txt")), readFileSync(outside, "utf8")], [false, false, "the host's secret"], "and nothing is written, moved or changed through a link");
  assert.equal((await post("/work/write", { session: "owner", path: "big.bin", base64: Buffer.alloc(12_000_001).toString("base64") })).status, 413);
  assert.equal((await post("/work/write", { session: "owner", path: "..", text: "x" })).json.error, "path_required");
  assert.equal((await post("/work/write", { session: "owner", path: "a.txt" })).json.error, "content_required");
  for (const session of ["../owner", "a/b", "x".repeat(65)]) {
    assert.equal((await get(`/work/list?session=${encodeURIComponent(session)}`)).json.error, "bad_session");
    assert.equal((await post("/work/write", { session, path: "a.txt", text: "x" })).json.error, "bad_session");
  }
  assert.equal((await get("/work/list?session=owner&dir=nowhere")).status, 404);
});

test("what the agent changed, and what it was before", async () => {
  assert.deepEqual((await get("/work/changes?session=owner")).json, { files: ["app/main.py", "app/new.py"] });
  assert.deepEqual((await get("/work/original?session=owner&path=app/main.py")).json, { changed: true, original: "print('old')\n" });
  assert.deepEqual((await get("/work/original?session=owner&path=app/new.py")).json, { changed: true, original: null }, "a file the agent made was not there before");
  assert.deepEqual((await get("/work/original?session=owner&path=notes.txt")).json, { changed: false, original: null });
  assert.deepEqual((await get("/work/changes?session=another")).json, { files: [] });
});

test("the computer: its state, waking and sleeping, what is left running", async () => {
  const state = (await get("/computer?session=owner")).json;
  assert.deepEqual([state.available, state.state, state.network, state.idleMinutes, state.jobs[0].id, state.control.who], [true, "running", "filtered", 20, "job1", "agent"]);
  for (const what of ["wake", "sleep", "rebuild"]) assert.equal((await post(`/computer/${what}`, { session: "owner" })).status, 200, what);
  assert.deepEqual(pc.calls.splice(0), [["wake", "owner"], ["sleep", "owner"], ["rebuild", "owner"]]);
  assert.deepEqual((await get("/computer/jobs/output?session=owner&job=job1")).json, { job: "job1", output: "ready on 3000" });
  assert.equal((await get("/computer/jobs/output?session=owner&job=job9")).status, 404);
  assert.deepEqual((await post("/computer/jobs/stop", { session: "owner", job: "job1" })).json, { ok: true, job: "job1" });
  assert.equal((await post("/computer/jobs/stop", { session: "owner", job: "nope" })).status, 404);
  assert.equal((await post("/computer/nothing", { session: "owner" })).status, 404);
});

test("the streams: the agent's commands, the owner's terminal, the browser and who has it", async () => {
  const log = events("/computer/stream?session=owner&watch=log", "live line");
  for (let i = 0; i < 50 && !pc.on.log; i++) await new Promise(r => setTimeout(r, 10));
  pc.on.log("live line\r\n");
  assert.deepEqual(await log, [{ t: "log", d: "$ earlier\r\n" }, { t: "log", d: "live line\r\n" }]);

  const term = await events("/computer/stream?session=owner&watch=term", '"ready"');
  assert.deepEqual(term, [{ t: "term", d: Buffer.from("hello").toString("base64") }, { t: "ready" }]);
  assert.deepEqual((await post("/computer/terminal", { session: "owner", data: "ls\r", size: [120, 40, 99] })).json, { ok: true });
  assert.deepEqual(pc.calls.filter(c => c[0] === "type"), [["type", "owner", { data: "ls\r", size: [120, 40] }]]);

  // the owner's mouse only counts while they have the browser
  assert.equal((await post("/computer/screen", { session: "owner", input: { t: "mouse", type: "mousePressed", x: 1, y: 2 } })).status, 409);
  const screen = events("/computer/stream?session=owner&watch=screen", '"owner"');
  for (let i = 0; i < 50 && !pc.on.screen; i++) await new Promise(r => setTimeout(r, 10));
  pc.on.screen({ t: "frame", d: "AAAA", w: 1280, h: 800 });
  assert.equal((await post("/computer/control", { session: "owner", who: "owner" })).json.who, "owner");
  assert.deepEqual((await screen).map(e => e.t === "control" ? `control:${e.who}` : e.t), ["page", "control:agent", "ready", "frame", "control:owner"]);
  assert.equal((await post("/computer/screen", { session: "owner", input: { t: "mouse", type: "mousePressed", x: 1, y: 2 } })).status, 200);
  assert.equal((await post("/computer/control", { session: "owner", who: "somebody" })).status, 400);
  assert.equal((await post("/computer/control", { session: "owner", who: "agent" })).json.who, "agent");
  assert.equal((await get("/computer/stream?session=owner&watch=everything")).status, 400);
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(pc.calls.filter(c => /-off$/.test(c[0])).map(c => c[0]).sort(), ["log-off", "screen-off", "term-off"], "a stream that is closed stops being fed");
});

test("a stream ends when the owner signs out", async () => {
  const mine = await signIn(owner);
  const abort = new AbortController();
  const reader = (await fetch(`http://127.0.0.1:${port}/computer/stream?session=owner&watch=log`, { headers: mine, signal: abort.signal })).body.getReader();
  let text = "";
  while (!text.includes(": ping")) text += new TextDecoder().decode((await reader.read()).value);
  await post("/auth/logout", undefined, mine);
  const ended = await Promise.race([(async () => { for (;;) if ((await reader.read()).done) return true; })(), new Promise(r => setTimeout(() => r(false), 2000))]);
  abort.abort();
  assert.equal(ended, true);
});

test("only the owner: a customer has no files here and no computer, and nobody gets in unsigned", async () => {
  const routes = [
    ["GET", "/work/list?session=owner"], ["GET", "/work/files?session=owner"], ["GET", "/work/file?session=owner&path=notes.txt"], ["GET", "/work/original?session=owner&path=notes.txt"], ["GET", "/work/changes?session=owner"],
    ["POST", "/work/write", { session: "owner", path: "x.txt", text: "x" }], ["POST", "/work/mkdir", { session: "owner", path: "x" }], ["POST", "/work/remove", { session: "owner", path: "notes.txt" }], ["POST", "/work/move", { session: "owner", from: "notes.txt", to: "n.txt" }],
    ["GET", "/computer?session=owner"], ["GET", "/computer/stream?session=owner&watch=term"], ["GET", "/computer/jobs/output?session=owner&job=job1"],
    ["POST", "/computer/wake", { session: "owner" }], ["POST", "/computer/terminal", { session: "owner", data: "rm -rf ~\r" }], ["POST", "/computer/control", { session: "owner", who: "owner" }],
    ["POST", "/computer/screen", { session: "owner", input: { t: "nav", url: "https://example.com" } }], ["POST", "/computer/preview", { session: "owner", port: 3000 }], ["POST", "/computer/jobs/stop", { session: "owner", job: "job1" }],
  ];
  pc.calls.length = 0;
  for (const [method, at, body] of routes) {
    assert.deepEqual([(await raw(method, at, { body, headers: asCustomer })).json?.error], ["owner_only"], `a customer: ${method} ${at}`);
    assert.equal((await raw(method, at, { body, headers: { origin: PAGE } })).status, 401, `unsigned: ${method} ${at}`);
    assert.equal((await raw(method, at, { body, headers: { ...asOwner, origin: "https://evil.example" } })).status, 403, `another site: ${method} ${at}`);
  }
  assert.deepEqual(pc.calls, [], "none of it reached the computer");
  assert.equal((await get("/work/file?session=owner&path=notes.txt")).text, "mine", "and the file is still there");
});

test("a previewed web app is at an address of its own, with nothing of ours in reach", async () => {
  const made = (await post("/computer/preview", { session: "owner", port: 3000, path: "docs/index.html" })).json;
  assert.deepEqual(made, { url: `http://p-${TOKEN}.localhost:${port}/docs/index.html`, port: 3000 });
  assert.equal((await post("/computer/preview", { session: "owner", port: "70000" })).status, 400);

  const at = { host: `p-${TOKEN}.localhost:${port}` };
  doorSaw.length = 0;
  // no sign-in is needed, and what a page there sends of ours (it has none) would not be passed on
  const page = await raw("GET", "/some/page?x=1", { headers: { ...at, origin: `http://p-${TOKEN}.localhost:${port}`, authorization: asOwner.authorization } });
  assert.deepEqual([page.status, page.text], [200, "<h1>the app</h1>"]);
  assert.deepEqual(doorSaw[0], { url: "/some/page?x=1", host: "localhost:3000", origin: "http://localhost:3000", forwarded: `p-${TOKEN}.localhost:${port}`, authorization: undefined }, "the app is asked at its own port, as by its own pages");
  assert.equal(page.headers["x-frame-options"], undefined, "it may be shown in our pages' frame");
  const csp = [page.headers["content-security-policy"]].flat().join(" | ");
  assert.match(csp, /default-src 'self'/); assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors http:\/\/localhost:5180 /, "and in no other site's");
  assert.doesNotMatch(csp, /frame-ancestors 'none'/);
  assert.equal(page.headers["referrer-policy"], "same-origin", "its address is not told to the sites it links to");
  assert.equal(page.headers["access-control-allow-origin"], undefined);

  assert.equal((await raw("GET", "/login", { headers: at })).headers.location, "/next?a=1", "a redirect to its own port stays in the preview");
  const waiting = await raw("GET", "/down", { headers: { ...at, accept: "text/html,*/*" } });
  assert.deepEqual([waiting.status, waiting.headers["content-type"]], [502, "text/html; charset=utf-8"]);
  assert.match(waiting.text, /Nothing is answering on port 3000 yet/); assert.match(waiting.text, /http-equiv="refresh"/);
  assert.equal((await raw("GET", "/down", { headers: { ...at, accept: "application/json" } })).text, "Nothing answers on port 3000 (ECONNREFUSED).", "a script gets the plain answer");

  // a preview that is not there, and names that are not previews
  assert.equal((await raw("GET", "/", { headers: { host: `p-${"f".repeat(32)}.localhost:${port}` } })).status, 404);
  for (const host of [`p-${TOKEN}.evil.example`, `p-${TOKEN}.localhost.evil.example`, `p-short.localhost:${port}`, `x.p-${TOKEN}.localhost`]) {
    const r = await raw("GET", "/", { headers: { host } });
    assert.deepEqual([r.status, r.json?.error], [403, "host_not_allowed"], host);
  }
  // and the service itself is not reachable from a preview's pages
  const fromPreview = await raw("GET", "/work/list?session=owner", { headers: { ...asOwner, origin: `http://p-${TOKEN}.localhost:${port}` } });
  assert.deepEqual([fromPreview.status, fromPreview.json.error], [403, "origin_not_allowed"]);
});

test("a preview's WebSocket (hot reload) is handed through; nothing else upgrades", async () => {
  const talk = (host, send) => new Promise(resolve => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(`GET /hmr HTTP/1.1\r\nHost: ${host}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    let text = "", sent = false;
    socket.on("data", d => { text += d; if (!sent && text.includes("\r\n\r\n")) { sent = true; socket.write(send); } if (text.includes("echo:")) socket.destroy(); });
    const timer = setTimeout(() => socket.destroy(), 3000);
    socket.on("close", () => { clearTimeout(timer); resolve(text); });
    socket.on("error", () => {});
  });
  const ok = await talk(`p-${TOKEN}.localhost:${port}`, "ping");
  assert.match(ok, /^HTTP\/1\.1 101 /); assert.match(ok, /x-saw-host: localhost:3000/); assert.match(ok, /echo:ping$/);
  assert.equal(await talk(`localhost:${port}`, "ping"), "", "the service itself has no WebSockets");
  assert.equal(await talk(`p-${"f".repeat(32)}.localhost:${port}`, "ping"), "");
});

test("where previews are, when the service is not on localhost", () => {
  const told = [];
  assert.equal(previewOptions({}), null);
  assert.deepEqual(previewOptions({ AGENT_PREVIEW_HOST: "preview.example.com" }), { scheme: "https", host: "preview.example.com", port: null });
  assert.deepEqual(previewOptions({ AGENT_PREVIEW_HOST: "http://Preview.Example.com:8443/  # ours" }), { scheme: "http", host: "preview.example.com", port: "8443" });
  assert.deepEqual(previewOptions({ AGENT_PREVIEW_HOST: "dev.localhost:9000" }), { scheme: "http", host: "dev.localhost", port: "9000" });
  assert.equal(previewOptions({ AGENT_PREVIEW_HOST: "https://a.example.com/path" }, t => told.push(t)), null);
  assert.equal(previewOptions({ AGENT_PREVIEW_HOST: "*.example.com" }, t => told.push(t)), null);
  assert.equal(told.length, 2, "and the operator is told");
});
