// A node's own identity: an Ed25519 key generated on the machine the first time it runs. It holds no money and
// signs nothing but the node's connection to the gateway, so a seller's payout key never has to be on
// the machine that runs strangers' jobs. Its account ID (al_...) is the node id.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { accountFromKey, generateSecretKey, isSecretKey } from "../ledger/crypto.mjs";

export const KEY_FILE = "exchange/compute/node.key.json";
export const CONFIG_FILE = "exchange/compute/node.config.json";

/**
 * For layouts where these files still live in compute/, move them over once so the node keeps its
 * identity and its saved options instead of starting as a new node. Returns the file's path.
 */
export function adoptLegacy(repoDir, rel) {
  const file = path.join(repoDir, rel);
  const old = path.join(repoDir, rel.replace(/^exchange\//, ""));
  if (old !== file && !existsSync(file) && existsSync(old)) {
    mkdirSync(path.dirname(file), { recursive: true });
    renameSync(old, file);
    console.warn(`已把 ${path.relative(repoDir, old)} 移到 ${rel}（仓库按模块重排过） / Moved ${path.relative(repoDir, old)} to ${rel} (the repository is now organised by module)`);
  }
  return file;
}

/** @returns {{ account, nodeId: string, created: boolean }} */
export function loadNodeIdentity(file) {
  if (existsSync(file)) {
    const { key } = JSON.parse(readFileSync(file, "utf8"));
    if (!isSecretKey(key)) throw new Error(`${file} is not a node identity; move it away to create a new one`);
    chmodSync(file, 0o600);
    const account = accountFromKey(key);
    return { account, nodeId: account.accountId, created: false };
  }
  const key = generateSecretKey();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify({ note: "This machine's Ed25519 node identity. It holds no funds; keep it private.", key }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  const account = accountFromKey(key);
  return { account, nodeId: account.accountId, created: true };
}
