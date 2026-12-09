// A conversation's workspace: uploads kept on disk, code run in the sandbox, and nothing the code leaves behind
// (a symbolic or hard link) able to reach a file outside the workspace when the service reads or writes there.
import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { detectRuntimes, hasDockerImage } from "../exchange/compute/sandbox.mjs";
import { PYTHON_IMAGE, kindOf, createWorkspaces } from "./workspace.mjs";

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000", "hex");
const root = mkdtempSync(path.join(os.tmpdir(), "ws-"));
const outside = mkdtempSync(path.join(os.tmpdir(), "ws-outside-"));
after(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });

test("uploads are kept on disk and come back after a restart, with what kind of file each is", () => {
  const ws = createWorkspaces({ root, runtime: "off" });
  const saved = ws.saveUploads("c-1", [
    { path: "notes/a.md", kind: "text", text: "# 你好", bytes: 8 },
    { path: "photo.png", kind: "image", base64: PNG.toString("base64"), bytes: PNG.length },
    { path: "report.pdf", kind: "document", base64: Buffer.from("%PDF-1.4\0binary").toString("base64"), bytes: 15 },
    { path: "old.bin", kind: "binary", bytes: 99 }, // a name and a size only: nothing to keep
  ]);
  assert.deepEqual(saved.map(f => f.disk ?? null), ["uploads/notes/a.md", "uploads/photo.png", "uploads/report.pdf", null]);
  const again = createWorkspaces({ root, runtime: "off" }).uploads("c-1").sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(again.map(f => [f.path, f.kind, f.bytes]), [["notes/a.md", "text", 8], ["photo.png", "image", PNG.length], ["report.pdf", "document", 15]]);
  assert.equal(ws.read("c-1", "uploads/notes/a.md").toString(), "# 你好");
  assert.equal(kindOf("fake.png", Buffer.from("not really a png")), "text", "a renamed file is not taken for a picture");
  assert.throws(() => ws.read("c-1", "../c-2/uploads/x"), /no file/);
  assert.throws(() => ws.read("../escape", "x"), /bad conversation id/);
});

test("links the code leaves behind lead nowhere: not read, not listed, not written through", () => {
  const ws = createWorkspaces({ root, runtime: "off" });
  const dir = ws.ensure("c-links");
  const secret = path.join(outside, "secret.txt");
  writeFileSync(secret, "the owner's private key");
  symlinkSync(secret, path.join(dir, "outputs/leak.txt"));
  linkSync(secret, path.join(dir, "outputs/hard.txt"));
  symlinkSync(outside, path.join(dir, "outputs/elsewhere"));
  assert.throws(() => ws.read("c-links", "outputs/leak.txt"), /a link/);
  assert.throws(() => ws.read("c-links", "outputs/hard.txt"), /not a plain file/);
  assert.throws(() => ws.read("c-links", "outputs/elsewhere/secret.txt"), /a link/);
  assert.deepEqual(ws.list("c-links").map(f => f.path), [], "links are not listed");

  // a planted link where an upload goes is replaced, and what it pointed at is left alone
  symlinkSync(secret, path.join(dir, "uploads/a.txt"));
  mkdirSync(path.join(outside, "dir"));
  symlinkSync(path.join(outside, "dir"), path.join(dir, "uploads/sub"));
  linkSync(secret, path.join(dir, "uploads/b.txt"));
  ws.saveUploads("c-links", [{ path: "a.txt", kind: "text", text: "new" }, { path: "sub/c.txt", kind: "text", text: "new" }, { path: "b.txt", kind: "text", text: "new" }]);
  assert.equal(readFileSync(secret, "utf8"), "the owner's private key");
  assert.equal(existsSync(path.join(outside, "dir/c.txt")), false);
  assert.equal(ws.read("c-links", "uploads/sub/c.txt").toString(), "new");
  assert.equal(ws.read("c-links", "uploads/b.txt").toString(), "new");

  ws.remove("c-links");
  assert.equal(existsSync(dir), false);
  assert.equal(readFileSync(secret, "utf8"), "the owner's private key", "removing a workspace does not follow its links");
});

