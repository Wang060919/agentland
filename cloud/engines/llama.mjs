// Engine "llama": a GGUF chat model served by llama.cpp's llama-server, one server per deployed model.
//
//   process (macOS)  the host's llama-server inside the seatbelt sandbox: it may only listen on its own port on
//                    localhost and read its model file. Metal keeps working, so a Mac serves at GPU speed.
//   docker           llama.cpp's server image; the weights mounted read-only. The port is published on
//                    127.0.0.1 only. (A container that publishes a port sits on a bridge network, so unlike
//                    the process sandbox it is not cut off from outbound traffic; see docs/MODEL-CLOUD.md.)
//
// Every server gets its own random API key, so other programs on the machine cannot use it directly.
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { containerUser, freePort, hasDocker, hasImage, hasSeatbelt, modelProfile, tailBuffer, which } from "../sandbox.mjs";

export const LLAMA_DEFAULTS = { ctx: 8192, parallel: 2, maxTokens: 1024, maxTokensCap: 4096, startTimeoutMs: 180_000, callTimeoutMs: 120_000, image: "ghcr.io/ggml-org/llama.cpp:server" };

/** What a buyer may send: OpenAI-style messages (or one prompt), a few sampling settings. Everything else is dropped. */
export function chatRequest(input, { maxTokensCap = LLAMA_DEFAULTS.maxTokensCap, defaultMaxTokens = LLAMA_DEFAULTS.maxTokens } = {}) {
  const raw = Array.isArray(input?.messages) ? input.messages : [{ role: "user", content: String(input?.prompt ?? (typeof input === "string" ? input : JSON.stringify(input ?? ""))) }];
  const messages = raw.slice(-40).map(m => ({ role: ["system", "user", "assistant"].includes(m?.role) ? m.role : "user", content: typeof m?.content === "string" ? m.content.slice(0, 40_000) : JSON.stringify(m?.content ?? "").slice(0, 40_000) }));
  if (!messages.length || !messages.some(m => m.role === "user" && m.content.trim())) throw new Error("send messages (OpenAI chat format) or a prompt");
  const maxTokens = Math.max(1, Math.min(maxTokensCap, Number(input?.max_tokens ?? input?.maxTokens) || defaultMaxTokens));
  const temperature = Math.max(0, Math.min(2, Number(input?.temperature ?? 0) || 0));
  return { messages, max_tokens: maxTokens, temperature, ...(Number.isInteger(input?.seed) && { seed: input.seed }) };
}

/**
 * @param {object} cfg
 * @param {"process"|"docker"} [cfg.runtime]   default: process where the seatbelt sandbox exists, else docker
 * @param {string} [cfg.bin]                   llama-server (process runtime); default: from PATH or LLAMA_SERVER
 * @param {string} [cfg.image]                 docker runtime image
 * @param {string} [cfg.gpus]                  docker runtime: passed to --gpus (e.g. "all") on a GPU host
 */
