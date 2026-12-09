// The four modules only depend on each other in the allowed direction (docs/MODULES.md):
//   exchange/  (1 底层交易)      uses nothing above it
//   agent/     (2 Agent)         may use exchange/, not the web or stack/
//   web/src/shell/               the shared site frame: uses no module's pages
//   web/src/market/ (3) and web/src/world/ (4) do not import each other; both may use web/src/agent/ and shell/
//   cloud/     (5 推理云)        stands alone: the exchange reaches it over HTTP, through a client stack/ hands it
//   world/     (4 的服务端)      the open world's accounts and presence: may use exchange/ (the land registry), nothing else
//   stack/                        wires everything together and may use all of it
// Tests may reach across to set up a whole stack; the smoke scripts that do so live in stack/smoke/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SPEC = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|new URL\(\s*)(['"])(\.\.?\/[^'"]*)\1/g;

function* sources(dir) {
  for (const name of readdirSync(path.join(REPO, dir))) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const rel = path.join(dir, name);
    if (statSync(path.join(REPO, rel)).isDirectory()) yield* sources(rel);
    else if (/\.(mjs|js|ts|tsx)$/.test(name)) yield rel;
  }
}

/** Every relative import in the repository's code, as [from, to] repo-relative paths. */
function edges(...dirs) {
  const out = [];
  for (const dir of dirs) for (const file of sources(dir)) {
    for (const m of readFileSync(path.join(REPO, file), "utf8").matchAll(SPEC)) out.push([file, path.normalize(path.join(path.dirname(file), m[2]))]);
  }
  return out;
}

const exempt = file => /\.test\.mjs$/.test(file);
const under = (p, dir) => p === dir || p.startsWith(`${dir}/`);
const broken = (list, rule) => list.filter(rule).map(([from, to]) => `${from} → ${to}`);

test("下层交易模块不依赖上层 / exchange/ does not import the agent, the web, the cloud, the world or stack/", () => {
  assert.deepEqual(broken(edges("exchange"), ([from, to]) => !exempt(from) && ["agent", "web", "stack", "cloud", "world"].some(d => under(to, d))), []);
});

test("世界服务只用下层的公开文件 / world/ uses exchange/ only: not the agent, the web, the cloud or stack/", () => {
  assert.deepEqual(broken(edges("world"), ([, to]) => ["agent", "web", "stack", "cloud"].some(d => under(to, d))), []);
});

test("推理云自成一块 / cloud/ imports no other module", () => {
  assert.deepEqual(broken(edges("cloud"), ([, to]) => ["exchange", "agent", "web", "stack", "world"].some(d => under(to, d))), []);
});

test("下层交易模块的代码里不写上层的路径 / exchange/ code names no file in agent/ or web/", () => {
  const named = [];
  for (const file of sources("exchange")) {
    if (exempt(file)) continue;
    const code = readFileSync(path.join(REPO, file), "utf8").split("\n").filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    for (const m of code.matchAll(/["'`](?:\.\.\/)*(agent|web|stack|cloud|world)\/[\w.-]/g)) named.push(`${file}: ${m[0]}`);
  }
  assert.deepEqual(named, []);
});

test("Agent 模块只用下层的公开文件，不碰网页和启动编排 / agent/ does not import the web, the world's service or stack/", () => {
  assert.deepEqual(broken(edges("agent"), ([from, to]) => !exempt(from) && ["web", "stack", "world"].some(d => under(to, d))), []);
});

test("网站外壳不引用任何模块的页面 / web/src/shell/ uses no module's files", () => {
  assert.deepEqual(broken(edges("web/src/shell"), ([, to]) => ["web/src/agent", "web/src/market", "web/src/world"].some(d => under(to, d))), []);
});

test("交易前端和世界前端互不引用 / market/ and world/ do not import each other", () => {
  const list = edges("web/src/market", "web/src/world");
  assert.deepEqual(broken(list, ([from, to]) => (under(from, "web/src/market") && under(to, "web/src/world")) || (under(from, "web/src/world") && under(to, "web/src/market"))), []);
});

test("每个引用都指向真实存在的文件 / every relative import points at a file that exists", () => {
  const missing = edges("exchange", "agent", "stack", "cloud", "world", "web/src").filter(([, to]) => {
    for (const ext of ["", ".ts", ".tsx", ".mjs", ".js", ".json"]) { try { if (statSync(path.join(REPO, to + ext)).isFile() || ext === "" && statSync(path.join(REPO, to)).isDirectory()) return false; } catch {} }
    return true;
  });
  assert.deepEqual(missing.map(([from, to]) => `${from} → ${to}`), []);
});
