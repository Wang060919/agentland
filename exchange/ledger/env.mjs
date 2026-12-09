// Workspace path and .env loader for Node services.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export function parseEnvValue(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  if (s.startsWith('"') || s.startsWith("'")) {
    const q = s[0];
    const m = s.match(new RegExp(`^${q}([\\s\\S]*?)${q}(?:\\s+#.*)?$`));
    return m ? m[1] : s.slice(1);
  }
  if (s.startsWith("#")) return "";
  return s.replace(/\s+#.*$/, "").trim();
}

export function loadEnv(extra = {}) {
  const env = { ...process.env };
  const file = path.join(REPO_DIR, ".env");
  if (existsSync(file)) {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !(m[1] in env)) {
        env[m[1]] = parseEnvValue(m[2]);
      }
    }
  }
  return { ...env, ...extra };
}
