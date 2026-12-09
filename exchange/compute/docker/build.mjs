// Build the container images for CLI harnesses: the published npm packages at pinned versions, unmodified.
//   npm run compute:images -- codex opencode
//   APT_MIRROR=mirrors.aliyun.com npm run compute:images -- codex     # when deb.debian.org is slow
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_HARNESSES } from "../harness.mjs";

export const PACKAGES = {
  codex: { npm: "@openai/codex", version: "0.172.0", bin: "codex" },
  opencode: { npm: "opencode-ai", version: "1.19.6", bin: "opencode" },
};

const ids = process.argv.slice(2);
if (!ids.length || ids.some(id => !Object.hasOwn(PACKAGES, id))) {
  console.error(`要构建哪些？ / Which ones? npm run compute:images -- ${Object.keys(PACKAGES).join(" ")}`);
  process.exit(1);
}
for (const id of ids) {
  const { npm, version, bin } = PACKAGES[id], image = CLI_HARNESSES[id].image;
  console.log(`\n${image}:${version}`);
  const args = ["build", "-t", `${image}:${version}`, "-t", image, "--build-arg", `PACKAGE=${npm}@${version}`, "--build-arg", `BIN=${bin}`];
  if (process.env.APT_MIRROR) args.push("--build-arg", `APT_MIRROR=${process.env.APT_MIRROR}`);
  const r = spawnSync("docker", [...args, path.dirname(fileURLToPath(import.meta.url))], { stdio: "inherit" });
  if (r.status !== 0) { console.error(`✗ ${id} 没有构建成功 / was not built`); process.exit(1); }
}
