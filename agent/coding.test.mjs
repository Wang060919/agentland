// The agent's coding tools (agent/coding.mjs), run the way the model would run them (brain.call): the files of a
// conversation's workspace, and — with a computer standing in for the real container — commands, the browser, and
// what the owner is asked. The real computer is exercised in computer.test.mjs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { brainOptions, createBrain } from "./brain.mjs";
import { browserAnswer, doingOf, lineDelta } from "./coding.mjs";
import { createWorkspaces } from "./workspace.mjs";

const root = mkdtempSync(path.join(os.tmpdir(), "coding-"));
after(() => rmSync(root, { recursive: true, force: true }));
const agent = { buyerAgentId: 77n, gatewayUrl: "http://127.0.0.1:9", account: { address: "0x1" }, name: "Dotti" };
const brainWith = extra => createBrain({ agent, auditorUrl: null, config: { apiKey: "test", baseUrl: null, model: "test" }, ...extra });
const tick = () => new Promise(r => setTimeout(r, 5));
/** Stands in for the Agent SDK where a turn only has to be in flight: it takes messages and never answers. */
const idleSdk = ({ prompt }) => Object.assign((async function* () { for await (const _ of prompt) { /* nothing */ } })(), { close() {}, interrupt: async () => {} });

test("the pure parts: a change's size, a browser answer made ready, what the world shows", () => {
  assert.deepEqual(lineDelta("a\nb\nc", "a\nB\nc\nd"), { added: 2, removed: 1 });
  assert.deepEqual(lineDelta("", "x\ny"), { added: 2, removed: 0 });
  const raw = "### Ran Playwright code\n```js\nawait page.goto('https://example.com/');\n```\n### Page\n- Page URL: https://example.com/\n- Page Title: Example Domain\n### Snapshot\n- [Snapshot](.run/browser/page-1.yml)";
  const a = browserAnswer(raw, file => (file === ".run/browser/page-1.yml" ? "- heading \"Example Domain\" [ref=e2]\n" : null));
  assert.equal(a.url, "https://example.com/"); assert.equal(a.title, "Example Domain");
  assert.doesNotMatch(a.text, /Ran Playwright code|page\.goto/);
  assert.match(a.text, /### Snapshot\n```yaml\n- heading "Example Domain" \[ref=e2\]\n```/);
  assert.match(browserAnswer(raw).text, /\[Snapshot\]\(\.run\/browser\/page-1\.yml\)/, "a snapshot that cannot be read stays a pointer");
  assert.match(browserAnswer(raw, () => "x".repeat(50_000)).text, /the page is longer/);
  assert.equal(doingOf("run_command", { command: "npm test" }), "test");
  assert.equal(doingOf("run_command", { command: "npm run build" }), "terminal");
  assert.equal(doingOf("browser_click", {}), "browse");
  assert.equal(doingOf("write_file", { path: "outputs/deck.pptx" }), "doc");
  assert.equal(doingOf("edit_file", { path: "src/a.ts" }), "code");
  assert.deepEqual(brainOptions({ AGENT_MAX_STEPS: "60 # per turn", AGENT_HELPERS: "off" }), { maxSteps: 60, helpers: false });
  assert.deepEqual(brainOptions({ AGENT_MAX_STEPS: "2" }), { maxSteps: 150, helpers: true });
});

test("files: written, read with line numbers, edited by exact text, searched, moved and removed", async () => {
  const brain = brainWith({ workspaces: createWorkspaces({ root, runtime: "off" }) });
  const call = (name, args) => brain.call("c-files", name, args);
  const w = await call("write_file", { path: "/work/app/src/main.py", content: "def add(a, b):\n    return a - b\n\nprint(add(2, 3))\n" });
  assert.deepEqual([w.path, w.created, w.view.kind, w.view.action, w.view.added], ["app/src/main.py", true, "file-change", "create", 4]);
  const r = await call("read_file", { path: "app/src/main.py" });
  assert.equal(r.content, "    1\tdef add(a, b):\n    2\t    return a - b\n    3\t\n    4\tprint(add(2, 3))\n");
  assert.deepEqual([r.lines, r.from, r.to, r.next_offset], [4, 1, 4, undefined]);
  assert.deepEqual((({ content, next_offset }) => [content, next_offset])(await call("read_file", { path: "app/src/main.py", offset: 2, limit: 1 })), ["    2\t    return a - b\n", 3]);

  const e = await call("edit_file", { path: "app/src/main.py", old_text: "return a - b", new_text: "return a + b" });
  assert.deepEqual([e.replaced, e.line, e.view.action, e.view.hunks], [1, 2, "edit", [{ old: "return a - b", new: "return a + b" }]]);
  assert.match((await call("edit_file", { path: "app/src/main.py", old_text: "return a * b", new_text: "x" })).error, /is not in app\/src\/main\.py as written/);
  assert.match((await call("edit_file", { path: "app/src/main.py", old_text: "a", new_text: "x" })).error, /times: add lines around it/);
  assert.equal((await call("edit_file", { path: "app/src/main.py", old_text: "add", new_text: "plus", replace_all: true })).replaced, 2);
  assert.equal(brain.original("c-files", "app/src/main.py"), null, "what the file was before the agent touched it: not there");
  assert.deepEqual(brain.changedFiles("c-files"), ["app/src/main.py"]);

  assert.deepEqual((await call("list_files", {})).entries, ["app/", "outputs/", "uploads/"]);
  assert.deepEqual((await call("list_files", { path: "app/src" })).entries, ["main.py  52 B"]);
  assert.deepEqual((await call("find_files", { pattern: "**/*.py" })).files, ["app/src/main.py"]);
  assert.deepEqual((await call("search_files", { pattern: "def \\w+" })).matches, ["app/src/main.py:1: def plus(a, b):"]);
  assert.match((await call("read_file", { path: "app" })).error, /is a folder/);
  assert.match((await call("read_file", { path: "nope.txt" })).error, /there is no file "nope\.txt"/);
  writeFileSync(path.join(root, "c-files", "outputs", "report.pdf"), Buffer.from("%PDF-1.4\0\0binary"));
  assert.match((await call("read_file", { path: "outputs/report.pdf" })).note, /Not a text file\. Open it with code/);

  assert.deepEqual((({ moved, to }) => [moved, to])(await call("manage_files", { action: "move", path: "app/src/main.py", to: "app/calc.py" })), ["app/src/main.py", "app/calc.py"]);
  assert.match((await call("manage_files", { action: "delete", path: "uploads" })).error, /one of the workspace's own folders/);
  assert.equal((await call("manage_files", { action: "delete", path: "app/src" })).was, "a folder");
  assert.equal((await call("manage_files", { action: "make_folder", path: "app/tests" })).made, "app/tests/");

  const shown = await call("show_files", { paths: ["app/calc.py", "outputs/report.pdf"], note: "the fix" });
  assert.deepEqual(shown.view, { kind: "files", session: "c-files", files: [{ path: "app/calc.py", bytes: 52 }, { path: "outputs/report.pdf", bytes: 16 }], note: "the fix" });
  assert.match((await call("show_files", { paths: ["app"] })).error, /is a folder/);
  const plan = await call("update_plan", { items: [{ text: "read the code", status: "done" }, { text: "fix add()", status: "in_progress" }, { text: "run the tests", status: "pending" }] });
  assert.deepEqual([plan.left, plan.view.kind, plan.view.items.length], [2, "plan", 3]);
  // with no computer on this server the tools that need one are not offered at all
  await assert.rejects(call("run_command", { command: "ls" }), /no tool "run_command"/);
  await assert.rejects(call("browser_navigate", { url: "https://example.com" }), /no tool "browser_navigate"/);
  brain.close();
});

/** Stands in for agent/computer.mjs: it records what is asked of it, and answers like the real one. */
function fakeComputers() {
  const asked = [], jobs = new Map();
  const c = {
    asked, control: "agent", closed: false,
    settled: Promise.resolve(), live: () => asked.some(a => a[0] === "exec" || a[0] === "browser"), available: async () => ({ ok: true }),
    files: async (id, request) => { asked.push(["files", request.op]); return request.op === "changed" ? { files: [{ path: "outputs/chart.png", bytes: 120, image: true }], more: 0 } : request.op === "write" ? { path: request.path, bytes: 1, created: true } : {}; },
    exec: async (id, { command, cwd = "", seconds, signal, quiet }) => {
      if (!quiet) asked.push(["exec", command, cwd, seconds ?? null]);
      if (/curl/.test(command)) return { code: 0, output: "200", timedOut: false, stopped: false, seconds: 0.1, mark: null };
      if (/sleep/.test(command)) return new Promise(resolve => signal.addEventListener("abort", () => resolve({ code: 143, output: "", timedOut: false, stopped: true, seconds: 0.2, mark: ".run/.mark.r2" })));
      return { code: /false/.test(command) ? 1 : 0, output: `ran: ${command}\n`, timedOut: false, stopped: false, seconds: 0.1, mark: ".run/.mark.r1" };
    },
    start: async (id, { command, cwd, label }) => { const job = { id: `job${jobs.size + 1}`, pid: 100, command, cwd, label, log: ".run/logs/job1.log", alive: true }; jobs.set(job.id, job); return job; },
    jobs: async () => [...jobs.values()],
    jobOutput: (id, jobId) => ({ job: jobs.get(jobId), output: "Serving on 5173\n" }),
    stopJob: async (id, jobId) => { const job = jobs.get(jobId); if (!job) throw new Error(`no command "${jobId}" was left running in this conversation`); jobs.delete(jobId); return job; },
    preview: (id, port) => `token-${port}`,
    browserCall: async (id, tool, args) => {
      asked.push(["browser", tool, args]);
      if (args.target === "e404") return { text: "### Error\nError: Ref e404 not found in the current page snapshot. Try capturing new snapshot.", isError: true, ownerActed: false };
      return { text: `### Ran Playwright code\n\`\`\`js\nawait page.x();\n\`\`\`\n### Page\n- Page URL: https://example.com/docs\n- Page Title: Docs\n### Snapshot\n- [Snapshot](.run/browser/page-1.yml)`, isError: false, ownerActed: c.ownerActed === true };
    },
    setControl: (id, who) => { c.control = who; asked.push(["control", who]); }, screenPage: () => ({ url: "https://example.com/login" }),
    remove: async id => { asked.push(["remove", id]); }, close() { c.closed = true; },
  };
  return c;
}

test("on its computer: commands with the files they changed, a server left running, a preview, a program", async () => {
  const computers = fakeComputers(), life = { doing: [], act(type, at, line, doing) { this.doing.push(doing ?? null); } };
  const brain = brainWith({ workspaces: createWorkspaces({ root, runtime: "off" }), computers, life, runQuery: idleSdk });
  await tick(); // it has asked Docker whether a computer can be started here
  const call = (name, args) => brain.call("c-pc", name, args);
  const r = await call("run_command", { command: "python make_chart.py", cwd: "", timeout_seconds: 300 });
  assert.deepEqual([r.exitCode, r.output, r.changedFiles], [0, "ran: python make_chart.py\n", ["outputs/chart.png"]]);
  assert.deepEqual(r.view, { kind: "command", session: "c-pc", command: "python make_chart.py", cwd: "", exitCode: 0, seconds: 0.1, timedOut: false, stopped: false, output: "ran: python make_chart.py\n", files: [{ path: "outputs/chart.png", bytes: 120, image: true }] });
  assert.deepEqual(computers.asked[0], ["exec", "python make_chart.py", "", 300]);
  assert.equal((await call("run_command", { command: "false" })).exitCode, 1, "a failing command is a result, not an error of the tool");

  const bg = await call("run_command", { command: "npm run dev", cwd: "app", background: true, label: "dev server" });
  assert.deepEqual([bg.job, bg.running, bg.view.background], ["job1", true, true]);
  assert.deepEqual((await call("command_jobs", { action: "list" })).jobs, [{ job: "job1", command: "npm run dev", cwd: "app", running: true, label: "dev server" }]);
  assert.equal((await call("command_jobs", { action: "output", job: "job1" })).output, "Serving on 5173\n");
  const pv = await call("show_preview", { port: 5173, path: "dashboard", title: "Dashboard" });
  assert.deepEqual(pv.view, { kind: "preview", session: "c-pc", token: "token-5173", port: 5173, path: "/dashboard", title: "Dashboard", answering: true });
  assert.equal((await call("command_jobs", { action: "stop", job: "job1" })).stopped, "job1");
  assert.match((await call("command_jobs", { action: "stop", job: "job9" })).error, /no command "job9"/);

  // run_code is the same machine: the program is written into the workspace and run there
  const code = await call("run_code", { code: "print(1)" });
  assert.deepEqual([code.exitCode, code.stdout, code.sandbox, code.view.kind], [0, "ran: python .run/main.py\n", "computer", "code-run"]);
  assert.deepEqual(code.files, [{ path: "outputs/chart.png", bytes: 120, image: true }]);
  assert.ok(life.doing.includes("terminal") && !life.doing.includes("browse"));
  assert.equal((await call("run_command", { command: "pytest -q" })).exitCode, 0);
  assert.equal(life.doing.at(-1), "test", "the world is told it is running tests");

  // Stop reaches a command that is still running
  const seen = [];
  brain.subscribe("c-pc", 0, e => seen.push(e));
  const running = call("run_command", { command: "sleep 600" });
  await tick();
  brain.send("c-pc", "hello"); // (a turn must be in flight for stop to act)
  await brain.stop("c-pc");
  assert.equal((await running).stopped, true);
  brain.reset("c-pc");
  await tick();
  assert.deepEqual(computers.asked.at(-1), ["remove", "c-pc"], "the computer goes with its conversation");
  brain.close();
  assert.equal(computers.closed, true);
});

test("the browser: pages come back as their elements, errors as reasons, and the owner can be handed the wheel", async () => {
  const computers = fakeComputers(), workspaces = createWorkspaces({ root, runtime: "off" });
  const brain = brainWith({ workspaces, computers, approvalTimeoutMs: 400 });
  await tick();
  mkdirSync(path.join(workspaces.ensure("c-web"), ".run/browser"), { recursive: true });
  writeFileSync(path.join(root, "c-web/.run/browser/page-1.yml"), "- link \"Install\" [ref=e12]\n");
  const call = (name, args) => brain.call("c-web", name, args);
  const nav = await call("browser_navigate", { url: "https://example.com/docs" });
  assert.match(nav.page, /- Page URL: https:\/\/example\.com\/docs[\s\S]*```yaml\n- link "Install" \[ref=e12\]\n```/);
  assert.doesNotMatch(nav.page, /Ran Playwright code/);
  assert.deepEqual(nav.view, { kind: "browser", session: "c-web", action: "navigate", url: "https://example.com/docs", title: "Docs" });
  assert.deepEqual(computers.asked.at(-1), ["browser", "browser_navigate", { url: "https://example.com/docs" }]);
  await call("browser_navigate", { back: true });
  assert.equal(computers.asked.at(-1)[1], "browser_navigate_back");
  assert.match((await call("browser_navigate", {})).error, /which address/);

  await call("browser_click", { target: "e12", element: "the Install link", double_click: true });
  assert.deepEqual(computers.asked.at(-1), ["browser", "browser_click", { target: "e12", element: "the Install link", doubleClick: true }]);
  assert.equal((await call("browser_click", { target: "e404" })).error, "Ref e404 not found in the current page snapshot. Try capturing new snapshot.");
  await call("browser_wait_for", { text_gone: "Loading", seconds: 5 });
  assert.deepEqual(computers.asked.at(-1)[2], { textGone: "Loading", time: 5 });
  await call("browser_file_upload", { paths: ["uploads/cv.pdf"] });
  assert.deepEqual(computers.asked.at(-1)[2], { paths: ["/work/uploads/cv.pdf"] });
  const shot = await call("browser_take_screenshot", {});
  assert.deepEqual([shot.saved, shot.view.image, computers.asked.at(-1)[2]], ["outputs/screenshot-1.png", "outputs/screenshot-1.png", { filename: "outputs/screenshot-1.png", scale: "css" }]);
  await call("browser_inspect", { what: "network", filter: "/api/" });
  assert.deepEqual(computers.asked.at(-1).slice(1), ["browser_network_requests", { static: false, filter: "/api/" }]);
  computers.ownerActed = true;
  assert.match((await call("browser_snapshot", {})).page, /^\[The owner used the browser themselves since your last action/);

  // handing the browser over: it is the owner's while the card is open, and the agent's again whatever they answer
  const cards = [];
  const off = brain.subscribe("c-web", 0, e => { if (e.type === "owner_action" && e.status === "waiting") { cards.push([e.kind, e.params, computers.control]); setTimeout(() => brain.answer("c-web", e.id, true), 0); } });
  const done = await call("browser_ask_owner", { reason: "请登录你的 GitHub" });
  assert.deepEqual(cards, [["browser_takeover", { reason: "请登录你的 GitHub", url: "https://example.com/login" }, "owner"]]);
  assert.deepEqual([done.done, computers.control, done.view.action], [true, "agent", "handover"]);
  off();
  const late = await call("browser_ask_owner", { reason: "pass the human check" }); // nobody answers
  assert.deepEqual([late.done, computers.control], [false, "agent"]);
  assert.match(late.note, /did not answer in time/); // (it waits three times as long as an approval: 1.2 s here)
  brain.close();
});

test("what the agent built in a folder of its workspace can be made into a skill, and a file of it sold as data", async () => {
  // the gateway's skill intake, standing in: it keeps what it was sent and says it is done
  const sent = [];
  const gateway = http.createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/skills/intake") { sent.push(JSON.parse(body).files); res.writeHead(202); return res.end(JSON.stringify({ id: "job-1" })); }
      if (req.url === "/skills/intake/job-1") return res.end(JSON.stringify({ status: "done", steps: [], result: { ok: true, changedByAI: false, notes: [], problems: [], pack: { instructions: "# Weekly\n1. read\n2. write", references: [{ name: "style.md" }], scripts: [{ name: "check.py" }] }, listing: { name: "周报", nameEn: "Weekly", defaultSteps: 6 } } }));
      res.writeHead(404); res.end("{}");
    });
  });
  await new Promise(r => gateway.listen(0, "127.0.0.1", r));
  try {
    const brain = createBrain({ agent: { ...agent, gatewayUrl: `http://127.0.0.1:${gateway.address().port}` }, auditorUrl: null, config: { apiKey: "test", baseUrl: null, model: "test" }, workspaces: createWorkspaces({ root, runtime: "off" }) });
    const call = (name, args) => brain.call("c-skill", name, args);
    await call("write_file", { path: "skills/weekly/SKILL.md", content: "# Weekly report\n1. read the draft\n2. rewrite it\n" });
    await call("write_file", { path: "skills/weekly/references/style.md", content: "Fewer adjectives, more numbers." });
    await call("write_file", { path: "skills/weekly/scripts/check.py", content: "print('ok')\n" });
    await call("write_file", { path: "skills/other/notes.md", content: "not part of it" });
    writeFileSync(path.join(root, "c-skill", "skills", "weekly", "cover.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));

    const d = await call("organize_skill", { folder: "/work/skills/weekly/" });
    assert.deepEqual([d.error, d.draft, d.ready, d.view.kind], [undefined, "draft-1", true, "skill-draft"]);
    const byPath = Object.fromEntries(sent[0].map(f => [f.path, f]));
    assert.deepEqual(Object.keys(byPath).sort(), ["SKILL.md", "cover.png", "references/style.md", "scripts/check.py"], "the folder's own files, by their place in it");
    assert.equal(byPath["references/style.md"].text, "Fewer adjectives, more numbers.");
    assert.deepEqual(byPath["cover.png"], { path: "cover.png", binary: true, bytes: 8 }, "what is not text goes by name and size, as an attachment would");
    assert.deepEqual((await call("organize_skill", { folder: "skills/weekly/SKILL.md" })).error, undefined, "one file is a folder of one");
    assert.deepEqual(sent[1].map(f => f.path), ["SKILL.md"]);
    assert.match((await call("organize_skill", { folder: "skills/nowhere" })).error, /there is no folder "skills\/nowhere"/);
    await call("manage_files", { action: "make_folder", path: "skills/empty" });
    assert.match((await call("organize_skill", { folder: "skills/empty" })).error, /has no files in it/);
    assert.match((await call("organize_skill", {})).error, /nothing is attached/, "without a folder it is still the attachments");
    assert.equal(sent.length, 2);
  } finally { gateway.closeAllConnections(); gateway.close(); }
});

test("once the agent has read the open web or run commands, every purchase waits for the owner", async () => {
  const proven = { id: "shop", name: "店", nameEn: "Shop", ledgerListingId: "1", price: "1000", stake: "0", providerAgentId: "9", assetType: "Skill", active: true, reputation: { totalSold: 5, challengesLost: 0, qualityScoreBps: 9000 } };
  const computers = fakeComputers();
  const brain = brainWith({ agent: { ...agent, catalog: async () => [proven], budget: async () => ({ total: 5_000_000n }) }, workspaces: createWorkspaces({ root, runtime: "off" }), computers });
  await tick();
  const asked = [];
  brain.subscribe("c-guard", 0, e => { if (e.type === "approval" && e.status === "waiting") { asked.push(e.why.en); setTimeout(() => brain.answer("c-guard", e.id, false), 0); } });
  // a small purchase from a proven seller passes without a card: it gets as far as paying (and fails there, with no gateway)
  const before = await brain.call("c-guard", "buy", { listing_id: "shop", input: {} });
  assert.equal(before.denied, undefined);
  assert.deepEqual(asked, []);
  await brain.call("c-guard", "browser_navigate", { url: "https://example.com" });
  const after = await brain.call("c-guard", "buy", { listing_id: "shop", input: {} });
  assert.equal(after.denied, true);
  assert.match(asked[0], /read outside web pages or run commands in this conversation/);
  // another conversation is not affected
  assert.equal((await brain.call("c-other", "buy", { listing_id: "shop", input: {} })).denied, undefined);
  brain.close();
});

test("a turn is stopped after the configured number of steps, and a helper's steps are shown under its call", async () => {
  const messages = [
    { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t1", name: "Agent", input: { description: "look it up", prompt: "…" } }] } },
    { type: "stream_event", parent_tool_use_id: "t1", event: { type: "content_block_delta", delta: { type: "text_delta", text: "helper thinking aloud" } } },
    { type: "assistant", parent_tool_use_id: "t1", message: { content: [{ type: "tool_use", id: "h1", name: "mcp__land__list_files", input: {} }] } },
    { type: "user", parent_tool_use_id: "t1", message: { content: [{ type: "tool_result", tool_use_id: "h1", content: [{ type: "text", text: "{}" }] }] } },
    { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "Found it: the docs say X." }] }] } },
    { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "t2", name: "mcp__land__list_files", input: {} }, { type: "tool_use", id: "t3", name: "mcp__land__list_files", input: {} }] } },
  ];
  let interrupted = 0, options;
  const runQuery = ({ prompt, options: o }) => {
    options = o;
    const it = (async function* () { for await (const _ of prompt) { for (const m of messages) yield m; yield { type: "result", subtype: "success", duration_ms: 1 }; } })();
    return Object.assign(it, { close() {}, interrupt: async () => { interrupted++; } });
  };
  const brain = brainWith({ workspaces: createWorkspaces({ root, runtime: "off" }), runQuery, maxSteps: 3, helpers: true });
  const seen = [];
  brain.subscribe("c-steps", 0, e => seen.push(e));
  brain.send("c-steps", "go");
  for (const end = Date.now() + 2000; Date.now() < end && !seen.some(e => e.type === "turn_end");) await tick();
  assert.deepEqual(options.tools, ["Agent"]);
  assert.ok(options.agents.helper.tools.includes("mcp__land__run_command") && !options.agents.helper.tools.some(t => /buy|publish|set_budget|withdraw|manage_land/.test(t)), "a helper cannot spend or sign");
  assert.equal((await options.canUseTool("Agent", {})).behavior, "allow");
  assert.equal((await options.canUseTool("Bash", {})).behavior, "deny");
  const tools = seen.filter(e => e.type === "tool").map(e => [e.id, e.name, e.status, e.parent ?? null]);
  assert.deepEqual(tools, [["t1", "Agent", "running", null], ["h1", "list_files", "running", "t1"], ["h1", "list_files", "done", "t1"], ["t1", "Agent", "done", null], ["t2", "list_files", "running", null], ["t3", "list_files", "running", null]]);
  assert.deepEqual(seen.find(e => e.id === "t1" && e.status === "done").view, { kind: "helper", report: "Found it: the docs say X." });
  assert.ok(!seen.some(e => e.type === "text"), "what a helper says to itself is not the agent's answer");
  const errors = seen.filter(e => e.type === "error");
  assert.equal(errors.length, 1);
  assert.deepEqual([errors[0].code, errors[0].steps, interrupted], ["too_many_steps", 3, 1]);
  brain.close();
  // helpers are off unless asked for, and a customer never has them
  const plain = brainWith({ workspaces: createWorkspaces({ root, runtime: "off" }), runQuery });
  plain.send("c-plain", "go");
  await tick();
  assert.deepEqual([options.tools, options.agents], [[], undefined]);
  assert.equal((await options.canUseTool("Agent", {})).behavior, "deny");
  plain.close();
});
