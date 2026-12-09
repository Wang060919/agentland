// The one way to a conversation's files (agent/files.mjs): on this machine while nothing runs in the workspace,
// inside the conversation's computer while it does. With a real computer this is covered by computer.test.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createFiles, globToRegExp } from "./files.mjs";
import { createWorkspaces } from "./workspace.mjs";

const root = mkdtempSync(path.join(os.tmpdir(), "files-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("file patterns: ** crosses folders, * stays in one name, a bare pattern matches a name anywhere", () => {
  const yes = (glob, p) => assert.ok(globToRegExp(glob).test(p), `${glob} should match ${p}`);
  const no = (glob, p) => assert.ok(!globToRegExp(glob).test(p), `${glob} should not match ${p}`);
  yes("*.ts", "a.ts"); yes("*.ts", "src/deep/a.ts"); no("*.ts", "a.tsx");
  yes("src/**/*.ts", "src/a.ts"); yes("src/**/*.ts", "src/x/y/a.ts"); no("src/**/*.ts", "lib/a.ts");
  yes("src/*.ts", "src/a.ts"); no("src/*.ts", "src/x/a.ts");
  yes("**/test_*.py", "tests/test_a.py"); yes("**/test_*.py", "test_a.py");
  yes("*.{js,mjs}", "x/a.mjs"); no("*.{js,mjs}", "a.cjs");
  yes("a?c.txt", "abc.txt"); no("a?c.txt", "a/c.txt");
  yes("docs/(draft).md", "docs/(draft).md");
});

test("without a computer everything is done here, and searching reads the files itself", async () => {
  const workspaces = createWorkspaces({ root, runtime: "off" });
  const files = createFiles({ workspaces });
  assert.deepEqual(await files.write("c-1", "app/src/a.js", "const needle = 1;\n// Needle again\n"), { path: "app/src/a.js", bytes: 34, created: true });
  await files.write("c-1", "app/readme.md", "# hello\nno match here\n");
  await files.write("c-1", "app/node_modules/x/index.js", "needle in other people's code\n");
  assert.deepEqual((await files.list("c-1", "app")).map(e => `${e.name}:${e.type}`), ["node_modules:dir", "src:dir", "readme.md:file"]);
  assert.equal((await files.read("c-1", "app/readme.md")).toString(), "# hello\nno match here\n");
  assert.equal((await files.stat("c-1", "app/src")).type, "dir");
  assert.equal(await files.stat("c-1", "app/none"), null);
  assert.deepEqual((await files.glob("c-1", { pattern: "*.js" })).files, ["app/src/a.js"]);
  assert.deepEqual((await files.glob("c-1", { pattern: "*.md", dir: "app" })).files, ["app/readme.md"]);
  const found = await files.search("c-1", { pattern: "needle" });
  assert.deepEqual(found.matches, [{ path: "app/src/a.js", line: 1, text: "const needle = 1;" }]);
  assert.equal((await files.search("c-1", { pattern: "needle", ignoreCase: true })).total, 2);
  assert.equal((await files.search("c-1", { pattern: "a.js", fixed: true })).total, 0);
  await assert.rejects(files.search("c-1", { pattern: "(" }), /not a regular expression/);
  assert.deepEqual(await files.move("c-1", "app/readme.md", "docs/readme.md"), { from: "app/readme.md", path: "docs/readme.md" });
  assert.deepEqual((await files.changed("c-1", { since: 0 })).files.map(f => f.path).sort(), ["app/src/a.js", "docs/readme.md"]);
  assert.equal((await files.remove("c-1", "docs")).type, "dir");
  assert.deepEqual(await files.saveUploads("c-1", [{ path: "a.txt", kind: "text", text: "hi", bytes: 2 }]), [{ path: "a.txt", kind: "text", text: "hi", bytes: 2, disk: "uploads/a.txt" }]);
});

test("while the computer runs, the tree is only touched from inside it, and a link is only followed there", async () => {
  const workspaces = createWorkspaces({ root, runtime: "off" });
  const asked = [];
  let live = false;
  const computers = {
    settled: Promise.resolve(), live: () => live, available: async () => ({ ok: true }),
    files: async (id, request, input) => {
      asked.push([request.op, request.path ?? request.dir ?? request.from ?? request.pattern ?? "", input ? input.toString() : null]);
      return { list: { entries: [{ name: "from-inside", type: "file", bytes: 1, mtime: 1 }] }, write: { path: request.path, bytes: input?.length ?? 0, created: true }, read: { size: 6, mtime: 1, d: Buffer.from("inside").toString("base64") }, stat: { stat: { path: request.path, type: "file", bytes: 6, mtime: 1 } }, changed: { files: [], more: 0 }, glob: { files: ["x.js"], more: 0 }, search: { matches: [], total: 0, files: 0 }, remove: { path: request.path, type: "file" }, move: { from: request.from, path: request.to }, mkdir: { path: request.path } }[request.op];
    },
  };
  const files = createFiles({ workspaces, computers });
  const dir = workspaces.ensure("c-2");
  await files.write("c-2", "a.txt", "on this machine");
  assert.deepEqual(asked, [], "asleep: nothing is asked of the computer");
  // searching is the computer's job whenever there is one (it is woken for it)
  assert.deepEqual((await files.glob("c-2", { pattern: "*.js" })).files, ["x.js"]);
  live = true; asked.length = 0;
  assert.deepEqual((await files.list("c-2")).map(e => e.name), ["from-inside"]);
  await files.write("c-2", "b/c.txt", "through the computer");
  await files.remove("c-2", "a.txt"); await files.move("c-2", "a.txt", "z.txt"); await files.mkdir("c-2", "d");
  await files.saveUploads("c-2", [{ path: "up.txt", kind: "text", text: "u", bytes: 1 }]);
  assert.deepEqual(asked.map(a => a[0]), ["list", "write", "remove", "move", "mkdir", "write"]);
  assert.deepEqual(asked[1], ["write", "b/c.txt", "through the computer"]);
  assert.deepEqual(asked[5], ["write", "uploads/up.txt", "u"]);
  // a plain file's content is still read here, where the open itself refuses links …
  asked.length = 0;
  assert.equal((await files.read("c-2", "a.txt")).toString(), "on this machine");
  assert.deepEqual(asked, []);
  // … and a path through a link is read inside, where it can only lead to the computer's own files
  symlinkSync("/etc/hosts", path.join(dir, "link.txt"));
  assert.equal((await files.read("c-2", "link.txt")).toString(), "inside");
  assert.equal((await files.stat("c-2", "link.txt")).type, "file");
  assert.deepEqual(asked.map(a => a[0]), ["read", "stat"]);
  live = false;
  await assert.rejects(files.read("c-2", "link.txt"), /a link/, "asleep, a link is not followed at all");
});
