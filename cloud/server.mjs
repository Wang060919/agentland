// The model cloud on its own: `npm run cloud`. Use this on a machine with GPUs that serves models for a gateway
// somewhere else; `npm run local` already starts one in-process.
//
//   CLOUD_PORT        default 8790
//   CLOUD_HOST        default all interfaces (127.0.0.1: this machine only)
//   CLOUD_TOKEN       what the gateway sends on /internal/* (required; at least 16 characters). Give the gateway
//                     the same value with CLOUD_URL.
//   CLOUD_STATE_DIR   default cloud/.state/standalone
//   CLOUD_MAX_GB      largest upload, default 20      CLOUD_MEMORY_MB  what loaded models may use together
//   CLOUD_IDLE_MINUTES  unload after this long without a call, default 10
//   CLOUD_LLAMA_RUNTIME / CLOUD_PYTHON_RUNTIME   process (macOS sandbox) or docker
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createCloud, listen } from "./service.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Options from the environment, shared with stack/ (which starts the cloud next to the gateway). */
export function cloudOptions(env, { stateName = "standalone" } = {}) {
  const num = v => (v === undefined || v === "" ? undefined : Number(v));
  return {
    stateDir: path.resolve(env.CLOUD_STATE_DIR || path.join(HERE, ".state", stateName)),
    maxBytes: num(env.CLOUD_MAX_GB) ? num(env.CLOUD_MAX_GB) * 1e9 : undefined,
    memoryBudgetMb: num(env.CLOUD_MEMORY_MB),
    idleMs: num(env.CLOUD_IDLE_MINUTES) ? num(env.CLOUD_IDLE_MINUTES) * 60_000 : undefined,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  if (!env.CLOUD_TOKEN || env.CLOUD_TOKEN.length < 16) {
    console.error("Set CLOUD_TOKEN (at least 16 characters): the gateway sends it to use the models. Example:\n\n  CLOUD_TOKEN=$(openssl rand -hex 24) npm run cloud\n");
    process.exit(1);
  }
  const cloud = createCloud({ ...cloudOptions(env), token: env.CLOUD_TOKEN, log: console.warn });
  const port = Number(env.CLOUD_PORT || 8790);
  await listen(cloud.handler, port, env.CLOUD_HOST || undefined);
  const engines = Object.entries(cloud.engines).map(([k, e]) => `${k}: ${e.available ? `${e.runtime} (${e.isolation})` : `off — ${e.problem}`}`).join(" · ");
  console.log(`AgentLand model cloud on http://${env.CLOUD_HOST || "0.0.0.0"}:${port}\n  ${engines}\n  state ${cloudOptions(env).stateDir}\nCtrl+C to stop.`);
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, async () => { await cloud.close(); process.exit(0); });
}
