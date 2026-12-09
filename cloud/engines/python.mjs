// Engine "python": a model package — agentland-model.json, its predict.py and its weights — kept loaded in one
// long-running worker (cloud/engines/python/host.py) that answers requests over stdin/stdout. It needs no network,
// so it gets none.
//
//   process (macOS)  the cloud's own Python environment (cloud/.runtime/python, made by `npm run cloud:setup`)
//                    inside the seatbelt sandbox: no network, writes only to its scratch folder, reads only the
//                    package and the environment
//   docker           the image agentland/model-python (`npm run cloud:images`), --network none, read-only
//
// A package cannot install anything: what it may import is fixed in cloud/engines/python/requirements.txt.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { containerUser, hasDocker, hasImage, hasSeatbelt, modelProfile, tailBuffer, which } from "../sandbox.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const HOST_PY = path.join(HERE, "python", "host.py");
export const PYTHON_DEFAULTS = { venv: path.resolve(HERE, "..", ".runtime", "python"), image: "agentland/model-python:1", startTimeoutMs: 180_000, maxInputBytes: 25_000_000, maxOutputBytes: 8_000_000 };

/** The base interpreter a venv was made from (its pyvenv.cfg says where), so the sandbox can let it be read. */
function venvHome(venv) {
  try { const m = readFileSync(path.join(venv, "pyvenv.cfg"), "utf8").match(/^home\s*=\s*(.+)$/m); return m ? realpathSync(m[1].trim()) : null; } catch { return null; }
}

