// The isolation layer of a compute node: every command a buyer's job runs goes through exec() here.
// Two backends behind one interface:
//
//   docker    a throw-away container per command — no network (unless the job needs to reach a model),
//             read-only root, all capabilities dropped, no new privileges, pid / memory / cpu limits,
//             an unprivileged user, and exactly one writable mount: the job directory.
//   seatbelt  macOS kernel sandbox (sandbox-exec) for hosts without a container runtime: no network
//             (or outbound only), writes confined to the job directory, the seller's home and volumes
//             unreadable, no keychain. It is process isolation, not a container: no cgroup limits and
//             the host's interpreters are shared (read-only).
//
// Either way the job gets an empty environment — nothing of the seller's (keys, tokens, HOME) is
// inherited — and a private directory laid out as  in/  (buyer's files)  out/  (deliverables)  tmp/.
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareJobFiles } from "../providers/documents.mjs";

export const SANDBOX_LIMITS = { files: 16, fileBytes: 1_000_000, outputs: 16, stdout: 64_000, memoryMb: 1024, cpus: 2, pids: 256 };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const IMAGES = { python: "python:3.12-alpine", node: "node:22-alpine", sh: "alpine:3.20" };
const which = bin => { for (const d of (process.env.PATH ?? "").split(path.delimiter)) { const f = path.join(d, bin); if (existsSync(f)) return realpathSync(f); } return null; };

/** Which backends this host can use, best first. `docker` counts only when its daemon answers. */
export function detectRuntimes() {
  const found = [];
  const docker = which("docker");
  if (docker) {
    try { const v = execFileSync(docker, ["info", "--format", "{{.ServerVersion}}"], { timeout: 6000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); if (v) found.push({ id: "docker", version: v, isolation: "container" }); } catch { /* daemon not running */ }
  }
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) found.push({ id: "seatbelt", version: os.release(), isolation: "os-sandbox" });
  return found;
}

/** Is this image already on the machine? A job must not spend its paid minutes downloading one. */
export function hasDockerImage(image) {
  const docker = which("docker");
  if (!docker) return false;
  try { execFileSync(docker, ["image", "inspect", "--format", "{{.Id}}", image], { timeout: 6000, stdio: "ignore" }); return true; } catch { return false; }
}

