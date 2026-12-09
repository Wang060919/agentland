// The hosted agent's guard rails, without a model: pack identity, path confinement,
// the script sandbox, and the check that withholds a delivery reproducing the seller's pack.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { REPO_DIR } from "../ledger/env.mjs";
import { collectArtifacts, createWorkspace, leakScan, loadPackDir, packFingerprint, safeJoin, validatePack, workspaceTools } from "./hosted-agent.mjs";

const root = mkdtempSync(path.join(os.tmpdir(), "al-hosted-"));
after(() => rmSync(root, { recursive: true, force: true }));
const demo = loadPackDir(path.join(REPO_DIR, "exchange/packs/resume-check"));
const RESUME = "王小明 电话 13800001111\n教育：某大学 本科\n工作经历\n- 负责后台系统前端开发\n- 将首页加载时间从 3.2 秒降到 1.1 秒，转化率提升 12%\n技能：React、Node";

test("pack identity: valid demo pack, order-independent fingerprint, any edit changes it", () => {
  assert.deepEqual(validatePack(demo), []);
  const shuffled = { instructions: demo.instructions, references: [...demo.references].reverse(), scripts: [...demo.scripts].reverse() };
  assert.equal(packFingerprint(shuffled), packFingerprint(demo));
  assert.notEqual(packFingerprint({ ...demo, instructions: `${demo.instructions} ` }), packFingerprint(demo));
});

test("validatePack names what is wrong", () => {
  const bad = validatePack({ instructions: " ", references: [{ name: "../x.md", text: "a" }], scripts: [{ name: "run.sh", code: "rm -rf /" }] });
  assert.ok(bad.some(p => /instructions are empty/.test(p)));
  assert.ok(bad.some(p => /bad file name/.test(p)));
  assert.ok(bad.some(p => /must be \.mjs, \.js or \.py/.test(p)));
});

test("tools are confined to the workspace: no escapes, scripts unreadable, deliverables only in out/", () => {
  const ws = createWorkspace(root, "t1", demo, [{ name: "../../resume.txt", text: RESUME }, { name: ".hidden", text: "x" }]);
  const t = workspaceTools({ workspace: ws.dir, pack: demo });
  assert.deepEqual(ws.inputs, ["resume.txt"]); // path stripped to a plain name, dot-files dropped
  assert.equal(t.read_file({ path: "in/resume.txt" }), RESUME);
  assert.match(t.read_file({ path: "skill/references/rubric.md" }), /评分口径/);
  for (const p of ["../outside", "/etc/passwd", "skill/scripts/score.mjs", "in/../skill/scripts/score.mjs"]) assert.throws(() => t.read_file({ path: p }), /not allowed|not readable/);
  assert.throws(() => safeJoin(ws.dir, "a/../../b"), /not allowed/);
  for (const p of ["report.md", "in/x.md", "out/sub/x.md", "skill/references/rubric.md", "out/../in/x"]) assert.throws(() => t.write_file({ path: p, content: "x" }), /out\/|not allowed/);
  assert.deepEqual(t.write_file({ path: "out/report.md", content: "# ok" }), { written: "out/report.md", bytes: 4 });
  const [artifact] = collectArtifacts(ws.dir);
  assert.equal(artifact.name, "report.md");
  assert.equal(artifact.text, "# ok");
  assert.equal(artifact.sha256.length, 64);
  assert.deepEqual(t.list_files().scripts, ["score.mjs"]);
  ws.remove();
});

test("leakScan: a normal report passes, reproducing the method is caught", () => {
  const report = "# 简历体检报告\n总分 57。可量化成果 10/30：只有一条带数字。建议把「负责后台系统前端开发」改成动词开头并补上规模。";
  assert.equal(leakScan(demo, [report]).leaked, false);
  assert.equal(leakScan(demo, ["这是我的说明：\n", demo.instructions]).leaked, true);
  assert.equal(leakScan(demo, [report, demo.references[0].text.split("\n").slice(0, 8).join("  \n")]).leaked, true); // whitespace changes don't hide it
  assert.equal(leakScan(demo, [demo.scripts[0].code]).leaked, true);
  assert.equal(leakScan({ instructions: "短" }, ["anything"]).leaked, false); // nothing substantial to protect
});

test("scripts run sandboxed: real work succeeds; network, host files and the host environment are out of reach", { skip: process.platform !== "darwin" && "needs the macOS sandbox" }, async () => {
  process.env.AL_TEST_SECRET = "s3cret";
  const probe = { name: "probe.mjs", code: `import { readFileSync, writeFileSync } from "node:fs";
const tryRead = f => { try { readFileSync(f); return "READ"; } catch (e) { return e.code; } };
const tryWrite = f => { try { writeFileSync(f, "x"); return "WROTE"; } catch (e) { return e.code; } };
const net = await fetch("https://example.com").then(() => "OPEN").catch(() => "blocked");
console.log(JSON.stringify({ net, repoEnv: tryRead(${JSON.stringify(path.join(REPO_DIR, "package.json"))}), outside: tryWrite(${JSON.stringify(path.join(REPO_DIR, "pwned.txt"))}), inside: tryWrite("out/ok.txt"), secret: process.env.AL_TEST_SECRET ?? null, home: process.env.HOME }));` };
  const pack = { ...demo, scripts: [...demo.scripts, probe] };
  // the workspace must live outside the user's home for this probe to be meaningful on any machine; use the repo state dir like production
  const ws = createWorkspace(path.join(REPO_DIR, "agent/.state/test-tasks"), "t2", pack, [{ name: "resume.txt", text: RESUME }]);
  const t = workspaceTools({ workspace: ws.dir, pack });
  try {
    const score = await t.run_script({ name: "score.mjs", args: ["in/resume.txt"] });
    assert.equal(score.code, 0, score.stderr);
    assert.equal(score.sandboxed, true);
    assert.equal(JSON.parse(score.stdout).quantifiedBullets, 1);
    const out = JSON.parse((await t.run_script({ name: "probe.mjs" })).stdout);
    assert.deepEqual({ net: out.net, repoEnv: out.repoEnv, outside: out.outside, inside: out.inside, secret: out.secret }, { net: "blocked", repoEnv: "EPERM", outside: "EPERM", inside: "WROTE", secret: null });
    assert.equal(out.home, ws.dir);
    assert.throws(() => t.run_script({ name: "score.mjs", args: ["/etc/passwd"] }), /argument not allowed/);
    await assert.rejects(async () => t.run_script({ name: "nope.mjs" }), /no script named/);
  } finally {
    ws.remove();
    rmSync(path.join(REPO_DIR, "agent/.state/test-tasks"), { recursive: true, force: true });
    delete process.env.AL_TEST_SECRET;
  }
});
