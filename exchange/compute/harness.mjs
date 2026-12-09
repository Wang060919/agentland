// Agent harnesses a compute node can run for a buyer's task.
//
//   builtin        a small tool loop in the worker, speaking the OpenAI chat-completions protocol:
//                  DeepSeek, OpenAI, Kimi, GLM, Qwen, any compatible gateway, or a model the seller
//                  hosts (Ollama, vLLM, llama.cpp). The model is called from the worker; the commands
//                  it asks for run in the sandbox with no network at all.
//   CLI harnesses  an agent program run as published, inside the sandbox, with outbound network so it
//                  can reach its model: Claude Code, Codex, Gemini CLI, opencode, Kimi — or any other
//                  command the seller configures ("custom").
//
// The model account is always the buyer's own (or the seller's self-hosted model for `builtin`):
// see compliance.mjs. A CLI harness gets only the credentials the buyer sent for this job.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { redact } from "./plans.mjs";
import { collectOutputs, hasDockerImage, insideJob } from "./sandbox.mjs";

const bi = (zh, en) => ({ zh, en });
const which = bin => { for (const d of (process.env.PATH ?? "").split(path.delimiter)) { const f = path.join(d, bin); if (existsSync(f)) return realpathSync(f); } return null; };

/** Claude Code as published by Anthropic: on PATH, or the binary that ships with the Agent SDK. */
function claudeBinary() {
  const onPath = which("claude");
  if (onPath) return onPath;
  try {
    const require = createRequire(import.meta.url);
    const pkg = path.dirname(require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`));
    return existsSync(path.join(pkg, "claude")) ? path.join(pkg, "claude") : null;
  } catch { return null; }
}

const instructions = inputs => `You are working for a buyer inside an isolated sandbox. The current directory is your workspace: in/ holds the files the buyer sent${inputs.length ? ` (${inputs.join(", ")})` : " (it is empty)"}, and every deliverable must be written to out/. Do the task completely, then reply with a short summary of the result and the names of the files you wrote. Reply in the language of the task.`;

/**
 * CLI harnesses. `protocol` is the API the program speaks, so the buyer knows what endpoint to bring.
 * `verified` says whether this adapter has been run end to end in this repository's tests.
 */
export const CLI_HARNESSES = {
  "claude-code": {
    label: "Claude Code", protocol: "anthropic", verified: true, image: "agentland/harness-claude-code", command: "claude",
    // Anthropic's conditions for running Claude Code in someone else's sandbox: Commercial Terms accepted by
    // the host, the unmodified binary, and the end user's own credentials billed to them (compliance.mjs).
    requires: "acceptedCommercialTerms",
    bin: claudeBinary,
    argv: ({ task, turns, model, inputs }) => ["-p", `${instructions(inputs)}\n\nTask: ${task}`, "--output-format", "json", "--max-turns", String(turns), "--dangerously-skip-permissions", ...(model ? ["--model", model] : [])],
    env: ({ baseUrl, apiKey, model }) => ({
      ...(baseUrl && !/api\.anthropic\.com/.test(baseUrl) ? { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: apiKey } : { ANTHROPIC_API_KEY: apiKey }),
      ...(model && { ANTHROPIC_MODEL: model, ANTHROPIC_DEFAULT_HAIKU_MODEL: model, ANTHROPIC_SMALL_FAST_MODEL: model }),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1",
    }),
    parse: stdout => { try { const r = JSON.parse(stdout.trim().split("\n").at(-1)); return { text: String(r.result ?? ""), turns: r.num_turns ?? null, ok: r.subtype === "success" && !r.is_error, usage: r.usage ?? null }; } catch { return { text: stdout.trim(), turns: null, ok: null }; } },
  },
  codex: {
    label: "OpenAI Codex CLI", protocol: "openai", verified: false, image: "agentland/harness-codex",
    bin: () => which("codex"),
    argv: ({ task, model, inputs }) => ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox", "--ephemeral", "--ignore-user-config", ...(model ? ["-m", model] : []), `${instructions(inputs)}\n\nTask: ${task}`],
    // on the owner's plan the login is a file in the job directory (plans.mjs) and no key is set
    env: ({ baseUrl, apiKey, plan }) => plan ? { CODEX_HOME: "/work/.codex" } : { CODEX_API_KEY: apiKey, OPENAI_API_KEY: apiKey, ...(baseUrl && !/api\.openai\.com/.test(baseUrl) && { OPENAI_BASE_URL: baseUrl }) },
    parse: stdout => ({ text: stdout.trim(), turns: null, ok: null }),
  },
  gemini: {
    label: "Gemini CLI", protocol: "google", verified: false, image: "agentland/harness-gemini",
    bin: () => which("gemini"),
    argv: ({ task, model, inputs }) => ["--yolo", ...(model ? ["-m", model] : []), "-p", `${instructions(inputs)}\n\nTask: ${task}`],
    env: ({ apiKey }) => ({ GEMINI_API_KEY: apiKey }),
    parse: stdout => ({ text: stdout.trim(), turns: null, ok: null }),
  },
  opencode: {
    label: "opencode", protocol: "any", verified: false, image: "agentland/harness-opencode",
    bin: () => which("opencode"),
    argv: ({ task, model, inputs }) => ["run", ...(model ? ["-m", model] : []), `${instructions(inputs)}\n\nTask: ${task}`],
    // opencode reads the provider's own variable; the buyer names it with model.keyEnv (e.g. DEEPSEEK_API_KEY)
    // — and only a name of that shape: a buyer must not be able to set PATH, LD_PRELOAD and the like
    env: ({ apiKey, keyEnv }) => {
      const name = keyEnv || "OPENAI_API_KEY";
      if (!/^[A-Z][A-Z0-9_]*_API_KEY$/.test(name)) throw new Error(`model.keyEnv must look like DEEPSEEK_API_KEY, got ${String(name).slice(0, 40)}`);
      return { [name]: apiKey };
    },
    parse: stdout => ({ text: stdout.trim(), turns: null, ok: null }),
  },
  kimi: {
    label: "Kimi CLI", protocol: "openai", verified: false, image: "agentland/harness-kimi",
    bin: () => which("kimi"),
    argv: ({ task, inputs }) => ["--yolo", "-p", `${instructions(inputs)}\n\nTask: ${task}`],
    env: ({ baseUrl, apiKey }) => ({ KIMI_API_KEY: apiKey, MOONSHOT_API_KEY: apiKey, ...(baseUrl && { KIMI_BASE_URL: baseUrl }) }),
    parse: stdout => ({ text: stdout.trim(), turns: null, ok: null }),
  },
};

/**
 * Which harnesses this node offers. `builtin` is always there; a CLI harness is offered when the seller
 * enabled it, its conditions are met and it is really there: its image (docker) or its program.
 * @param {(image: string) => boolean} [hasImage]
 * @param {object} config   { [id]: { enabled, bin?, acceptedCommercialTerms?, argv?, env? } }; `custom` entries carry their own argv template
 */
export function availableHarnesses(config = {}, runtime = "seatbelt", { images = {}, hasImage = hasDockerImage } = {}) {
  const out = { builtin: { label: "Built-in tool loop (OpenAI-compatible)", protocol: "openai", verified: true } };
  for (const [id, h] of Object.entries(CLI_HARNESSES)) {
    const c = config[id];
    if (!c?.enabled) continue;
    if (h.requires && !c[h.requires]) continue;
    if (runtime === "docker" && !hasImage(images[id] ?? h.image)) continue;
    const bin = runtime === "docker" ? h.command ?? id : c.bin ?? h.bin();
    if (!bin) continue;
    out[id] = { label: h.label, protocol: h.protocol, verified: h.verified, bin };
  }
  for (const [id, c] of Object.entries(config)) {
    if (CLI_HARNESSES[id] || id === "builtin" || !c?.enabled || !Array.isArray(c.argv)) continue;
    // a seller-defined harness: argv template with {task} and {model}, env names mapped from the buyer's model
    out[id] = { label: c.label ?? id, protocol: c.protocol ?? "any", verified: false, bin: c.bin ?? c.argv[0], custom: c };
  }
  return out;
}

/** Run a CLI harness inside the sandbox with outbound network and only the buyer's credentials. */
export async function runCliHarness({ sandbox, harnessId, harness, job, task, model, turns = 12, timeoutMs, signal = null, secrets = [], onStep = () => {} }) {
  const inputs = job.inputs ?? [];
  let argv, env, parse;
  if (harness.custom) {
    const fill = s => String(s).replaceAll("{task}", `${instructions(inputs)}\n\nTask: ${task}`).replaceAll("{model}", model.model ?? "");
    argv = harness.custom.argv.slice(1).map(fill);
    env = Object.fromEntries(Object.entries(harness.custom.env ?? {}).map(([k, v]) => [k, v === "{apiKey}" ? model.apiKey : v === "{baseUrl}" ? model.baseUrl : fill(v)]));
    parse = stdout => ({ text: stdout.trim(), turns: null, ok: null });
  } else {
    const h = CLI_HARNESSES[harnessId];
    argv = h.argv({ task, turns, model: model.model, inputs });
    env = h.env(model);
    parse = h.parse;
  }
  onStep({ at: Date.now(), tool: harnessId, label: bi(`在沙箱里启动 ${harness.label}`, `Starting ${harness.label} in the sandbox`) });
  const r = await sandbox.exec({ jobDir: job.dir, argv: [harness.bin, ...argv], toolchain: harnessId, env, network: "egress", timeoutMs, signal });
  if (signal?.aborted) throw new Error("cancelled by the buyer");
  const parsed = parse(r.stdout);
  if (r.timedOut) throw new Error(`not finished within ${Math.round(timeoutMs / 1000)}s`);
  if (r.code !== 0 || parsed.ok === false) throw new Error(`${harness.label} exited with code ${r.code}: ${redact(parsed.text || r.stderr || r.stdout, secrets).slice(-400)}`); // redact before cutting: half a key is still a leak
  return { text: parsed.text, turns: parsed.turns, usage: parsed.usage ?? null, seconds: r.seconds };
}

// ─────────────────────────────── builtin loop ───────────────────────────────

const TOOLS = [
  { type: "function", function: { name: "sh", description: "Run a shell command in the workspace (no network). Returns exit code, stdout and stderr. python3 and standard Unix tools are available.", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } } },
  { type: "function", function: { name: "read_file", description: "Read a text file from the workspace, e.g. in/data.csv.", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } },
  { type: "function", function: { name: "write_file", description: "Write a text file in the workspace. Deliverables go to out/, e.g. out/report.md.", parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } } },
];
const STEP = {
  sh: a => bi(`在沙箱里执行：${String(a.command ?? "").slice(0, 60)}`, `Running in the sandbox: ${String(a.command ?? "").slice(0, 60)}`),
  read_file: a => bi(`读取 ${a.path}`, `Reading ${a.path}`),
  write_file: a => bi(`写入 ${a.path}`, `Writing ${a.path}`),
};

/**
 * The built-in agent: the model is called from here (the worker), its tool calls run in the sandbox.
 * @param {object} p
 * @param {{baseUrl, apiKey, model}} p.model   who answers: the buyer's endpoint, or the seller's self-hosted one
 */
export async function runBuiltinAgent({ sandbox, job, task, model, turns = 12, deadline, onStep = () => {}, signal, fetchImpl = fetch }) {
  const url = /\/chat\/completions$/.test(model.baseUrl) ? model.baseUrl : `${model.baseUrl}/chat/completions`;
  const messages = [
    { role: "system", content: `${instructions(job.inputs ?? [])} You have three tools: sh (shell in the workspace, no network), read_file, write_file. Use paths relative to the workspace. You have at most ${turns} turns.` },
    { role: "user", content: String(task) },
  ];
  const usage = { inputTokens: 0, outputTokens: 0 };
  const tools = {
    sh: async ({ command }) => { const r = await sandbox.exec({ jobDir: job.dir, argv: ["sh", "-c", String(command ?? "")], timeoutMs: Math.max(1000, Math.min(60_000, deadline - Date.now())) }); return { exitCode: r.code, stdout: r.stdout.slice(0, 8000), stderr: r.stderr.slice(0, 2000), ...(r.timedOut && { timedOut: true }) }; },
    read_file: async ({ path: rel }) => readFileSync(insideJob(job.dir, rel), "utf8").slice(0, 20_000),
    write_file: async ({ path: rel, content }) => { writeFileSync(insideJob(job.dir, rel), String(content ?? "")); return { written: rel, bytes: Buffer.byteLength(String(content ?? "")) }; },
  };
  for (let turn = 1; turn <= turns; turn++) {
    if (signal?.aborted) throw new Error("cancelled by the buyer");
    if (Date.now() > deadline) throw new Error("not finished within the time paid for");
    const res = await fetchImpl(url, {
      method: "POST", signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${model.apiKey}` },
      body: JSON.stringify({ model: model.model, messages, tools: TOOLS, temperature: 0 }),
    });
    if (!res.ok) throw new Error(`the model endpoint answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    usage.inputTokens += data.usage?.prompt_tokens ?? 0;
    usage.outputTokens += data.usage?.completion_tokens ?? 0;
    const message = data.choices?.[0]?.message;
    if (!message) throw new Error("the model endpoint returned no message");
    messages.push(message);
    if (!message.tool_calls?.length) return { text: String(message.content ?? "").trim(), turns: turn, usage };
    for (const call of message.tool_calls) {
      let args = {}, result;
      try { args = JSON.parse(call.function?.arguments || "{}"); } catch { /* the model sent broken JSON: report it back */ }
      const name = call.function?.name;
      onStep({ at: Date.now(), tool: name, label: (STEP[name] ?? (() => bi(String(name), String(name))))(args) });
      try { result = tools[name] ? await tools[name](args) : { error: `no tool named ${name}` }; } catch (error) { result = { error: error.message }; }
      messages.push({ role: "tool", tool_call_id: call.id, content: typeof result === "string" ? result : JSON.stringify(result) });
    }
  }
  throw new Error(`not finished within ${turns} turns`);
}

export { collectOutputs };
