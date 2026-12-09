// "My computer": everything an owner needs before their own agent can send a coding job to their
// own machine, paid by their own account. See docs/COMPUTE-LOOP.md §5 for why the same account must own all of it.
import { CNY_ASSET, balanceOf, encodeWire, isZeroAccount, read, sameAccount, type Address, type CatalogItem } from "../../shell/lib/ledger";
import { GATEWAY_URL } from "../../shell/lib/config";
import { loadCatalog } from "../../shell/lib/data";
import { tr } from "../../shell/lib/i18n";
import { saveAgent, savedAgents } from "../../shell/lib/account";
import { jobFilePayload, type JobFile } from "./jobFiles";
import { type SignerClient } from "../../shell/lib/identity";
import { registerAgentFor } from "../../shell/lib/agents";

export const DEMO_CREDIT_CLAIM = 100_000_000n; // ¥100.00 RMB per demo credit claim

// Which agents this wallet uses here: kept by the shared account (it also offers them in the account menu).
export { savedAgents, saveAgent, type AgentRole, type MyAgents } from "../../shell/lib/account";
import { ownerOf, type AgentRole } from "../../shell/lib/account";

/** True / false when the ledger answers (read fresh); an agent that does not exist is simply not yours. */
export async function ownsAgent(address: Address, id: string): Promise<boolean> {
  return sameAccount(await ownerOf(id, 0), address);
}

const CARD: Record<AgentRole, { name: string; description: string }> = {
  seller: { name: "My computer", description: "Sells compute on its owner's machine" },
  buyer: { name: "My coding agent", description: "Sends coding jobs to its owner's machine" },
};

/** The buyer agent this wallet pays as. A customer does not use Dotti: the first purchase registers an agent this wallet owns. */
export async function buyerAgentFor(wallet: SignerClient): Promise<bigint> {
  const address = (wallet.account.accountId || wallet.account.address) as Address;
  let id = savedAgents(address).buyer;
  if (!id || !(await ownsAgent(address, id))) {
    id = await registerAgent(wallet, "buyer", { name: "Customer", description: "Buys on AgentLand with its own account" });
    saveAgent(address, "buyer", id);
  }
  return BigInt(id);
}

/** Register a new agent identity owned by the connected account. Returns its id. */
export const registerAgent = (wallet: SignerClient, role: AgentRole, about: { name: string; description: string } = CARD[role]): Promise<string> =>
  registerAgentFor(wallet, { ...about, type: role === "seller" ? "provider" : "buyer" });

export async function claimDemoCredit(wallet: SignerClient, _asset: Address = CNY_ASSET) {
  const accountId = (wallet.account.accountId || wallet.account.address) as Address;
  const res = await fetch(`${GATEWAY_URL}/ledger/demo-credit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(encodeWire({ accountId, amount: DEMO_CREDIT_CLAIM })),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body?.message || body?.error || tr(`领取体验额度失败（${res.status}）`, `Failed to claim demo credit (${res.status})`));
  }
  return body;
}

export type MySetup = { balance: bigint; settleAsset: Address; listings: (CatalogItem & { sellerAgentId: string })[] };

/** Balances, and the compute listings this wallet published that a machine stands behind. */
export async function loadSetup(address: Address): Promise<MySetup> {
  const { listings } = await loadCatalog();
  const settleAsset = (listings.find(l => l.settleAsset && !isZeroAccount(l.settleAsset))?.settleAsset ?? CNY_ASSET) as Address;
  const nodes = listings.filter(l => l.custom?.kind === "node" && l.assetType === "Compute" && l.ledgerListingId);
  const [balance, ledgerListings] = await Promise.all([
    balanceOf(address),
    Promise.all(nodes.map(l => read<{ provider: Address; providerAgentId: bigint; active: boolean }>("getListing", [BigInt(l.ledgerListingId!)]))),
  ]);
  const mine = nodes
    .map((l, i) => ({ ...l, sellerAgentId: String(ledgerListings[i].providerAgentId), provider: ledgerListings[i].provider, active: ledgerListings[i].active }))
    .filter(l => l.active && sameAccount(l.provider, address))
    .sort((a, b) => Number(b.ledgerListingId) - Number(a.ledgerListingId));
  return { balance, settleAsset, listings: mine };
}

/** A coding job on the owner's own plan. The node refuses it unless this wallet owns the node. */
export const planJob = (task: string, files: JobFile[]) =>
  ({ kind: "agent", harness: "codex", model: { source: "plan" }, task, files: files.map(jobFilePayload) });
