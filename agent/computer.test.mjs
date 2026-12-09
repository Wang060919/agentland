// The agent's computer (agent/computer.mjs). The wall is checked without Docker; everything else needs Docker and
// the image (npm run agent:images) and is skipped where they are missing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { DRIVER_TOOLS } from "./coding.mjs";
import { COMPUTER_IMAGE, clip, computerArgs, computerOptions, createComputers, plain } from "./computer.mjs";
import { createFiles } from "./files.mjs";
import { createWorkspaces } from "./workspace.mjs";

test("the wall: one mount, no capabilities for what runs later, limits, one port to this machine only", () => {
  const args = computerArgs({ name: "agentland-pc-x-c1", dir: "/srv/ws/c1", conversation: "c1", uid: 501, gid: 20, proxyKey: "k", idleSeconds: 2400 });
  const joined = args.join(" ");
  assert.equal(args[0], "run");
  assert.deepEqual(args.filter((a, i) => args[i - 1] === "-v"), ["/srv/ws/c1:/work:rw"], "the workspace is the only thing of this machine in it");
  assert.match(joined, /--cap-drop ALL --cap-add NET_ADMIN --cap-add NET_RAW --security-opt no-new-privileges/);
  assert.match(joined, /--pids-limit 512 --memory 2048m --memory-swap 2048m --cpus 2 /);
  assert.match(joined, /-p 127\.0\.0\.1::7000 /, "the preview door is published to this machine alone");
  assert.doesNotMatch(joined, /--privileged|docker\.sock|--network host|--pid[= ]|--user\b/);
  assert.match(joined, /-e AL_IDLE_SECONDS=2400 /);
  assert.deepEqual(args.slice(-2), [COMPUTER_IMAGE, "filtered"]);
  const open = computerArgs({ name: "n", dir: "/d", conversation: "c", network: "open", uid: 1, gid: 1, proxyKey: "k" });
  assert.ok(!open.includes("NET_ADMIN") && open.at(-1) === "open", "an unfiltered computer has no capability at all");
  const none = computerArgs({ name: "n", dir: "/d", conversation: "c", network: "none", uid: 1, gid: 1, proxyKey: "k" }).join(" ");
  assert.match(none, /--network none/); assert.doesNotMatch(none, /-p 127/);
  assert.throws(() => computerArgs({ name: "n", dir: "/d", conversation: "c", network: "host", uid: 1, gid: 1, proxyKey: "k" }), /unknown network/);
});

test("settings: off, the network, the idle time; a comment after a value is not part of it", () => {
  assert.deepEqual(computerOptions({}), { enabled: true, network: "filtered", idleMs: 20 * 60_000, image: COMPUTER_IMAGE });
  assert.deepEqual(computerOptions({ AGENT_COMPUTER: "off", AGENT_COMPUTER_NETWORK: "none   # no network", AGENT_COMPUTER_IDLE_MINUTES: "5", AGENT_COMPUTER_IMAGE: "my/image:2" }), { enabled: false, network: "none", idleMs: 5 * 60_000, image: "my/image:2" });
  const warned = [];
  assert.equal(computerOptions({ AGENT_COMPUTER_NETWORK: "everything", AGENT_COMPUTER_IDLE_MINUTES: "0" }, m => warned.push(m)).network, "filtered", "an unknown network is the safe one");
  assert.equal(warned.length, 1);
  assert.equal(computerOptions({ AGENT_COMPUTER_IDLE_MINUTES: "-3" }).idleMs, 20 * 60_000);
});

test("output for the model: colours removed, the middle of a long one left out", () => {
  assert.equal(plain("\x1b[1;32m✓\x1b[0m done\r\n\x1b]0;title\x07next\rover"), "✓ done\r\nnext\nover".replace("\r\n", "\r\n"));
  const long = `${"a".repeat(3000)}${"b".repeat(3000)}`, cut = clip(long, 1200);
  assert.ok(cut.startsWith("aaa") && cut.endsWith("bbb") && /4800 characters left out/.test(cut) && cut.length < 1300);
  assert.equal(clip("short", 1200), "short");
});

const docker = (() => { try { execFileSync("docker", ["image", "inspect", COMPUTER_IMAGE], { stdio: "ignore", timeout: 8000 }); return true; } catch { return false; } })();
const skip = !docker && `needs Docker and the image ${COMPUTER_IMAGE} (npm run agent:images)`;
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "computer-")));
const workspaces = createWorkspaces({ root, runtime: "off" });
const computers = createComputers({ workspaces, root });
const files = createFiles({ workspaces, computers });
const sleep = ms => new Promise(r => setTimeout(r, ms));
after(async () => { for (const id of ["pc-1", "pc-2"]) await computers.remove(id).catch(() => {}); computers.close(); rmSync(root, { recursive: true, force: true }); });

