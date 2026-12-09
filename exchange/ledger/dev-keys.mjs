// Deterministic local development Ed25519 keys for AgentLand's native Alipay Escrow Ledger.
// Browser-safe (zero Node imports); NEVER use these keys for production funds.
import { accountFromKey, deriveDevKey } from "./crypto.mjs";

export const DEV_KEYS = {
  platform: deriveDevKey("platform"),
  provider: deriveDevKey("provider"),
  buyerOwner: deriveDevKey("buyerOwner"),
  operator: deriveDevKey("operator"),
  collaborator: deriveDevKey("collaborator"),
  fakeProvider: deriveDevKey("fakeProvider"),
  hosting: deriveDevKey("hosting"),
  creator: deriveDevKey("creator"),
};

export const DEV_ACCOUNTS = Object.fromEntries(
  Object.entries(DEV_KEYS).map(([role, key]) => [role, accountFromKey(key)]),
);

export const AGENT_IDS = {
  provider: 1n,
  buyer: 2n,
  fakeProvider: 3n,
  auditor: 4n,
  creator: 5n,
};
