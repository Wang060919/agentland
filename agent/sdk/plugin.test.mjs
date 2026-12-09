import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.join(here, "plugin");

test("the Claude Code plugin starts the same market client", () => {
  const meta = JSON.parse(readFileSync(path.join(plugin, ".claude-plugin/plugin.json"), "utf8"));
  assert.equal(meta.name, "agentland");
  const mcp = JSON.parse(readFileSync(path.join(plugin, ".mcp.json"), "utf8"));
  const args = mcp.mcpServers.agentland.args;
  assert.deepEqual(args[1], "mcp");
  const script = args[0].replace("${CLAUDE_PLUGIN_ROOT}", plugin);
  assert.equal(existsSync(script), true);
  const skill = readFileSync(path.join(plugin, "skills/agentland/SKILL.md"), "utf8");
  for (const word of ["status", "search", "quote", "buy", "private key", "stay on the server"]) assert.match(skill, new RegExp(word));
});