/** A private directory for one job: in/ out/ tmp/. Buyer file names are reduced to plain names. */
export function createJobDir(root, jobId, files = []) {
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(path.join(realpathSync(root), `job-${String(jobId).replace(/[^A-Za-z0-9_-]/g, "_")}-`));
  for (const sub of ["in", "out", "tmp"]) mkdirSync(path.join(dir, sub));
  let prepared;
  try { prepared = prepareJobFiles(files, { maxFiles: SANDBOX_LIMITS.files, textBytes: SANDBOX_LIMITS.fileBytes }); }
  catch (error) { rmSync(dir, { recursive: true, force: true }); throw error; }
  const taken = [], notes = [];
  for (const f of prepared) {
    writeFileSync(path.join(dir, "in", f.name), f.text);
    taken.push(f.name);
    if (f.from) notes.push({ name: f.name, from: f.from });
  }
  return { dir, inputs: taken, notes, remove: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Deliverables: whatever the job left in out/ (text inline, anything else as base64). */
export function collectOutputs(dir) {
  const out = path.join(dir, "out");
  if (!existsSync(out)) return [];
  return readdirSync(out).filter(n => !n.startsWith(".") && statSync(path.join(out, n)).isFile()).slice(0, SANDBOX_LIMITS.outputs).map(name => {
    const buf = readFileSync(path.join(out, name)).subarray(0, SANDBOX_LIMITS.fileBytes);
    const text = buf.toString("utf8");
    return { name, bytes: buf.length, sha256: createHash("sha256").update(buf).digest("hex"), ...(Buffer.from(text, "utf8").equals(buf) ? { text } : { base64: buf.toString("base64") }) };
  });
}

/** Resolve `rel` inside the job directory or throw. */
export function insideJob(dir, rel) {
  const r = String(rel ?? "");
  if (!r || r.includes("\0") || path.isAbsolute(r)) throw new Error(`path not allowed: ${r}`);
  const full = path.resolve(dir, r);
  if (full !== dir && !full.startsWith(dir + path.sep)) throw new Error(`path not allowed: ${r}`);
  return full;
}

// ─────────────────────────────── docker ───────────────────────────────

/**
 * `docker run` arguments for one command. Pure, so the hardening is testable without a daemon.
 * @param {object} p
 * @param {string} p.jobDir   host path mounted at /work (the only writable mount)
 * @param {string} p.image
 * @param {string[]} p.argv   command inside the container
 * @param {string} [p.envFile] the job's environment. A file, because arguments show up in the host's process
 *                            list, and setting it on the docker CLI itself would let a job's variable
 *                            (DOCKER_HOST, …) steer the CLI
 * @param {string} [p.cidFile] where docker writes the container id, once there is a container
 * @param {"none"|"egress"} [p.network]  none = no network at all; egress = outbound through the default bridge
 */
/**
 * Who a container runs as: the host's own (non-root) user so Linux bind-mounts keep private (0700/0600) workspaces
 * readable without opening host permissions; never root — a process running as root still starts containers as nobody.
 */
const containerUser = () => (process.getuid && process.getuid() !== 0 ? `${process.getuid()}:${process.getgid()}` : "65534:65534");

export function dockerArgs({ jobDir, image, argv, envFile = null, cidFile = null, network = "none", name, user = "65534:65534", memoryMb = SANDBOX_LIMITS.memoryMb, cpus = SANDBOX_LIMITS.cpus, pids = SANDBOX_LIMITS.pids }) {
  const args = [
    "run", "--rm", "--init",
    ...(name ? ["--name", name] : []),
    "--network", network === "egress" ? "bridge" : "none",
    "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--pids-limit", String(pids), "--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`, "--cpus", String(cpus),
    "--user", user,
    "-v", `${jobDir}:/work:rw`, "-w", "/work",
    "-e", "HOME=/work", "-e", "TMPDIR=/work/tmp",
    ...(envFile ? ["--env-file", envFile] : []),
    ...(cidFile ? ["--cidfile", cidFile] : []),
  ];
  return [...args, image, ...argv];
}

/** The text of an env file: one NAME=value per line, so neither part may smuggle in another line. */
export function envFileText(env) {
  return Object.entries(env).map(([k, v]) => {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(k)) throw new Error(`bad environment name: ${k}`);
    if (/[\r\n\0]/.test(String(v))) throw new Error(`bad environment value for ${k}`);
    return `${k}=${v}\n`;
  }).join("");
}

// ─────────────────────────────── seatbelt ───────────────────────────────

/** macOS sandbox profile: the job directory is the only place it may write, and the seller's files are out of reach. */
export function seatbeltProfile({ jobDir, readable = [], network = "none" }) {
  const q = s => JSON.stringify(s);
  return `(version 1)
(allow default)
${network === "egress" ? "(deny network-inbound)\n(deny network-bind)" : "(deny network*)"}
(deny file-write*)
(allow file-write* (subpath ${q(jobDir)}) (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/dtracehelper") (subpath "/dev/fd"))
(deny file-read* (subpath "/Users") (subpath "/Volumes") (subpath "/home") (subpath "/private/var/root") (subpath "/Library/Keychains"))
(allow file-read-metadata)
(allow file-read* (subpath ${q(jobDir)}) ${readable.map(r => `(subpath ${q(r)})`).join(" ")})
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent"))`;
}

// ─────────────────────────────── exec ───────────────────────────────

/**
 * @param {object} deps
 * @param {"docker"|"seatbelt"} deps.runtime
 * @param {Record<string,string>} [deps.images]     docker: image per toolchain / harness
 * @param {string[]} [deps.readable]                seatbelt: extra read-only paths (CLI installs)
 */
export function createSandbox({ runtime, images = {}, readable = [], log = () => {} }) {
  if (runtime !== "docker" && runtime !== "seatbelt") throw new Error(`unknown sandbox runtime: ${runtime}`);
  const docker = runtime === "docker" ? which("docker") : null;
  const imageOf = key => images[key] ?? IMAGES[key] ?? IMAGES.sh;
  let seq = 0;

  /**
   * Run one command for a job.
   * @param {object} p
   * @param {string} p.jobDir
   * @param {string[]} p.argv              argv[0] is a toolchain name ("python" | "node" | "sh") or, for harness CLIs, a binary
   * @param {string} [p.toolchain]         which image / interpreter family this is (defaults to argv[0])
   * @param {"none"|"egress"} [p.network]
   * @param {AbortSignal} [p.signal]       stops the command (and its container) at once
   * @returns {Promise<{code, stdout, stderr, timedOut, seconds, runtime}>}
   */
  function exec({ jobDir, argv, toolchain = argv[0], env = {}, network = "none", timeoutMs = 60_000, stdin = null, signal = null }) {
    const started = Date.now();
    let expired = false; // docker: the container was killed from outside, so the CLI just reports exit code 137
    const done = (error, stdout, stderr) => ({
      code: error ? (typeof error.code === "number" ? error.code : 1) : 0,
      stdout: String(stdout).slice(0, SANDBOX_LIMITS.stdout), stderr: String(stderr).slice(0, 16_000),
      timedOut: expired || (!!error?.killed && !signal?.aborted), seconds: (Date.now() - started) / 1000, runtime, network,
    });
    return new Promise((resolve, reject) => {
      let child;
      if (signal?.aborted) return reject(new Error("cancelled by the buyer"));
      if (runtime === "docker") {
        const name = `agentland-${process.pid}-${++seq}`;
        // inside the container the toolchain's own binary names apply: python → python3
        const cmd = argv[0] === "python" ? ["python3", ...argv.slice(1)] : argv;
        const kill = () => execFile(docker, ["kill", name], () => {});
        const envText = envFileText(env); // throws (rejects) before anything is started
        const hostDir = mkdtempSync(path.join(os.tmpdir(), "agentland-run-")); // 0700, and out of the job's reach
        const envFile = envText ? path.join(hostDir, "env") : null, cidFile = path.join(hostDir, "cid");
        if (envFile) writeFileSync(envFile, envText, { mode: 0o600 });
        // a hung container is stopped from the outside when its time is up
        const timer = setTimeout(() => { expired = true; kill(); }, timeoutMs);
        signal?.addEventListener("abort", kill, { once: true });
        child = execFile(docker, dockerArgs({ jobDir, image: imageOf(toolchain), argv: cmd, envFile, cidFile, network, name, user: containerUser() }), { timeout: timeoutMs + 5000, maxBuffer: SANDBOX_LIMITS.stdout * 4 }, (error, stdout, stderr) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", kill);
          // No container was ever created (Docker is off, the image is missing): that is the node's failure, and
          // the buyer must be refunded. Judged by docker's own file, not by the exit code or the output, both of
          // which a job controls: a script that exits 125 after running still pays for its time.
          const created = existsSync(cidFile) && readFileSync(cidFile, "utf8").trim().length > 0;
          rmSync(hostDir, { recursive: true, force: true });
          if (error && !created && !expired && !signal?.aborted) return reject(new Error(`the node could not start a container: ${String(stderr).trim().split("\n")[0].slice(0, 200)}`));
          if (error) kill(); // the CLI may have gone away on its own (too much output, killed): make sure the container has too
          resolve(done(error, stdout, stderr));
        });
      } else {
        const bin = argv[0] === "python" ? which("python3") : argv[0] === "node" ? which("node") : argv[0] === "sh" ? "/bin/sh" : which(argv[0]) ?? argv[0];
        if (!bin || !existsSync(bin)) return resolve({ code: 127, stdout: "", stderr: `${argv[0]} is not installed on this node`, timedOut: false, seconds: 0, runtime, network });
        // the interpreter's own install must stay readable (…/bin/python3 → …), nothing else of the host's
        const prefixes = [...new Set([path.dirname(path.dirname(bin)), ...readable])];
        const fullEnv = { PATH: `${path.dirname(bin)}:/usr/bin:/bin`, HOME: jobDir, TMPDIR: path.join(jobDir, "tmp"), LANG: "en_US.UTF-8", ...env };
        child = execFile("/usr/bin/sandbox-exec", ["-p", seatbeltProfile({ jobDir, readable: prefixes, network }), bin, ...argv.slice(1)], { cwd: jobDir, env: fullEnv, timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: SANDBOX_LIMITS.stdout * 4 }, (error, stdout, stderr) => { signal?.removeEventListener("abort", stop); resolve(done(error, stdout, stderr)); });
        const stop = () => child.kill("SIGKILL");
        signal?.addEventListener("abort", stop, { once: true });
      }
      if (stdin !== null) { child.stdin?.end(String(stdin)); } else child.stdin?.end();
      child.on("error", error => { log(`sandbox exec failed: ${error.message}`); });
    });
  }

  return { runtime, isolation: runtime === "docker" ? "container" : "os-sandbox", exec, imageOf };
}