test("a computer: commands as nobody special, the internet but nothing private, a time limit, Stop", { skip, timeout: 120_000 }, async () => {
  assert.deepEqual(await computers.available(), { ok: true });
  assert.equal(computers.live("pc-1"), false);
  const who = await computers.exec("pc-1", { command: "id -u; pwd; echo $HOME; grep -E 'CapEff|NoNewPrivs' /proc/self/status; touch /etc/x 2>&1; echo made > note.txt" });
  assert.equal(who.code, 0, who.output);
  assert.match(who.output, new RegExp(`^${process.getuid()}\\n/work\\n/home/agent\\nCapEff:\\s+0000000000000000\\nNoNewPrivs:\\s+1\\ntouch: cannot touch '/etc/x': Permission denied`));
  assert.equal(computers.live("pc-1"), true);
  assert.equal(readFileSync(path.join(root, "pc-1/note.txt"), "utf8"), "made\n", "the workspace is its disk");
  // nothing private answers: not this machine, not the bridge, not link-local (cloud metadata), not the usual home networks
  const net = await computers.exec("pc-1", { command: "for h in host.docker.internal 172.17.0.1 169.254.169.254 192.168.1.1 10.0.0.1; do curl -s -m 2 -o /dev/null -w \"$h %{http_code} %{exitcode}\\n\" http://$h:80/ ; done; iptables -F OUTPUT 2>&1 | head -1", seconds: 30 });
  for (const line of net.output.trim().split("\n").slice(0, 5)) assert.match(line, / 000 (7|28)$/, line);
  assert.match(net.output, /Permission denied/, "what runs in it cannot open the firewall again");
  const cut = await computers.exec("pc-1", { command: "sleep 30; echo never", seconds: 1 });
  assert.deepEqual([cut.code, cut.timedOut, /never/.test(cut.output)], [124, true, false]);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 400);
  const stopped = await computers.exec("pc-1", { command: "sleep 30 & sleep 30; echo never", signal: stop.signal });
  assert.equal(stopped.stopped, true);
  assert.equal((await computers.exec("pc-1", { command: "pgrep -a -x sleep | grep -c 'sleep 30' || true", quiet: true })).output.trim(), "0", "everything the command started is gone");
  await assert.rejects(computers.exec("pc-1", { command: "ls", cwd: "no/such/folder" }), /there is no folder "no\/such\/folder"/);
});

test("its files from inside, a command left running, the door to what it serves, the owner's terminal", { skip, timeout: 120_000 }, async () => {
  const ran = await computers.exec("pc-1", { command: "mkdir -p site && echo '<h1>hi</h1>' > site/index.html && ln -s /etc/hostname site/link && echo 'const answer = 42' > site/app.js" });
  assert.deepEqual((await files.changed("pc-1", { mark: ran.mark })).files.map(f => f.path).sort(), ["site/app.js", "site/index.html"]);
  assert.deepEqual((await files.list("pc-1", "site")).map(e => `${e.name}:${e.type}`), ["app.js:file", "index.html:file", "link:link"]);
  assert.deepEqual(await files.write("pc-1", "site/deep/new.txt", "from the service"), { path: "site/deep/new.txt", bytes: 16, created: true });
  assert.equal((await files.read("pc-1", "site/link")).toString(), "computer\n", "a link is followed inside the computer, to the computer's own file");
  assert.deepEqual((await files.search("pc-1", { pattern: "answer = \\d+" })).matches, [{ path: "site/app.js", line: 1, text: "const answer = 42" }]);
  assert.deepEqual((await files.glob("pc-1", { pattern: "*.{js,txt}", dir: "site" })).files.sort(), ["site/app.js", "site/deep/new.txt"]);
  // a link out of the workspace, planted while the computer runs, is not followed by the service on this machine
  const secret = path.join(root, "secret.txt");
  writeFileSync(secret, "this machine's own file");
  symlinkSync(secret, path.join(root, "pc-1/site/steal.txt"));
  await assert.rejects(files.read("pc-1", "site/steal.txt"), /no file|ENOENT/, "inside the computer that path leads nowhere");

  const job = await computers.start("pc-1", { command: "python -m http.server 8123 --bind 127.0.0.1", cwd: "site", label: "static" });
  await sleep(1200);
  assert.equal((await computers.jobs("pc-1")).find(j => j.id === job.id).alive, true);
  const target = await computers.previewTarget(computers.preview("pc-1", 8123));
  const door = headers => fetch(`http://127.0.0.1:${target.hostPort}/index.html`, { headers }).then(async r => [r.status, (await r.text()).trim()]);
  assert.deepEqual(await door({ "x-al-port": "8123", "x-al-key": target.key }), [200, "<h1>hi</h1>"]);
  assert.equal((await door({ "x-al-port": "8123" }))[0], 403, "without the service's key the door stays shut");
  assert.equal((await door({ "x-al-port": "8999", "x-al-key": target.key }))[0], 502);
  assert.match(computers.jobOutput("pc-1", job.id).output, /GET \/index\.html/);
  assert.throws(() => computers.preview("pc-1", 7000), /not a port/);

  let screen = "";
  const close = await computers.terminal("pc-1", m => { if (m.d) screen += Buffer.from(m.d, "base64").toString("utf8"); });
  computers.terminalInput("pc-1", { size: [90, 24] });
  computers.terminalInput("pc-1", { data: "echo $((6*7))-$(tput cols)\r" });
  for (const end = Date.now() + 8000; Date.now() < end && !/42-90/.test(screen);) await sleep(100);
  assert.match(screen, /42-90/, "a real terminal: it knows its size");
  close();

  // asleep: commands left running stop, what is on its disk stays, and the next use wakes it
  await computers.stop("pc-1");
  assert.equal(computers.live("pc-1"), false);
  assert.equal((await computers.status("pc-1")).state, "asleep");
  assert.deepEqual((await files.list("pc-1", "site/deep")).map(e => e.name), ["new.txt"], "asleep, its files are read here");
  const again = await computers.exec("pc-1", { command: "cat site/deep/new.txt; pip --version >/dev/null && echo pip-ok" });
  assert.equal(again.output, "from the servicepip-ok\n");
  assert.equal((await computers.jobs("pc-1")).find(j => j.id === job.id).alive, false);
});