/** The verified actions a package counted (`units_used`: reps, steps…), or null when it reports none. */
export function countedOf(output) {
  const n = output?.units_used;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * @param {object} cfg
 * @param {"process"|"docker"} [cfg.runtime]   default: process where the seatbelt sandbox exists, else docker
 * @param {string} [cfg.venv]                  process runtime: the Python environment
 * @param {string} [cfg.image]                 docker runtime image
 */
export function createPythonEngine({ runtime, venv = process.env.CLOUD_PYTHON_VENV || PYTHON_DEFAULTS.venv, image = PYTHON_DEFAULTS.image, startTimeoutMs = PYTHON_DEFAULTS.startTimeoutMs, threads = 4, log = () => {} } = {}) {
  const python = path.join(venv, "bin", "python");
  const chosen = runtime ?? (hasSeatbelt() ? "process" : "docker");
  const problem = chosen === "process"
    ? (!hasSeatbelt() ? "the process runtime needs the macOS sandbox; use docker on this host" : !existsSync(python) ? "the cloud's Python environment is missing: run npm run cloud:setup" : null)
    : (!hasDocker() ? "Docker is not running" : !hasImage(image) ? `the image ${image} is not on this machine (npm run cloud:images)` : null);

  /**
   * Start a worker for one package and wait for its load() to finish.
   * @param {{ id: string, dir: string, manifest: object, scratch: string }} model
   */
  async function start({ id, dir, manifest, scratch }) {
    if (problem) throw new Error(problem);
    const logs = tailBuffer();
    const env = { HOME: scratch, TMPDIR: scratch, PYTHONDONTWRITEBYTECODE: "1", PYTHONUNBUFFERED: "1", PYTHONNOUSERSITE: "1", MPLCONFIGDIR: scratch, OMP_NUM_THREADS: String(threads), LANG: "en_US.UTF-8", NO_PROXY: "*" };
    let child, name = null;
    if (chosen === "process") {
      const profile = modelProfile({ readable: [dir, venv, path.dirname(HOST_PY), ...[venvHome(venv)].filter(Boolean).map(h => path.dirname(h))], scratch, port: null });
      child = spawn("/usr/bin/sandbox-exec", ["-p", profile, python, "-I", HOST_PY, dir, manifest.entry], { cwd: scratch, env: { ...env, PATH: `${path.dirname(python)}:/usr/bin:/bin` }, stdio: ["pipe", "pipe", "pipe"] });
    } else {
      name = `agentland-pkg-${id.slice(2, 14)}-${randomBytes(3).toString("hex")}`;
      child = spawn(which("docker"), ["run", "--rm", "-i", "--init", "--name", name, "--network", "none",
        "-v", `${dir}:/model:ro`, "-v", `${HOST_PY}:/host/host.py:ro`,
        "--read-only", "--tmpfs", "/tmp:rw,size=512m", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "256", "--user", containerUser(),
        "--memory", `${manifest.resources.memoryMb}m`, "--memory-swap", `${manifest.resources.memoryMb}m`,
        ...Object.entries({ ...env, HOME: "/tmp", TMPDIR: "/tmp", MPLCONFIGDIR: "/tmp" }).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
        image, "python", "-I", "/host/host.py", "/model", manifest.entry], { stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    }
    child.stderr.on("data", d => logs.push(d));
    child.on("error", error => logs.push(`could not start: ${error.message}`));
    const exited = new Promise(resolve => child.on("exit", (code, signal) => resolve({ code, signal })));
    let gone = null;

    // replies, one JSON object per line
    const pending = new Map();
    let ready, buffered = "", seq = 0;
    const readyP = new Promise((resolve, reject) => { ready = { resolve, reject }; });
    child.stdout.on("data", chunk => {
      buffered += chunk;
      if (buffered.length > PYTHON_DEFAULTS.maxOutputBytes) { logs.push("reply too large; stopping the worker"); stop(); return; }
      let nl;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl); buffered = buffered.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { logs.push(`unreadable reply: ${line.slice(0, 200)}`); continue; }
        if ("ready" in msg) { msg.ready ? ready.resolve() : ready.reject(new Error(`the package did not load: ${msg.error ?? "unknown error"}`)); continue; }
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        msg.ok ? p.resolve(msg) : p.reject(new Error(String(msg.error ?? "the model failed").slice(0, 800)));
      }
    });
    exited.then(e => {
      gone = e;
      const why = new Error(`the model's worker stopped (${e.signal ?? `exit ${e.code}`}): ${logs.lines().slice(-3).join(" | ").slice(0, 500)}`);
      ready.reject(why);
      for (const p of pending.values()) p.reject(why);
      pending.clear();
    });

    function stop() {
      if (name) execFile(which("docker"), ["kill", name], () => {});
      child.kill("SIGTERM");
      setTimeout(() => { if (!gone) child.kill("SIGKILL"); }, 3000).unref();
      return exited;
    }

    const timer = setTimeout(() => { logs.push("load() took too long"); stop(); }, startTimeoutMs);
    try { await readyP; } finally { clearTimeout(timer); }

    /** One request. A request that outlives its time stops the worker; the next call starts a fresh one. */
    function call(input, { signal = null, timeoutMs = manifest.resources.timeoutSeconds * 1000 } = {}) {
      if (gone) return Promise.reject(new Error("the model's worker has stopped"));
      const line = JSON.stringify({ id: ++seq, input: input ?? {} });
      if (line.length > PYTHON_DEFAULTS.maxInputBytes) return Promise.reject(new Error(`the input is larger than ${PYTHON_DEFAULTS.maxInputBytes / 1e6} MB`));
      const started = Date.now();
      return new Promise((resolve, reject) => {
        const id = seq;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`the model did not answer within ${Math.round(timeoutMs / 1000)} s`)); stop(); }, timeoutMs);
        const onAbort = () => { pending.delete(id); clearTimeout(timer); reject(new Error("cancelled")); };
        signal?.addEventListener("abort", onAbort, { once: true });
        pending.set(id, {
          resolve: msg => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); resolve({ output: msg.output, counted: countedOf(msg.output), ms: Date.now() - started }); },
          reject: error => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); reject(error); },
        });
        child.stdin.write(`${line}\n`);
      });
    }

    log(`python: ${id.slice(0, 10)}… ${manifest.name} loaded (${chosen})`);
    return { engine: "python", runtime: chosen, call, stop, exited, logs: logs.lines };
  }

  return { id: "python", runtime: chosen, available: !problem, problem, isolation: chosen === "process" ? "os-sandbox" : "container", start };
}
