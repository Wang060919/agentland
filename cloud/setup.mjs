// Prepare this machine to host models: `npm run cloud:setup`.
//   · the Python environment model packages run in (cloud/.runtime/python, from cloud/engines/python/requirements.txt)
//   · checks that llama.cpp's server is there for GGUF chat models (brew install llama.cpp)
// On a Linux host the engines run in Docker instead; see docs/MODEL-CLOUD.md.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PYTHON_DEFAULTS } from "./engines/python.mjs";
import { which } from "./sandbox.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const venv = process.env.CLOUD_PYTHON_VENV || PYTHON_DEFAULTS.venv;
const requirements = path.join(HERE, "engines", "python", "requirements.txt");

const version = bin => { try { return execFileSync(bin, ["-c", "import sys; print('%d.%d' % sys.version_info[:2])"], { encoding: "utf8" }).trim(); } catch { return null; } };
// torch and onnxruntime publish wheels for these
const candidates = ["python3.12", "python3.11", "python3.13", "python3"].map(b => ({ bin: which(b) })).filter(c => c.bin).map(c => ({ ...c, version: version(c.bin) })).filter(c => ["3.11", "3.12", "3.13"].includes(c.version));
if (!existsSync(path.join(venv, "bin", "python"))) {
  const py = candidates[0];
  if (!py) { console.error("需要 Python 3.11–3.13 / Python 3.11–3.13 is needed (brew install python@3.12)"); process.exit(1); }
  console.log(`创建 Python 环境 / creating the Python environment with ${py.bin} (${py.version}) → ${path.relative(process.cwd(), venv)}`);
  execFileSync(py.bin, ["-m", "venv", venv], { stdio: "inherit" });
}
const pip = path.join(venv, "bin", "pip");
console.log("安装模型包可用的库 / installing what model packages may import (numpy, onnxruntime, opencv, rtmlib, torch)…");
const r = spawnSync(pip, ["install", "--disable-pip-version-check", "-r", requirements], { stdio: "inherit" });
if (r.status !== 0) { console.error("pip 安装失败 / pip install failed"); process.exit(r.status ?? 1); }
const llama = process.env.LLAMA_SERVER || which("llama-server");
console.log(`
Python 引擎 / python engine   ${path.join(venv, "bin", "python")}
llama.cpp 引擎 / llama engine   ${llama ?? "未安装 / not installed — brew install llama.cpp (macOS)"}
完成 / done. npm run local 会自动带上推理云 / starts the model cloud with it, or alone: CLOUD_TOKEN=… npm run cloud`);