test("a file's content is opened so that no link is followed; the tree is listed, made, moved and removed", () => {
  const ws = createWorkspaces({ root, runtime: "off" });
  const dir = ws.ensure("c-tree");
  const secret = path.join(outside, "tree-secret.txt");
  writeFileSync(secret, "not yours");
  assert.deepEqual(ws.write("c-tree", "app/src/main.py", "print(1)\n"), { path: "app/src/main.py", bytes: 9, created: true });
  assert.equal(ws.write("c-tree", "app/src/main.py", "print(22)\n").created, false);
  assert.deepEqual(ws.entries("c-tree").map(e => `${e.name}:${e.type}`), ["app:dir", "outputs:dir", "uploads:dir"], "the runner's own folders are not shown");
  assert.deepEqual((({ mtime, ...st }) => st)(ws.stat("c-tree", "app/src/main.py")), { path: "app/src/main.py", type: "file", bytes: 10 });
  assert.equal(ws.stat("c-tree", "app").type, "dir");
  assert.equal(ws.stat("c-tree", "nope.txt"), null);
  assert.equal(ws.tail("c-tree", "app/src/main.py", 4).toString(), "22)\n");
  assert.deepEqual((({ buf, size }) => [buf.toString(), size])(ws.readPart("c-tree", "app/src/main.py", { offset: 6, length: 2 })), ["22", 10]);
  assert.throws(() => ws.read("c-tree", "app"), /is a folder/);
  assert.throws(() => ws.put("c-tree", "nowhere/x.txt", "x"), e => e.folder === true, "put does not make folders");

  // links a program planted: nothing is read, written or listed through them
  symlinkSync(outside, path.join(dir, "app/out"));
  symlinkSync(secret, path.join(dir, "app/key.txt"));
  for (const go of [() => ws.put("c-tree", "app/out/planted.txt", "x"), () => ws.put("c-tree", "app/key.txt", "x"), () => ws.stat("c-tree", "app/key.txt"), () => ws.entries("c-tree", "app/out"), () => ws.tail("c-tree", "app/out/tree-secret.txt"), () => ws.write("c-tree", "app/out/deep/x.txt", "x")]) assert.throws(go, /a link/);
  assert.equal(existsSync(path.join(outside, "planted.txt")), false);
  assert.equal(existsSync(path.join(outside, "deep")), false);
  assert.equal(readFileSync(secret, "utf8"), "not yours");
  assert.equal(ws.entries("c-tree", "app").find(e => e.name === "out").type, "link");
  assert.throws(() => ws.write("c-tree", "app/src", "x"), /is a folder/, "a folder is not replaced by a file");

  // moving and removing
  assert.deepEqual(ws.movePath("c-tree", "app/src/main.py", "app/lib/run.py"), { from: "app/src/main.py", path: "app/lib/run.py" });
  ws.write("c-tree", "app/a.txt", "a");
  assert.throws(() => ws.movePath("c-tree", "app/a.txt", "app/lib/run.py"), /already there/);
  assert.throws(() => ws.movePath("c-tree", "app/missing.txt", "app/b.txt"), /no file/);
  assert.deepEqual(ws.removePath("c-tree", "app/out"), { path: "app/out", type: "file" }, "the link goes, not what it points at");
  assert.equal(existsSync(outside), true);
  assert.equal(ws.removePath("c-tree", "app").type, "dir");
  assert.deepEqual(ws.entries("c-tree").map(e => e.name), ["outputs", "uploads"]);
  assert.throws(() => ws.removePath("c-tree", ""), /which file or folder/);
  assert.throws(() => ws.removePath("c-tree", "gone.txt"), /no file/);

  // other people's code is not counted among "the files"
  ws.write("c-tree", "site/node_modules/pkg/index.js", "x");
  ws.write("c-tree", "site/index.html", "<p>hi</p>");
  assert.deepEqual(ws.list("c-tree").map(f => f.path), ["site/index.html"]);
  assert.deepEqual(ws.changedSince("c-tree", Date.now() - 60_000).map(f => f.path), ["site/index.html"]);
  assert.deepEqual(ws.changedSince("c-tree", Date.now() + 60_000), []);
});