export function createLlamaEngine({ runtime, bin = process.env.LLAMA_SERVER || which("llama-server"), image = LLAMA_DEFAULTS.image, gpus = null, ctx = LLAMA_DEFAULTS.ctx, parallel = LLAMA_DEFAULTS.parallel, startTimeoutMs = LLAMA_DEFAULTS.startTimeoutMs, fetchImpl = fetch, log = () => {} } = {}) {
  const chosen = runtime ?? (hasSeatbelt() && bin ? "process" : "docker");
  const problem = chosen === "process"
    ? (!hasSeatbelt() ? "the process runtime needs the macOS sandbox; use docker on this host" : !bin ? "llama-server is not installed (brew install llama.cpp, or set LLAMA_SERVER)" : null)
    : (!hasDocker() ? "Docker is not running" : !hasImage(image) ? `the image ${image} is not on this machine (docker pull ${image})` : null);

  /**
   * Start a server for one model and wait until it answers.
   * @param {{ id: string, file: string, info: object, scratch: string }} model
   */
  async function start({ id, file, info, scratch }) {
    if (problem) throw new Error(problem);
    const port = await freePort();
    const apiKey = randomBytes(18).toString("hex");
    const perSlot = Math.min(ctx, Number(info?.contextLength) || ctx);
    const serverArgs = ["--port", String(chosen === "docker" ? 8080 : port), "-c", String(perSlot * parallel), "--parallel", String(parallel), "--api-key", apiKey, "--alias", "model", "--jinja", "--no-webui", "--offline", "--log-colors", "off"];
    const logs = tailBuffer();
    let child, name = null;
    if (chosen === "process") {
      const prefix = path.dirname(path.dirname(bin)); // the Cellar folder: its libraries and Metal shaders stay readable
      const profile = modelProfile({ readable: [file, prefix], scratch, port });
      child = spawn("/usr/bin/sandbox-exec", ["-p", profile, bin, "-m", file, "--host", "127.0.0.1", ...serverArgs], { cwd: scratch, env: { PATH: "/usr/bin:/bin", HOME: scratch, TMPDIR: scratch }, stdio: ["ignore", "pipe", "pipe"] });
    } else {
      const docker = which("docker");
      name = `agentland-model-${id.slice(2, 14)}-${randomBytes(3).toString("hex")}`;
      child = spawn(docker, ["run", "--rm", "--init", "--name", name,
        "-p", `127.0.0.1:${port}:8080`, "-v", `${file}:/models/model.gguf:ro`,
        "--read-only", "--tmpfs", "/tmp:rw,size=256m", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512", "--user", containerUser(),
        ...(info?.memoryMb ? ["--memory", `${info.memoryMb}m`] : []), ...(gpus ? ["--gpus", gpus] : []),
        image, "-m", "/models/model.gguf", "--host", "0.0.0.0", ...serverArgs], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } });
    }
    child.stdout.on("data", d => logs.push(d));
    child.stderr.on("data", d => logs.push(d));
    const exited = new Promise(resolve => child.on("exit", (code, signal) => resolve({ code, signal })));
    child.on("error", error => logs.push(`could not start: ${error.message}`));
    const url = `http://127.0.0.1:${port}`;
    const auth = { authorization: `Bearer ${apiKey}` };

    // ready when /health says 200 (503 while the weights load); give up if it exits or takes too long
    const deadline = Date.now() + startTimeoutMs;
    let gone = null;
    exited.then(e => { gone = e; });
    for (;;) {
      if (gone) throw new Error(`the model server stopped while loading (${gone.signal ?? `exit ${gone.code}`}): ${logs.lines().slice(-4).join(" | ").slice(0, 600)}`);
      if (Date.now() > deadline) { stop(); throw new Error(`the model did not load within ${Math.round(startTimeoutMs / 1000)} s`); }
      const ok = await fetchImpl(`${url}/health`, { headers: auth, signal: AbortSignal.timeout(2000) }).then(r => r.status === 200, () => false);
      if (ok) break;
      await new Promise(r => setTimeout(r, 300));
    }

    function stop() {
      if (name) execFile(which("docker"), ["kill", name], () => {});
      child.kill("SIGTERM");
      setTimeout(() => { if (!gone) child.kill("SIGKILL"); }, 4000).unref();
      return exited;
    }

    /** One chat completion. The answer comes back in the shape the market's model listings use. */
    async function call(input, { signal = null, timeoutMs = LLAMA_DEFAULTS.callTimeoutMs } = {}) {
      const body = chatRequest(input);
      const started = Date.now();
      const res = await fetchImpl(`${url}/v1/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json", ...auth }, body: JSON.stringify({ model: "model", ...body }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`the model answered ${res.status}: ${String(data?.error?.message ?? data?.error ?? "").slice(0, 300)}`);
      const message = data.choices?.[0]?.message ?? null;
      if (typeof message?.content !== "string") throw new Error("the model returned no answer");
      return {
        output: {
          text: message.content, message: { role: "assistant", content: message.content },
          finishReason: data.choices[0].finish_reason ?? null,
          usage: data.usage ? { promptTokens: data.usage.prompt_tokens, completionTokens: data.usage.completion_tokens } : null,
          tokensPerSecond: Number(data.timings?.predicted_per_second?.toFixed?.(1)) || null,
        },
        counted: null, ms: Date.now() - started,
      };
    }

    log(`llama: ${id.slice(0, 10)}… serving on ${url} (${chosen})`);
    return { engine: "llama", runtime: chosen, call, stop, exited, logs: logs.lines };
  }

  return { id: "llama", runtime: chosen, available: !problem, problem, isolation: chosen === "process" ? "os-sandbox" : "container", start };
}
