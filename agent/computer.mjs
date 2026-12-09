// The agent's computer: one long-lived container per conversation, with the conversation's workspace as its disk
// (agent/workspace.mjs keeps the files; this keeps the machine). A coding agent needs more than the throw-away,
// offline sandbox run_code uses: a shell whose installs stay, servers that keep running, the network, a browser.
//
//   image      agentland/workbench:1 (agent/docker/workbench.Dockerfile; npm run agent:images)
//   lifetime   created on first use, stopped after AGENT_COMPUTER_IDLE_MINUTES without use (what was installed
//              stays in the stopped container), started again on the next use, removed with its conversation
//   the wall   no capabilities for anything that runs in it, no new privileges, memory / CPU / process limits, the
//              uid that owns the workspace on this machine, and a firewall closed by the container's init before
//              any command runs: the internet, and nothing private (this machine, the local network, link-local).
//              AGENT_COMPUTER_NETWORK=none (no network at all) | open (unfiltered: the operator's own risk)
//
// Everything goes in through `docker exec` as the unprivileged user:
//   exec       one command of the agent's, with a time limit, stoppable as a whole (docker/workbench/run.sh)
//   jobs       commands left running (a dev server); their output goes to .run/logs/ in the workspace
//   terminal   the owner's own interactive shell on a real terminal (docker/workbench/term.py)
//   screen     a live picture of the browser, and the owner's mouse and keyboard when they take over (screen.mjs)
//   browser    the agent's hands on that browser: the Playwright MCP server, spoken to as an MCP client
//   preview    a web app the computer serves, reached through one published port (proxy.mjs) at an address of
//              its own (see previewHost in agent/service.mjs)
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lchownSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export const COMPUTER_IMAGE = "agentland/workbench:1";
export const COMPUTER_LIMITS = {
  memoryMb: 2048, cpus: 2, pids: 512, shmMb: 512,
  live: 3, // computers running at the same time; the one unused longest goes to sleep first
  idleMinutes: 20,
  seconds: 120, maxSeconds: 1800, // one command
  output: 30_000, // of a command's output the model is given this much: the beginning and, mostly, the end
  log: 400_000, scrollback: 200_000, jobs: 6,
};
const PROXY_PORT = 7000, MCP = "/opt/agentland/node_modules/@playwright/mcp/cli.js", JOBS_FILE = ".run/jobs.json";
/** How long a computer is taken to be running without looking again: it can be stopped under us (its own watchdog, Docker). */
const TRUST_MS = 20_000;
const GONE = /is not running|No such container/i;
/** The driver attaches to the computer's one browser; what it saves (screenshots, downloads) goes into the workspace. */
// A page gets no say in which tools the agent has (--no-webmcp), and the browser is not the driver's to close.
const MCP_ARGS = ["--cdp-endpoint", "http://127.0.0.1:9222", "--output-dir", "/work/.run/browser", "--image-responses", "omit", "--no-webmcp", "--idle-timeout", "0"];
const NETWORKS = ["filtered", "open", "none"];

const which = bin => { for (const d of (process.env.PATH ?? "").split(path.delimiter)) { const f = path.join(d, bin); if (existsSync(f)) return f; } return null; };
const shq = s => `'${String(s).replace(/'/g, `'\\''`)}'`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const cleanRel = p => String(p ?? "").replace(/\\/g, "/").split("/").filter(s => s && s !== "." && s !== "..").join("/");
/** Colours and cursor movement are for a terminal. The model reads the words. */
export const plain = text => String(text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g, "").replace(/\r(?!\n)/g, "\n");
/** The beginning and the end of a long output: what was started, and how it went. */
export function clip(text, max = COMPUTER_LIMITS.output) {
  if (text.length <= max) return text;
  const head = Math.floor(max / 6), tail = max - head;
  return `${text.slice(0, head)}\n… (${text.length - max} characters left out) …\n${text.slice(-tail)}`;
}

/**
 * `docker run` arguments for one conversation's computer. Pure, so the wall can be tested without a daemon.
 * @param {object} p
 * @param {string} p.dir       the conversation's workspace on this machine, mounted at /work (the only mount)
 * @param {"filtered"|"open"|"none"} [p.network]
 */
export function computerArgs({ name, image = COMPUTER_IMAGE, dir, conversation, network = "filtered", uid, gid, proxyKey, idleSeconds = 0, limits = COMPUTER_LIMITS }) {
  if (!NETWORKS.includes(network)) throw new Error(`unknown network for the agent's computer: ${network}`);
  return [
    "run", "-d", "--init", "--name", name, "--hostname", "computer",
    "--label", "agentland.computer=1", "--label", `agentland.conversation=${conversation}`,
    // one port leaves the container, to this machine only: the door a served web app is looked at through
    ...(network === "none" ? ["--network", "none"] : ["--network", "bridge", "-p", `127.0.0.1::${PROXY_PORT}`]),
    // NET_ADMIN is for the container's init alone, which closes the firewall with it. What runs later is not root,
    // so it holds no capability, and with no-new-privileges it cannot gain one.
    "--cap-drop", "ALL", ...(network === "filtered" ? ["--cap-add", "NET_ADMIN", "--cap-add", "NET_RAW"] : []),
    "--security-opt", "no-new-privileges",
    "--pids-limit", String(limits.pids), "--memory", `${limits.memoryMb}m`, "--memory-swap", `${limits.memoryMb}m`, "--cpus", String(limits.cpus), "--shm-size", `${limits.shmMb}m`,
    "-v", `${dir}:/work:rw`, "-w", "/work",
    "-e", `AL_UID=${uid}`, "-e", `AL_GID=${gid}`, "-e", `AL_PROXY_KEY=${proxyKey}`, "-e", `AL_PROXY_PORT=${PROXY_PORT}`,
    // should this service die without stopping it, the computer stops itself after this long with nothing run in it
    ...(idleSeconds > 0 ? ["-e", `AL_IDLE_SECONDS=${Math.round(idleSeconds)}`] : []),
    image, network === "filtered" ? "filtered" : "open",
  ];
}

