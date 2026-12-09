// Agents the owner connects from elsewhere (docs/EXTERNAL-AGENT.md): what the gateway tells them, the mandates
// the owner signed for their session accounts, and the RMB sent to those accounts. Signing a mandate goes through
// agent/lib/ownerActions.ts ("authorize_agent"), the same code the agent's card uses.
import { GATEWAY_URL } from "../../shell/lib/config";
import { CNY_ASSET, balanceOf, getEvents, isZeroAccount, read, sameAccount, type Address } from "../../shell/lib/ledger";
import { ownsAgent } from "../../market/lib/mynode";
import { tr } from "../../shell/lib/i18n";
import { ensureDemoFunds } from "../../shell/lib/user";
import { writeExchange, type SignerClient } from "../../shell/lib/identity";

export type ConnectInfo = {
  service?: string;
  rail?: string;
  currency?: string;
  network: string;
  ledgerId?: string;
  exchange: string;
  siteUrl: string;
  settleAsset: Address | null;
  gateway: string;
  skill: string;
  /** the gateway is older than /connect and /skill.md: only /health answered */
  partial?: boolean;
};

/** What the gateway tells agents that connect from elsewhere. */
export async function loadConnect(): Promise<ConnectInfo> {
  const res = await fetch(`${GATEWAY_URL}/connect`).catch(() => null);
  if (res?.ok) return res.json();
  const health = await fetch(`${GATEWAY_URL}/health`).catch(() => null);
  if (!health?.ok) throw new Error(tr("连不上网关", "The gateway does not answer"));
  const h = await health.json();
  const ledgerId = h.ledgerId ?? h.exchange;
  return {
    network: "alipay",
    ledgerId,
    exchange: ledgerId,
    siteUrl: "",
    settleAsset: CNY_ASSET,
    gateway: GATEWAY_URL,
    skill: `${GATEWAY_URL}/skill.md`,
    partial: true,
  };
}

export type Mandate = { operator: Address; settleAsset: Address; totalLimit: bigint; perOrderLimit: bigint; dailyLimit: bigint; spent: bigint; validUntil: bigint; allowedAssetTypes: number; revoked: boolean };
export type Outside = { agentId: string; wallet: Address; mandate: Mandate; left: bigint; today: bigint; funds: bigint; active: boolean };

/** One account under one identity: its mandate, what is left, and its RMB balance. */
export async function loadMandate(agentId: string, wallet: Address): Promise<Outside> {
  const [mandate, [left, today], funds] = await Promise.all([
    read<Mandate>("getMandate", [BigInt(agentId), wallet]),
    read<[bigint, bigint]>("remainingBudget", [BigInt(agentId), wallet]),
    balanceOf(wallet),
  ]);
  return {
    agentId,
    wallet,
    mandate,
    left,
    today,
    funds,
    active: !mandate.revoked && !isZeroAccount(mandate.operator) && Number(mandate.validUntil) * 1000 > Date.now(),
  };
}

/** Every mandate `owner` signed for an account other than their own agent's, newest first (from MandateSet events). */
export async function loadOutside(owner: Address, ownAgentWallet: Address | null): Promise<Outside[]> {
  const pairs = new Map<string, { agentId: string; wallet: Address }>();
  for (const e of await getEvents()) {
    if (e.name !== "MandateSet" || sameAccount(e.args.operator, ownAgentWallet)) continue;
    pairs.set(`${e.args.buyerAgentId}:${String(e.args.operator).toLowerCase()}`, { agentId: String(e.args.buyerAgentId), wallet: String(e.args.operator) });
  }
  const mine = new Map<string, Promise<boolean>>();
  const rows = await Promise.all([...pairs.values()].map(async p => {
    if (!mine.has(p.agentId)) mine.set(p.agentId, ownsAgent(owner, p.agentId));
    return (await mine.get(p.agentId)) ? loadMandate(p.agentId, p.wallet) : null;
  }));
  return rows.filter((r): r is Outside => !!r).reverse();
}

/** Send RMB `amount` from the connected account to `to`. */
export async function sendRmb(wallet: SignerClient, to: Address, amount: bigint) {
  await ensureDemoFunds(wallet.account?.address);
  const res = await writeExchange(wallet, "transfer", [to, amount]);
  return res.hash;
}