const runtimes = detectRuntimes().map(r => r.id);
test("code runs in the workspace: it reads uploads, its outputs are listed, files stay between runs", { skip: !runtimes.length && "no sandbox on this machine" }, async () => {
  const ws = createWorkspaces({ root });
  ws.saveUploads("c-run", [{ path: "sales.csv", kind: "text", text: "region,amount\nEast,120\nSouth,80\n" }]);
  const r = await ws.run("c-run", { code: "import csv\nrows = list(csv.DictReader(open('uploads/sales.csv')))\ntotal = sum(int(r['amount']) for r in rows)\nopen('outputs/total.txt', 'w').write(str(total))\nprint('total', total)" });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /total 200/);
  assert.deepEqual(r.files.map(f => f.path), ["outputs/total.txt"]);
  const second = await ws.run("c-run", { language: "shell", code: "cat outputs/total.txt; echo; ls -a" });
  assert.equal(second.exitCode, 0, second.stderr);
  assert.match(second.stdout, /^200/);
  assert.deepEqual(second.files, [], "nothing new was written");
  assert.deepEqual(ws.list("c-run").map(f => f.path).sort(), ["outputs/total.txt", "uploads/sales.csv"]);
  const failed = await ws.run("c-run", { code: "raise SystemExit(3)" });
  assert.equal(failed.exitCode, 3);
  await assert.rejects(ws.run("c-run", { language: "ruby", code: "puts 1" }), /language must be/);
});

test("the sandbox has no network and cannot read this machine's files", { skip: !runtimes.length && "no sandbox on this machine" }, async () => {
  const ws = createWorkspaces({ root });
  const r = await ws.run("c-shut", { code: "import socket\ntry:\n  socket.create_connection(('1.1.1.1', 80), 3)\n  print('NET OPEN')\nexcept OSError as e:\n  print('no network:', type(e).__name__)", timeoutSeconds: 20 });
  assert.match(r.stdout, /no network/, r.stdout + r.stderr);
  const secret = path.join(outside, "host-secret.txt");
  writeFileSync(secret, "do not read");
  const peek = await ws.run("c-shut", { code: `try:\n  print(open(${JSON.stringify(secret)}).read())\nexcept OSError as e:\n  print('blocked:', type(e).__name__)` });
  assert.doesNotMatch(peek.stdout, /do not read/);
});

test("on a Mac without Docker, the kernel sandbox keeps the code inside the workspace", { skip: !runtimes.includes("seatbelt") && "not a Mac" }, async () => {
  const ws = createWorkspaces({ root, runtime: "seatbelt" });
  const home = os.homedir();
  const r = await ws.run("c-seatbelt", { code: `import os\ntry:\n  print(os.listdir(${JSON.stringify(home)})[:1])\nexcept OSError as e:\n  print('home blocked:', type(e).__name__)\nopen('outputs/ok.txt', 'w').write('fine')\ntry:\n  open(${JSON.stringify(path.join(outside, "written-by-code.txt"))}, 'w').write('x')\nexcept OSError as e:\n  print('write blocked:', type(e).__name__)` });
  assert.match(r.stdout, /home blocked/, r.stdout + r.stderr);
  assert.match(r.stdout, /write blocked/);
  assert.equal(existsSync(path.join(outside, "written-by-code.txt")), false);
  assert.deepEqual(r.files.map(f => f.path), ["outputs/ok.txt"]);
});

test("with the workspace image: pandas, a chart with Chinese labels, and the document libraries", { skip: !(runtimes.includes("docker") && hasDockerImage(PYTHON_IMAGE)) && `needs Docker and ${PYTHON_IMAGE} (npm run agent:images)` }, async () => {
  const ws = createWorkspaces({ root, runtime: "docker" });
  ws.saveUploads("c-data", [{ path: "sales.csv", kind: "text", text: "地区,金额\n华东,120\n华南,80\n" }]);
  const r = await ws.run("c-data", { code: [
    "import pandas as pd, matplotlib.pyplot as plt, pypdf, docx, openpyxl",
    "df = pd.read_csv('uploads/sales.csv')",
    "print(df['金额'].sum())",
    "df.plot.bar(x='地区', y='金额', title='各地区销售额')",
    "plt.savefig('outputs/chart.png')",
  ].join("\n"), timeoutSeconds: 120 });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /^200/);
  assert.match(r.python, /pandas/);
  assert.deepEqual(r.files.map(f => [f.path, !!f.image]), [["outputs/chart.png", true]]);
  assert.doesNotMatch(r.stderr, /Glyph .* missing/, "Chinese labels have a font");
  assert.equal(kindOf("chart.png", ws.read("c-data", "outputs/chart.png")), "image");
});