/** Settings from .env. */
export function computerOptions(env = {}, log = console.warn) {
  const word = v => String(v ?? "").trim().split(/\s/)[0];
  const network = word(env.AGENT_COMPUTER_NETWORK) || "filtered";
  if (!NETWORKS.includes(network)) { log(`[computer] AGENT_COMPUTER_NETWORK="${network}" is not one of ${NETWORKS.join(", ")}, so "filtered" is used`); }
  const idle = Number(word(env.AGENT_COMPUTER_IDLE_MINUTES) || COMPUTER_LIMITS.idleMinutes);
  return {
    enabled: !/^(off|no|false|0)$/i.test(word(env.AGENT_COMPUTER)),
    network: NETWORKS.includes(network) ? network : "filtered",
    idleMs: (Number.isFinite(idle) && idle >= 1 && idle <= 24 * 60 ? idle : COMPUTER_LIMITS.idleMinutes) * 60_000,
    image: word(env.AGENT_COMPUTER_IMAGE) || COMPUTER_IMAGE,
  };
}

/**
 * @param {object} p
 * @param {object} p.workspaces   agent/workspace.mjs: where each conversation's files are
 * @param {string} p.root         the workspaces' folder; computers of another agent service on this machine have other names
 * @param {boolean} [p.enabled]   false: no computers here (AGENT_COMPUTER=off)
 * @param {object} [p.pool]       agent/pools.mjs createComputerPool(): computers of every agent this service hosts
 *                                share it (how many run at once, one per owner). Without one, `limits.live` of these run
 * @param {() => string} [p.owner]  who these computers belong to, for the pool's one-per-owner
 */
