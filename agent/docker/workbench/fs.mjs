// Inside the agent's computer: the workspace's files, for the agent service (agent/files.mjs).
//
// While this computer runs, a program in it can swap a folder of the workspace for a link at any moment. If the
// service followed such a link on its own machine it would be reading or writing that machine's files. Here the
// same link only leads to this computer's files, which whatever runs here could reach anyway. So the service does
// what touches the tree from inside: listing, making, moving, removing, writing, searching.
//
//   node fs.mjs '<request as JSON>'      what to write comes in on stdin
//   → one JSON object on stdout; { error, code } and exit status 3 when it could not be done
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = "/work";
const HIDDEN = new Set(["tmp", ".run"]); // the runner's own folders
const HEAVY = new Set(["node_modules", ".git", "__pycache__", ".venv", "venv", ".next", ".cache", ".pytest_cache", ".mypy_cache"]);
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;

const fail = (message, code = "EINVAL") => { throw Object.assign(new Error(message), { code }); };
const clean = p => String(p ?? "").replace(/\\/g, "/").split("/").filter(s => s && s !== "." && s !== "..").join("/");
const at = rel => (rel ? path.join(ROOT, rel) : ROOT);
const up = rel => (path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel));
const typeOf = st => (st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other");

function list({ dir }) {
  const rel = clean(dir), abs = at(rel);
  const here = statSync(abs, { throwIfNoEntry: false });
  if (!here) fail(`there is no folder "${rel}" in the workspace`, "ENOENT");
  if (!here.isDirectory()) fail(`${rel} is not a folder`, "ENOTDIR");
  const entries = [];
  for (const name of readdirSync(abs)) {
    if (!rel && HIDDEN.has(name)) continue;
    const st = lstatSync(path.join(abs, name), { throwIfNoEntry: false });
    if (!st) continue;
    entries.push({ name, type: typeOf(st), bytes: st.isFile() ? st.size : 0, mtime: st.mtimeMs });
    if (entries.length >= 3000) break;
  }
  entries.sort((a, b) => (a.type === "dir" ? 0 : 1) - (b.type === "dir" ? 0 : 1) || a.name.localeCompare(b.name));
  return { entries };
}

function stat({ path: p }) {
  const rel = clean(p), st = statSync(at(rel), { throwIfNoEntry: false });
  return { stat: st ? { path: rel, type: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other", bytes: st.isFile() ? st.size : 0, mtime: st.mtimeMs } : null };
}

function read({ path: p, offset = 0, length = 20_000_000 }) {
  const rel = clean(p), abs = at(rel);
  const st = statSync(abs, { throwIfNoEntry: false });
  if (!st) fail(`no file "${rel}" in this conversation's workspace`, "ENOENT");
  if (st.isDirectory()) fail(`${rel} is a folder`, "EISDIR");
  if (!st.isFile()) fail(`${rel} is not a file`, "EPERM");
  const from = Math.max(0, Math.min(st.size, Math.floor(offset))), buf = Buffer.alloc(Math.max(0, Math.min(st.size - from, Math.floor(length))));
  const fd = openSync(abs, "r");
  try { for (let off = 0; off < buf.length;) { const n = readSync(fd, buf, off, buf.length - off, from + off); if (!n) break; off += n; } } finally { closeSync(fd); }
  return { size: st.size, mtime: st.mtimeMs, d: buf.toString("base64") };
}

function write({ path: p }) {
  const rel = clean(p);
  if (!rel) fail("a file has no name");
  const abs = at(rel), was = statSync(abs, { throwIfNoEntry: false });
  if (was?.isDirectory()) fail(`${rel} is a folder`, "EISDIR");
  const data = readFileSync(0);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, data);
  return { path: rel, bytes: data.length, created: !was };
}

function mkdir({ path: p }) {
  const rel = clean(p);
  mkdirSync(at(rel), { recursive: true });
  return { path: rel };
}

function remove({ path: p }) {
  const rel = clean(p);
  if (!rel) fail("say which file or folder of the workspace to remove");
  const st = lstatSync(at(rel), { throwIfNoEntry: false });
  if (!st) fail(`no file "${rel}" in this conversation's workspace`, "ENOENT");
  rmSync(at(rel), { recursive: true, force: true });
  return { path: rel, type: st.isDirectory() ? "dir" : "file" };
}

function move({ from, to }) {
  const a = clean(from), b = clean(to);
  if (!a || !b) fail("say what to move, and where to");
  if (!lstatSync(at(a), { throwIfNoEntry: false })) fail(`no file "${a}" in this conversation's workspace`, "ENOENT");
  if (lstatSync(at(b), { throwIfNoEntry: false })) fail(`${b} is already there`, "EEXIST");
  mkdirSync(path.dirname(at(b)), { recursive: true });
  renameSync(at(a), at(b));
  return { from: a, path: b };
}

/** Files written since a command started (it left a mark in .run/), or since a time. Newest first. */
function changed({ mark, since = 0, limit = 60 }) {
  let from = Number(since) || 0;
  const markFile = mark ? at(clean(mark)) : null;
  if (markFile) { const st = statSync(markFile, { throwIfNoEntry: false }); if (st) from = st.mtimeMs; rmSync(markFile, { force: true }); }
  const found = [], deadline = Date.now() + 2500;
  let seen = 0, cut = false;
  const visit = (abs, rel, depth) => {
    if (depth > 12 || cut) return;
    let names;
    try { names = readdirSync(abs); } catch { return; }
    for (const name of names) {
      if (++seen > 60_000 || Date.now() > deadline) { cut = true; return; }
      if (!rel && HIDDEN.has(name)) continue;
      const a = path.join(abs, name), r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(a, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (!HEAVY.has(name)) visit(a, r, depth + 1); }
      else if (st.isFile() && st.mtimeMs >= from) found.push({ path: r, bytes: st.size, mtime: st.mtimeMs, ...(IMAGE.test(name) && { image: true }) });
    }
  };
  visit(ROOT, "", 0);
  found.sort((x, y) => y.mtime - x.mtime);
  return { files: found.slice(0, limit).map(({ mtime, ...f }) => f), more: Math.max(0, found.length - limit), ...(cut && { partial: true }) };
}

const rg = (args, cwd) => spawnSync("rg", args, { cwd, encoding: "utf8", maxBuffer: 40_000_000, timeout: 20_000 });
const EXCLUDE = ["-g", "!**/node_modules/**", "-g", "!**/.git/**", "-g", "!/.run/**", "-g", "!/tmp/**"];

/** Files whose path matches a pattern (src/**\/*.ts), the ones changed last first. */
function glob({ pattern, dir, limit = 200 }) {
  const rel = clean(dir);
  if (!existsSync(at(rel))) fail(`there is no folder "${rel}" in the workspace`, "ENOENT");
  const r = rg(["--files", "--hidden", "--no-ignore-vcs", "--sortr", "modified", ...EXCLUDE, ...(pattern ? ["-g", String(pattern)] : []), "--", rel || "."], ROOT);
  if (r.status !== 0 && r.status !== 1) fail((r.stderr || "the search failed").trim().split("\n")[0].slice(0, 300));
  const all = r.stdout.split("\n").filter(Boolean).map(f => f.replace(/^\.\//, ""));
  return { files: all.slice(0, limit), more: Math.max(0, all.length - limit) };
}

/** Lines that match a regular expression (or, with fixed, a piece of text). */
function search({ pattern, dir, glob: only, ignoreCase = false, fixed = false, context = 0, limit = 100 }) {
  if (typeof pattern !== "string" || !pattern) fail("say what to search for");
  const rel = clean(dir);
  if (!existsSync(at(rel))) fail(`there is no file or folder "${rel}" in the workspace`, "ENOENT");
  const ctx = Math.max(0, Math.min(5, Math.floor(Number(context) || 0)));
  const r = rg(["--json", "--hidden", "--max-columns", "400", "--max-filesize", "2M", ...EXCLUDE, ...(only ? ["-g", String(only)] : []), ...(ignoreCase ? ["-i"] : []), ...(fixed ? ["-F"] : []), ...(ctx ? ["-C", String(ctx)] : []), "-e", pattern, "--", rel || "."], ROOT);
  if (r.status !== 0 && r.status !== 1 && !r.stdout) fail((r.stderr || "the search failed").trim().split("\n")[0].slice(0, 300));
  const matches = [];
  let total = 0, files = new Set();
  for (const line of r.stdout.split("\n")) {
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type !== "match" && m.type !== "context") continue;
    const file = String(m.data?.path?.text ?? "").replace(/^\.\//, ""), text = String(m.data?.lines?.text ?? "").replace(/\r?\n$/, "");
    if (m.type === "match") { total++; files.add(file); }
    if (total <= limit) matches.push({ path: file, line: m.data.line_number, text: text.length > 300 ? `${text.slice(0, 300)}…` : text, ...(m.type === "context" && { context: true }) });
  }
  return { matches, total, files: files.size, ...(total > limit && { more: total - limit }) };
}

const OPS = { list, stat, read, write, mkdir, remove, move, changed, glob, search };
try {
  const request = JSON.parse(process.argv[2] ?? "{}");
  const op = OPS[request.op];
  if (!op) fail(`unknown operation: ${request.op}`);
  process.stdout.write(`${JSON.stringify(op(request))}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: String(error?.message || error).split("\n")[0].slice(0, 400), code: error?.code ?? null })}\n`);
  process.exitCode = 3;
}