test("its browser: the agent drives it, the owner sees it and can take it over", { skip, timeout: 180_000 }, async () => {
  await computers.exec("pc-2", { command: "mkdir -p web && printf '<title>Shop</title><h1>Welcome</h1><button onclick=\"document.title=1+1;this.textContent=String.fromCharCode(79,75)\">Buy</button>' > web/index.html" });
  await computers.start("pc-2", { command: "python -m http.server 8200 --bind 127.0.0.1", cwd: "web" });
  await sleep(1000);
  const tools = (await computers.browserTools("pc-2")).map(t => t.name);
  for (const name of DRIVER_TOOLS) assert.ok(tools.includes(name), `the driver in the image has no ${name}: agent/coding.mjs calls it`);
  let frames = 0, page = null;
  const unwatch = await computers.watchScreen("pc-2", m => { if (m.t === "frame") frames++; else if (m.t === "page") page = m; });
  const nav = await computers.browserCall("pc-2", "browser_navigate", { url: "http://localhost:8200/" });
  assert.equal(nav.isError, false, nav.text);
  const snap = await computers.browserCall("pc-2", "browser_snapshot", {});
  const ref = /button "Buy" \[ref=(\w+)\]/.exec(snap.text)?.[1];
  assert.ok(ref, snap.text);
  await computers.browserCall("pc-2", "browser_click", { target: ref });
  assert.match((await computers.browserCall("pc-2", "browser_snapshot", {})).text, /Page Title: 2[\s\S]*button "OK"/);
  for (const end = Date.now() + 8000; Date.now() < end && !(frames > 0 && page?.url === "http://localhost:8200/");) await sleep(100);
  assert.ok(frames > 0, "the owner gets a live picture");
  assert.equal(page.url, "http://localhost:8200/");
  // the owner's mouse and keyboard count only while they have taken over, and the agent waits meanwhile
  assert.deepEqual(await computers.screenInput("pc-2", { t: "nav", url: "about:blank" }), { ok: false, error: "not_in_control" });
  computers.setControl("pc-2", "owner", "sign in");
  assert.deepEqual(await computers.screenInput("pc-2", { t: "nav", url: "about:blank" }), { ok: true });
  await assert.rejects(computers.browserCall("pc-2", "browser_snapshot", {}, { waitMs: 300 }), /the owner is using the browser/);
  for (const end = Date.now() + 8000; Date.now() < end && page?.url !== "about:blank";) await sleep(100);
  assert.equal(page.url, "about:blank", "what the owner did is what the browser did");
  computers.setControl("pc-2", "agent");
  const back = await computers.browserCall("pc-2", "browser_snapshot", {});
  assert.equal(back.ownerActed, true, "the agent is told the page may have moved");
  unwatch();
  await computers.remove("pc-2");
  assert.equal((await computers.status("pc-2")).state, "none");
  assert.equal(existsSync(path.join(root, "pc-2/web/index.html")), true, "removing the computer leaves the workspace to whoever removes the conversation");
});