export function createComputers({ workspaces, root, enabled = true, network = "filtered", image = COMPUTER_IMAGE, idleMs = COMPUTER_LIMITS.idleMinutes * 60_000, limits = COMPUTER_LIMITS, pool = null, owner = () => root, log = () => {} }) {
  const docker = which("docker");
  const tag = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 10);
  const nameOf = id => `agentland-pc-${tag}-${id}`;
  const uid = process.getuid?.() || 1000, gid = process.getuid?.() ? process.getgid() : 1000;
  const user = `${uid}:${gid}`;
  const computers = new Map(); // conversation → what this process knows of its computer
  const previews = new Map(); // token → { id, port }
  let imageOk = null;

  /** Run the docker CLI and wait for it. Never throws: { code, stdout, stderr }. */
  const cli = (args, { timeoutMs = 60_000, input = null } = {}) => new Promise(resolve => {
    const child = execFile(docker, args, { timeout: timeoutMs, maxBuffer: 4_000_000 }, (error, stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
    child.stdin?.end(input ?? undefined);
  });
  const asUser = (name, argv, opts) => cli(["exec", "-u", user, "-w", "/work", name, ...argv], opts);

  /** Can a computer be started here at all? `why` is for the owner. */
  async function available() {
    if (!enabled) return { ok: false, why: "the agent's computer is switched off on this server (AGENT_COMPUTER=off)" };
    if (!docker) return { ok: false, why: "the agent's computer needs Docker, and Docker is not installed on this server" };
    if (imageOk === null || imageOk === false) imageOk = (await cli(["image", "inspect", "--format", "{{.Id}}", image], { timeoutMs: 8000 })).code === 0;
    if (!imageOk) return { ok: false, why: `the agent's computer needs the image ${image}; whoever runs this server builds it with: npm run agent:images` };
    return { ok: true };
  }

  function stateOf(id) {
    let c = computers.get(id);
    if (!c) {
      c = { id, name: nameOf(id), key: null, hostPort: null, running: false, starting: null, usedAt: Date.now(), seenAt: 0, seq: 0, active: new Map(),
        log: { parts: [], size: 0, listeners: new Set() }, jobs: new Map(), term: null, screen: null, mcp: null,
        control: { who: "agent", reason: null, since: Date.now(), touched: false, waiters: new Set(), listeners: new Set() } };
      computers.set(id, c);
      // Commands left running are written down next to their output, so a restart of this service does not forget
      // them. The note is in the workspace, where a program can put a link in its place: it is read and written
      // the way every file's content is (workspace.mjs), never by its path.
      try { for (const j of JSON.parse(workspaces.read(id, JOBS_FILE, 1_000_000).toString("utf8"))) if (typeof j?.id === "string" && Number.isInteger(j.pid) && typeof j.command === "string") { c.jobs.set(j.id, j); c.seq = Math.max(c.seq, Number(j.id.replace(/\D/g, "")) || 0); } } catch { /* none yet */ }
    }
    return c;
  }
  const saveJobs = c => { try { workspaces.put(c.id, JOBS_FILE, JSON.stringify([...c.jobs.values()])); } catch { /* kept in memory */ } };

  async function inspect(name) {
    const r = await cli(["inspect", "--format", "{{json .State.Running}}\t{{json .Config.Env}}\t{{json .NetworkSettings.Ports}}", name], { timeoutMs: 8000 });
    if (r.code !== 0) return null;
    const [running, env, ports] = r.stdout.trim().split("\t").map(t => { try { return JSON.parse(t); } catch { return null; } });
    const hostPort = Number(ports?.[`${PROXY_PORT}/tcp`]?.[0]?.HostPort) || null;
    return { running: running === true, key: (env ?? []).find(e => e.startsWith("AL_PROXY_KEY="))?.slice(13) ?? null, hostPort };
  }

  /** A service that runs as root gives the workspace to the user the computer runs as. */
  function handOver(dir) {
    if (process.getuid?.() !== 0) return;
    let n = 0;
    const visit = p => { if (++n > 20_000) return; try { lchownSync(p, uid, gid); if (lstatSync(p).isDirectory()) for (const name of readdirSync(p)) visit(path.join(p, name)); } catch { /* left as it is */ } };
    visit(dir);
  }

  /** The conversation's computer, running. Started or created when it is not. */
  function ensure(id) {
    const c = stateOf(id);
    c.usedAt = Date.now();
    if (c.running && c.starting && Date.now() - c.seenAt > TRUST_MS) {
      c.seenAt = Date.now();
      c.starting = c.starting.then(async () => {
        if ((await inspect(c.name))?.running) return c;
        log(`[computer] ${id}: found stopped, starting it again`);
        letGo(c);
        return ensure(id);
      });
      c.starting.catch(() => {});
    }
    return (c.starting ??= (async () => {
      await settled;
      const can = await available();
      if (!can.ok) throw Object.assign(new Error(can.why), { code: "NO_COMPUTER" });
      // with many agents in one service: room on the site first (agent/pools.mjs), or a refusal that says to wait
      if (pool) await pool.admit(member, id);
      const dir = workspaces.ensure(id);
      let found = await inspect(c.name);
      // The init says "network …" once each time the container starts. How often it had said so before tells
      // this start's line from an earlier one's, with no clock to compare (Docker's can be off after a sleep).
      const said = async () => { const r = await cli(["logs", c.name], { timeoutMs: 8000 }); return { starts: (r.stdout.match(/^agentland: network (filtered|open)$/gm) ?? []).length, last: `${r.stdout}\n${r.stderr}`.trim().split("\n").at(-1) ?? "" }; };
      const before = found && !found.running ? (await said()).starts : found ? -1 : 0;
      if (!found) {
        handOver(dir);
        c.key = randomBytes(24).toString("hex");
        const made = await cli(computerArgs({ name: c.name, image, dir, conversation: id, network, uid, gid, proxyKey: c.key, idleSeconds: Math.max(600, (idleMs / 1000) * 2), limits }));
        if (made.code !== 0) throw new Error(`the computer could not be created: ${made.stderr.trim().split("\n").at(-1)?.slice(0, 300)}`);
      } else if (!found.running) {
        const started = await cli(["start", c.name]);
        if (started.code !== 0) throw new Error(`the computer could not be started: ${started.stderr.trim().split("\n").at(-1)?.slice(0, 300)}`);
      }
      // its init closes the firewall first and says so; a computer whose init failed has already stopped
      let ready = false;
      for (let i = 0; i < 100 && !ready; i++) {
        const now = await said();
        ready = now.starts > before;
        if (ready) break;
        found = await inspect(c.name);
        if (!found?.running && i > 3) throw new Error(`the computer stopped while starting: ${now.last.slice(0, 300) || "no reason given"}`);
        await sleep(100);
      }
      found = await inspect(c.name);
      if (!found?.running || !ready) throw new Error("the computer did not finish starting");
      c.key = found.key; c.hostPort = found.hostPort; c.running = true; c.usedAt = c.seenAt = Date.now();
      // the preview door: nothing of an earlier start is left in a container that was just started
      if (network !== "none") await cli(["exec", "-d", "-u", user, c.name, "node", "/opt/agentland/proxy.mjs"]);
      log(`[computer] ${id}: running (${network})`);
      if (!pool) await makeRoom(id);
      return c;
    })().catch(error => { c.starting = null; c.running = false; throw error; }));
  }

  const inUse = c => c.active.size > 0 || (c.term?.listeners.size ?? 0) > 0 || (c.screen?.listeners.size ?? 0) > 0;
  /** What the shared pool sees of these computers: the ones running or on their way up. */
  const member = pool && { owner, running: () => [...computers.values()].filter(c => c.running || c.starting).map(c => ({ id: c.id, usedAt: c.usedAt, inUse: inUse(c), starting: !c.running })), stop: id => stop(id) };
  const leave = member ? pool.join(member) : () => {};
  /** Only a few computers run at once: beyond that, the one unused longest goes to sleep. */
  async function makeRoom(keep) {
    const live = [...computers.values()].filter(c => c.running && c.id !== keep).sort((a, b) => a.usedAt - b.usedAt);
    for (const c of live.slice(0, Math.max(0, live.length + 1 - limits.live))) if (!inUse(c)) await stop(c.id);
  }

  /** Everything this process holds open into the computer. */
  function letGo(c) {
    for (const run of c.active.values()) run.cancel();
    if (c.term) { clearTimeout(c.term.idle); c.term.child.stdin?.end(); c.term.child.kill(); c.term = null; }
    if (c.screen) { c.screen.child.stdin?.end(); c.screen.child.kill(); c.screen = null; }
    if (c.mcp) { c.mcp.then(m => m.client.close()).catch(() => {}); c.mcp = null; }
    c.running = false; c.starting = null;
  }
  async function stop(id) {
    const c = computers.get(id);
    if (!c) return;
    letGo(c);
    await cli(["stop", "-t", "3", c.name]);
    log(`[computer] ${id}: asleep`);
  }
  /** The conversation is gone: so is its computer. */
  async function remove(id) {
    const c = computers.get(id);
    if (c) letGo(c);
    computers.delete(id);
    for (const [token, p] of previews) if (p.id === id) previews.delete(token);
    if (docker) await cli(["rm", "-f", nameOf(id)]);
  }

  // ── the workspace's files, from inside ───────────────────────────────────────────────────────

  /** Is code able to run in this conversation's workspace right now? Then its tree is only touched from inside. */
  // (until the computers an earlier run left behind are asleep, every workspace counts as one with code running)
  let swept = !docker || !enabled;
  const live = id => { const c = computers.get(id); return !swept || (!!c && (c.running || !!c.starting)); };
  /**
   * One file operation done inside the computer (docker/workbench/fs.mjs), where a link a program planted can only
   * lead to the computer's own files. `input` is what a "write" writes.
   */
  async function files(id, request, input = null, again = true) {
    const c = await ensure(id);
    c.usedAt = Date.now();
    return new Promise((resolve, reject) => {
      const child = spawn(docker, ["exec", "-i", "-u", user, "-w", "/work", c.name, "node", "/opt/agentland/fs.mjs", JSON.stringify(request)], { stdio: ["pipe", "pipe", "pipe"] });
      const out = [], err = [];
      let size = 0;
      const timer = setTimeout(() => child.kill("SIGKILL"), 40_000);
      child.stdout.on("data", d => { size += d.length; if (size <= 80_000_000) out.push(d); });
      child.stderr.on("data", d => { if (err.length < 20) err.push(d); });
      child.on("error", error => { clearTimeout(timer); reject(error); });
      child.on("close", code => {
        clearTimeout(timer);
        let answer = null;
        try { answer = JSON.parse(Buffer.concat(out).toString("utf8").trim().split("\n").at(-1)); } catch { /* it did not get to answer */ }
        if (code === 0 && answer && !answer.error) return resolve(answer);
        const said = Buffer.concat(err).toString("utf8").trim().split("\n").at(-1)?.slice(0, 300);
        if (!answer && GONE.test(said ?? "")) { letGo(c); if (again) return resolve(files(id, request, input, false)); } // woken once, and done
        reject(Object.assign(new Error(answer?.error || said || `the computer could not do it (${code})`), { code: answer?.code ?? null }));
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? undefined);
    });
  }

  // ── the agent's commands, and the log of them the owner can watch ─────────────────────────────

  function logWrite(c, text) {
    c.log.parts.push(text); c.log.size += text.length;
    while (c.log.size > limits.log && c.log.parts.length > 1) c.log.size -= c.log.parts.shift().length;
    for (const fn of c.log.listeners) { try { fn(text); } catch { /* gone */ } }
  }
  const crlf = text => text.replace(/\r?\n/g, "\r\n");
  function cwdOf(id, cwd) {
    const rel = cleanRel(cwd);
    if (rel) {
      let st = null, linked = false;
      try { st = workspaces.stat(id, rel); } catch (error) { if (!error.link) throw error; linked = true; } // through a link: only the computer can say where that leads
      if (!linked && st?.type !== "dir") throw new Error(`there is no folder "${rel}" in the workspace`);
    }
    return { rel, inside: rel ? `/work/${rel}` : "/work" };
  }

  /**
   * One command, waited for.
   * @returns {Promise<{ code: number, output: string, timedOut: boolean, seconds: number }>}  output: both streams as they came, colours removed
   */
  async function exec(id, { command, cwd = "", seconds = limits.seconds, signal = null, quiet = false, again = true } = {}) {
    if (signal?.aborted) throw new Error("stopped");
    const limit = Math.max(1, Math.min(limits.maxSeconds, Math.round(Number(seconds) || limits.seconds)));
    const where = cwdOf(id, cwd);
    const c = await ensure(id);
    const runId = `r${++c.seq}`, started = Date.now();
    if (!quiet) logWrite(c, `\r\n\x1b[1;32m${where.rel ? `${where.rel} ` : ""}$\x1b[0m \x1b[1m${crlf(command)}\x1b[0m\r\n`);
    return new Promise((resolve, reject) => {
      const child = spawn(docker, ["exec", "-i", "-u", user, "-w", where.inside, c.name, "setsid", "-w", "/opt/agentland/run.sh", runId, String(limit), command], { stdio: ["pipe", "pipe", "pipe"] });
      child.stdin.end();
      // the first part of the output is kept, and the last: a long build's middle is what can go
      const HEAD = Math.floor(limits.output / 6), TAIL = limits.output * 2;
      let head = "", tail = "", total = 0, stopped = false;
      const take = decoder => chunk => {
        const text = decoder.write(chunk);
        if (!text) return;
        if (!quiet) logWrite(c, crlf(text));
        total += text.length;
        const room = HEAD - head.length;
        if (room > 0) { head += text.slice(0, room); tail += text.slice(room); } else tail += text;
        if (tail.length > TAIL * 2) tail = tail.slice(-TAIL);
      };
      child.stdout.on("data", take(new StringDecoder("utf8"))); child.stderr.on("data", take(new StringDecoder("utf8")));
      // stopping means stopping what runs in the computer: ending this docker CLI would leave it running there
      const cancel = () => { stopped = true; cli(["exec", "-u", user, c.name, "sh", "-c", `p=$(cat /tmp/.al/${runId}.pid 2>/dev/null) && { pkill -TERM -s "$p"; sleep 1; pkill -KILL -s "$p"; }; true`], { timeoutMs: 10_000 }).finally(() => child.kill()); };
      const guard = setTimeout(cancel, (limit + 20) * 1000);
      signal?.addEventListener("abort", cancel, { once: true });
      c.active.set(runId, { cancel });
      child.on("error", error => { clearTimeout(guard); c.active.delete(runId); reject(error); });
      child.on("close", code => {
        clearTimeout(guard); signal?.removeEventListener("abort", cancel); c.active.delete(runId); c.usedAt = Date.now();
        const seconds_ = Math.round((Date.now() - started) / 100) / 10, timedOut = code === 124 || code === 137 && !stopped && seconds_ >= limit;
        const left = total - head.length - tail.length;
        const text = plain(left > 0 ? `${head}\n… (${left} characters left out) …\n${tail}` : head + tail).replace(/^setsid: child \d+ did not exit normally.*\n?/m, "");
        // docker itself failed: the computer is not running any more (it was stopped under us, or Docker restarted)
        if (code !== 0 && total < 600 && /^Error response from daemon:.*(is not running|No such container)/im.test(text)) { letGo(c); return reject(Object.assign(new Error("the computer was asleep"), { code: "ASLEEP" })); }
        if (!quiet) logWrite(c, `\x1b[2m[${stopped ? "stopped" : timedOut ? `no more time (${limit}s)` : `exit ${code}`} · ${seconds_}s]\x1b[0m\r\n`);
        resolve({ code: code ?? 1, output: clip(text, limits.output), timedOut, stopped, seconds: seconds_, mark: `.run/.mark.${runId}` });
      });
    }).catch(error => { if (error.code === "ASLEEP" && again) return exec(id, { command, cwd, seconds, signal, quiet, again: false }); throw error; }); // woken once, and run
  }

  /** A command left running (a dev server, a watcher). Its output goes to a file in the workspace. */
  async function start(id, { command, cwd = "", label = "" } = {}) {
    const where = cwdOf(id, cwd);
    const c = await ensure(id);
    await jobs(id);
    if ([...c.jobs.values()].filter(j => j.alive).length >= limits.jobs) throw new Error(`${limits.jobs} commands are already left running on this computer; stop one first`);
    const jobId = `job${++c.seq}`, logFile = `.run/logs/${jobId}.log`;
    const r = await asUser(c.name, ["bash", "-c", `mkdir -p /work/.run/logs && cd ${shq(where.inside)} && { setsid nohup bash -c ${shq(command)} > ${shq(`/work/${logFile}`)} 2>&1 < /dev/null & echo $!; }`]);
    const pid = Number(r.stdout.trim().split("\n").at(-1));
    if (r.code !== 0 || !Number.isInteger(pid) || pid < 2) throw new Error(`could not start it: ${plain(r.stderr || r.stdout).trim().slice(0, 300)}`);
    const job = { id: jobId, pid, command, cwd: where.rel, label: String(label).slice(0, 60), log: logFile, startedAt: Date.now(), alive: true };
    c.jobs.set(jobId, job); saveJobs(c);
    logWrite(c, `\r\n\x1b[1;32m${where.rel ? `${where.rel} ` : ""}$\x1b[0m \x1b[1m${crlf(command)}\x1b[0m \x1b[2m&  [${jobId}, left running]\x1b[0m\r\n`);
    return job;
  }
  /** The commands left running, and which of them still are. A computer that is asleep runs none. */
  async function jobs(id) {
    const c = stateOf(id);
    if (!c.jobs.size) return [];
    const state = docker ? await inspect(c.name) : null;
    let up = new Set();
    if (state?.running) {
      const r = await asUser(c.name, ["sh", "-c", [...c.jobs.values()].map(j => `kill -0 ${j.pid} 2>/dev/null && echo ${j.pid}`).join("; ")], { timeoutMs: 10_000 });
      up = new Set(r.stdout.split("\n").map(Number));
    }
    for (const j of c.jobs.values()) j.alive = up.has(j.pid);
    return [...c.jobs.values()];
  }
  /** The end of what a command left running has printed. */
  function jobOutput(id, jobId, max = 6000) {
    const job = stateOf(id).jobs.get(jobId);
    if (!job) throw new Error(`no command "${jobId}" was left running in this conversation`);
    let text = "";
    try { text = workspaces.tail(id, job.log, max * 4).toString("utf8"); } catch { /* nothing printed yet */ }
    return { job, output: plain(text).slice(-max) };
  }
  async function stopJob(id, jobId) {
    const c = stateOf(id), job = c.jobs.get(jobId);
    if (!job) throw new Error(`no command "${jobId}" was left running in this conversation`);
    if (c.running) await asUser(c.name, ["sh", "-c", `pkill -TERM -s ${job.pid}; sleep 1; pkill -KILL -s ${job.pid}; true`], { timeoutMs: 10_000 });
    job.alive = false;
    c.jobs.delete(jobId); saveJobs(c);
    logWrite(c, `\x1b[2m[${jobId} stopped]\x1b[0m\r\n`);
    return job;
  }

  /** Follow the agent's commands as they run: what was printed so far, then live. Returns how to stop following. */
  function followLog(id, fn) {
    const c = stateOf(id);
    if (c.log.parts.length) fn(c.log.parts.join(""));
    c.log.listeners.add(fn);
    return () => c.log.listeners.delete(fn);
  }

  // ── the owner's own shell ─────────────────────────────────────────────────────────────────────

  /** Open the owner's terminal: `fn` gets { d: base64 } as it prints and { exit: true } when the shell ends. */
  async function terminal(id, fn) {
    const c = await ensure(id);
    if (!c.term) {
      const child = spawn(docker, ["exec", "-i", "-u", user, "-w", "/work", c.name, "python3", "-u", "/opt/agentland/term.py"], { stdio: ["pipe", "pipe", "pipe"] });
      const term = c.term = { child, parts: [], size: 0, listeners: new Set(), idle: null };
      const take = chunk => {
        term.parts.push(chunk); term.size += chunk.length;
        while (term.size > limits.scrollback && term.parts.length > 1) term.size -= term.parts.shift().length;
        const d = chunk.toString("base64");
        for (const l of term.listeners) { try { l({ d }); } catch { /* gone */ } }
      };
      let said = "";
      child.stdout.on("data", take); child.stderr.on("data", chunk => { if (said.length < 2000) said += chunk.toString("utf8"); take(chunk); });
      child.on("close", () => {
        const mine = c.term === term;
        if (mine) c.term = null;
        if (mine && GONE.test(said)) letGo(c); // the computer was stopped under it: the next use starts it again
        for (const l of term.listeners) { try { l({ exit: true }); } catch { /* gone */ } }
      });
      child.on("error", () => {});
    }
    const term = c.term;
    clearTimeout(term.idle);
    if (term.parts.length) fn({ d: Buffer.concat(term.parts).toString("base64") });
    term.listeners.add(fn);
    return () => {
      term.listeners.delete(fn);
      // a closed tab does not end the shell at once (moving between pages); nobody for a while does
      if (!term.listeners.size) { term.idle = setTimeout(() => { if (!term.listeners.size && c.term === term) { term.child.stdin.end(); c.term = null; } }, 10 * 60_000); term.idle.unref?.(); }
    };
  }
  function terminalInput(id, { data, size } = {}) {
    const c = computers.get(id), term = c?.term;
    if (!term) return false;
    c.usedAt = Date.now();
    if (typeof data === "string" && data.length <= 200_000) term.child.stdin.write(`${JSON.stringify({ d: Buffer.from(data, "utf8").toString("base64") })}\n`);
    if (Array.isArray(size)) term.child.stdin.write(`${JSON.stringify({ r: [Number(size[0]) || 100, Number(size[1]) || 30] })}\n`);
    return true;
  }

  // ── the browser: a live picture for the owner, their hands when they take over, and the agent's hands ──

  /** The program in the computer that keeps the browser and reports on it (docker/workbench/screen.mjs). */
  async function screenOf(id) {
    const c = await ensure(id);
    if (!c.screen) {
      const child = spawn(docker, ["exec", "-i", "-u", user, "-w", "/work", c.name, "node", "/opt/agentland/screen.mjs"], { stdio: ["pipe", "pipe", "pipe"] });
      let ready, failed, buffer = "", errors = "";
      const screen = c.screen = { child, listeners: new Set(), page: null, frame: null, ready: new Promise((res, rej) => { ready = res; failed = rej; }) };
      screen.ready.catch(() => {});
      child.stdout.on("data", chunk => {
        buffer += chunk.toString("utf8");
        for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
          let m; try { m = JSON.parse(buffer.slice(0, end)); } catch { m = null; }
          buffer = buffer.slice(end + 1);
          if (!m) continue;
          if (m.t === "ready") ready();
          else if (m.t === "page") screen.page = m;
          else if (m.t === "frame") screen.frame = m;
          if (m.t !== "ready") for (const l of screen.listeners) { try { l(m); } catch { /* gone */ } }
        }
      });
      child.stderr.on("data", chunk => { errors = (errors + chunk.toString("utf8")).slice(-2000); });
      child.on("close", () => {
        const mine = c.screen === screen;
        if (mine) c.screen = null;
        if (mine && GONE.test(errors)) letGo(c);
        failed(new Error(`the browser did not start: ${errors.trim().split("\n").at(-1)?.slice(0, 300) || "no reason given"}`));
        for (const l of screen.listeners) { try { l({ t: "closed" }); } catch { /* gone */ } }
      });
      child.on("error", () => {});
    }
    await c.screen.ready;
    return c.screen;
  }
  const tell = (screen, m) => { try { screen.child.stdin.write(`${JSON.stringify(m)}\n`); } catch { /* it has ended */ } };
  /** Watch the browser: `fn` gets { t: "page", … } and { t: "frame", d, w, h }. Frames are only made while somebody watches. */
  async function watchScreen(id, fn) {
    const screen = await screenOf(id);
    if (screen.page) fn(screen.page);
    if (screen.frame) fn(screen.frame);
    screen.listeners.add(fn);
    if (screen.listeners.size === 1) tell(screen, { t: "watch", on: true });
    return () => { screen.listeners.delete(fn); if (!screen.listeners.size) tell(screen, { t: "watch", on: false }); };
  }
  const controlOf = id => { const { who, reason, since } = stateOf(id).control; return { who, reason, since }; };
  /** The owner takes the browser (`reason`: why the agent asked them to), or gives it back. */
  function setControl(id, who, reason = null) {
    const control = stateOf(id).control;
    if (control.who === who) return controlOf(id);
    Object.assign(control, { who, reason: who === "owner" ? reason : null, since: Date.now() });
    if (who === "owner") control.touched = false;
    else for (const resolve of [...control.waiters]) resolve(true);
    for (const fn of control.listeners) { try { fn(controlOf(id)); } catch { /* gone */ } }
    return controlOf(id);
  }
  /** Be told when the browser changes hands. Returns how to stop being told. */
  function onControl(id, fn) {
    const { listeners } = stateOf(id).control;
    listeners.add(fn);
    return () => listeners.delete(fn);
  }
  /** Wait until the browser is the agent's again; false when the owner still has it after `ms`. */
  function agentsTurn(id, ms = 0) {
    const control = stateOf(id).control;
    if (control.who === "agent") return Promise.resolve(true);
    if (ms <= 0) return Promise.resolve(false);
    return new Promise(resolve => {
      const done = ok => { clearTimeout(timer); control.waiters.delete(done); resolve(ok); };
      const timer = setTimeout(() => done(false), ms);
      control.waiters.add(done);
    });
  }
  /** The owner's mouse and keyboard. Passed on only while they have taken over. */
  async function screenInput(id, m) {
    const c = stateOf(id);
    if (c.control.who !== "owner") return { ok: false, error: "not_in_control" };
    if (!m || typeof m.t !== "string" || m.t === "watch") return { ok: false, error: "bad_input" };
    const screen = await screenOf(id);
    c.usedAt = Date.now(); c.control.touched = true;
    tell(screen, m);
    return { ok: true };
  }

  /** The Playwright MCP server in the computer, attached to the same browser. One per computer, started when first needed. */
  function mcpOf(id) {
    const c = stateOf(id);
    if (c.mcp) return c.mcp;
    const mine = (async () => {
      await screenOf(id); // the computer is up, and its browser, before the driver attaches
      const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
      const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
      const transport = new StdioClientTransport({
        command: docker,
        args: ["exec", "-i", "-u", user, "-w", "/work", c.name, "node", MCP, ...MCP_ARGS],
        // the docker CLI needs to find its daemon; it does not need this service's keys
        env: Object.fromEntries(Object.entries(process.env).filter(([k, v]) => typeof v === "string" && /^(PATH|HOME|USER|LANG|TMPDIR|DOCKER_[A-Z_]+|XDG_[A-Z_]+)$/.test(k))),
        stderr: "ignore",
      });
      const client = new Client({ name: "agentland-agent", version: "1.0.0" });
      await client.connect(transport);
      transport.onclose = () => { if (c.mcp === mine) c.mcp = null; };
      return { client };
    })();
    c.mcp = mine;
    mine.catch(() => { if (c.mcp === mine) c.mcp = null; });
    return mine;
  }
  /**
   * One action of the agent's in the browser (a Playwright MCP tool). While the owner has taken over, the agent waits.
   * @returns {Promise<{ text: string, isError: boolean, ownerActed: boolean }>}
   */
  async function browserCall(id, tool, args = {}, { waitMs = 90_000, timeoutMs = 120_000 } = {}) {
    if (!(await agentsTurn(id, waitMs))) throw new Error("the owner is using the browser themselves right now and has not handed it back. Do something else, or tell them you are waiting for the browser.");
    const c = stateOf(id), ownerActed = c.control.touched;
    c.control.touched = false;
    const m = await mcpOf(id);
    c.usedAt = Date.now();
    const r = await m.client.callTool({ name: tool, arguments: args }, undefined, { timeout: timeoutMs }).catch(error => { if (/closed|not connected/i.test(String(error?.message))) c.mcp = null; throw error; });
    const text = (r.content ?? []).filter(b => b.type === "text").map(b => b.text).join("\n");
    return { text, isError: !!r.isError, ownerActed };
  }

  // ── a web app the computer serves ─────────────────────────────────────────────────────────────

  /** A name for one port of one conversation's computer. Whoever has the name can look at what is served there. */
  function preview(id, port) {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535 || n === PROXY_PORT) throw new Error(`${port} is not a port a web app can be served on`);
    if (network === "none") throw new Error("this computer has no network, so nothing it serves can be shown");
    for (const [token, p] of previews) if (p.id === id && p.port === n) return token;
    const token = randomBytes(16).toString("hex");
    previews.set(token, { id, port: n });
    return token;
  }
  /** Where a request for a preview goes: the computer's door on this machine, and what to show it. */
  async function previewTarget(token) {
    const p = previews.get(String(token));
    if (!p) return null;
    const c = await ensure(p.id);
    if (!c.hostPort) return null;
    return { hostPort: c.hostPort, key: c.key, port: p.port, id: p.id };
  }

  // Computers an earlier run of this service left running are nobody's now: they go to sleep, and wake when used.
  // Until that is done nothing is started, and nobody is told a workspace is quiet.
  const settled = docker && enabled ? (async () => {
    const r = await cli(["ps", "--filter", "label=agentland.computer=1", "--filter", `name=agentland-pc-${tag}-`, "--format", "{{.Names}}"], { timeoutMs: 8000 });
    await Promise.all(r.stdout.split("\n").filter(n => n.startsWith(`agentland-pc-${tag}-`)).map(name => cli(["stop", "-t", "2", name])));
  })().catch(() => {}).then(() => { swept = true; }) : Promise.resolve();

  const reaper = setInterval(() => {
    for (const c of computers.values()) if (c.running && !inUse(c) && Date.now() - c.usedAt > idleMs) stop(c.id).catch(() => {});
  }, Math.min(30_000, idleMs));
  reaper.unref?.();

  return {
    available, ensure: async id => { await ensure(id); }, stop, remove,
    /** Resolves once computers an earlier run left behind are asleep; `live(id)` is to be asked after it. */
    settled, live, files,
    describe: () => ({ enabled, network, image, docker: !!docker, idleMinutes: Math.round(idleMs / 60_000) }),
    /** What the page shows of one conversation's computer, without waking it. */
    async status(id) {
      const c = stateOf(id), can = await available();
      const found = can.ok ? await inspect(c.name) : null;
      if (c.running && can.ok && !found?.running) letGo(c); // stopped under us (its own watchdog, or Docker was restarted)
      return { available: can.ok, why: can.ok ? null : can.why, state: !found ? "none" : found.running ? "running" : "asleep", network, jobs: found?.running ? await jobs(id) : [...c.jobs.values()].map(j => ({ ...j, alive: false })), control: controlOf(id) };
    },
    exec, start, jobs, jobOutput, stopJob, followLog,
    terminal, terminalInput,
    watchScreen, screenInput, controlOf, setControl, onControl, agentsTurn, browserCall,
    /** The page the browser shows, as far as this service has seen it: { url, title, tabs } or null. */
    screenPage: id => computers.get(id)?.screen?.page ?? null,
    /** The tools the browser's driver offers ({ name, description, inputSchema }[]), as the image has them. */
    browserTools: async id => (await (await mcpOf(id)).client.listTools()).tools,
    preview, previewTarget,
    /** Is this preview address one of these computers'? (A service hosting many agents asks each.) */
    hasPreview: token => previews.has(String(token)),
    /** Let every computer go to sleep (the service is stopping). What they hold on disk stays. */
    close() {
      clearInterval(reaper);
      leave();
      for (const c of computers.values()) {
        const was = c.running || !!c.starting;
        letGo(c);
        if (was && docker) { try { spawn(docker, ["stop", "-t", "2", c.name], { detached: true, stdio: "ignore" }).unref(); } catch { /* left running until Docker stops */ } }
      }
    },
  };
}

/** The real path of a folder, or the path itself when it is not there yet. */
export const realOrSame = p => { try { return realpathSync(p); } catch { return p; } };
