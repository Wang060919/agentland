// Which agent this page talks to (docs/AGENT.md §10), and where its routes are.
//
// With AGENT_TENANTS on, one service runs Dotti and every agent whose owner enabled it (shell/lib/hosted.ts keeps
// the list). Each has its own conversations, files, computer and life under /agents/<id>/…; Dotti keeps the plain
// routes. A page talks to the agent its viewer acts as (shell/lib/account.tsx) when the service runs it. Otherwise
// it talks to Dotti: as its owner if it is theirs, else as a visitor. Dotti is the island's guide.
import { useEffect, useSyncExternalStore } from "react";
import { HOSTED_AGENT, addAgent, currentAccount, onAccount, useAccount } from "../../shell/lib/account";
import { registerAgentFor } from "../../shell/lib/agents";
import { ASSET_TYPES, CNY_ASSET, balanceOf, getExchange, parseAmount, type Address } from "../../shell/lib/ledger";
import { AGENT_URL, CLIP_PAGE, IS_LOCAL } from "../../shell/lib/config";
import { hostedNow, isRunHere, onHosted, operatorOf, refreshHosted, useHosted } from "../../shell/lib/hosted";
import { ensureDemoFunds, useUser } from "../../shell/lib/user";
import { useIdentity, writeExchange, type SignerClient } from "../../shell/lib/identity";
import { sendRmb } from "./external";

export { hostedNow, isRunHere, operatorOf, refreshHosted, useHosted };
export type { Hosted, HostedActivity, HostedAgent } from "../../shell/lib/hosted";

let talking = HOSTED_AGENT;
const subs = new Set<() => void>();

/** The agent this page talks to: the viewer's own when the service runs it, else Dotti. */
export const talkingTo = () => talking;
/** Where that agent's routes are. Dotti keeps the service's plain routes, so an older service works as before. */
export const agentBase = (id: string = talking) => (id === HOSTED_AGENT ? AGENT_URL : `${AGENT_URL}/agents/${id}`);

function pick(): string {
  const { current, agents } = currentAccount();
  const { tenants, agents: running } = hostedNow();
  if (!tenants || !current || current === HOSTED_AGENT || !agents.includes(current)) return HOSTED_AGENT;
  if (IS_LOCAL || running.some(a => a.id === current)) return current;
  return HOSTED_AGENT;
}
function retarget() {
  const next = pick();
  if (next === talking) return;
  talking = next;
  subs.forEach(fn => fn());
}

// looked at again whenever the list or the person looking (and the agent they act as) changes
let stop: (() => void) | null = null;
/** Be told when the page should talk to another agent (the viewer switched, or theirs was just enabled). */
export function onTalkingTo(fn: () => void) {
  subs.add(fn);
  if (subs.size === 1) {
    const offHosted = onHosted(retarget), offAccount = onAccount(retarget);
    stop = () => { offHosted(); offAccount(); };
    retarget();
  }
  return () => {
    subs.delete(fn);
    if (!subs.size) { stop?.(); stop = null; }
  };
}
export const useTalkingTo = () => useSyncExternalStore(onTalkingTo, talkingTo);

// ─────────────── one-step & automatic global agent provisioning ───────────────

let provisioning = false;
const provSubs = new Set<() => void>();
const setProvisioning = (v: boolean) => { if (provisioning !== v) { provisioning = v; provSubs.forEach(fn => fn()); } };
export const useProvisioningAgent = () => useSyncExternalStore(fn => { provSubs.add(fn); return () => { provSubs.delete(fn); }; }, () => provisioning);

let inFlightEnable: Promise<string> | null = null;
const autoTried = new Set<string>();

/**
 * Register (when needed), sign a budget mandate for the service's derived session key, and (when `fundSession` is on)
 * seed the session account with RMB balance so the user's global agent can immediately chat and buy skills.
 */
export async function enablePersonalAgent(opts: {
  wallet: SignerClient;
  address: Address;
  userName?: string | null;
  existingAgentId?: string | null;
  fundSession?: boolean;
}): Promise<string> {
  if (inFlightEnable) return inFlightEnable;
  setProvisioning(true);
  inFlightEnable = (async () => {
    const { wallet, address, userName, existingAgentId, fundSession = IS_LOCAL } = opts;
    await ensureDemoFunds(address);
    let id = existingAgentId ?? null;
    if (!id) {
      id = await registerAgentFor(wallet, {
        name: userName ? `${userName}'s agent` : "My Agent",
        description: "Lives in the AgentLand world.",
        type: "buyer",
      });
      const added = await addAgent(id);
      if (!added.ok) throw new Error(added.message);
    }
    const op = await operatorOf(id);
    if (op) {
      if (!op.enabled) {
        const validUntil = BigInt(Math.floor(Date.now() / 1000) + 30 * 86400);
        const allTypes = (1 << ASSET_TYPES.length) - 1;
        await writeExchange(wallet, "setMandate", [
          BigInt(id), op.operator, CNY_ASSET,
          parseAmount("50", CNY_ASSET), parseAmount("5", CNY_ASSET), parseAmount("20", CNY_ASSET),
          validUntil, allTypes,
        ]);
      }
      if (fundSession) {
        const [sessionBal, ownerBal] = await Promise.all([
          balanceOf(op.operator).catch(() => null),
          balanceOf(address).catch(() => null),
        ]);
        const target = parseAmount("10", CNY_ASSET);
        if (sessionBal !== null && ownerBal !== null && sessionBal < parseAmount("2", CNY_ASSET) && ownerBal >= target) {
          await sendRmb(wallet, op.operator, target).catch(() => {});
        }
      }
      await operatorOf(id, true).catch(() => null);
    }
    await refreshHosted();
    window.setTimeout(refreshHosted, 2000);
    window.setTimeout(refreshHosted, 4500);
    return id;
  })().finally(() => {
    inFlightEnable = null;
    setProvisioning(false);
  });
  return inFlightEnable;
}

/**
 * On the local demo ledger with multi-tenant agents enabled, every signed-in world user automatically gets a working,
 * funded personal global agent (including right after `npm run local` restarts with a fresh ledger).
 */
export function useAutoEnableAgent() {
  const identity = useIdentity();
  const account = useAccount();
  const hosted = useHosted();
  const me = useUser();

  useEffect(() => {
    if (!IS_LOCAL || CLIP_PAGE) return;
    if (!hosted.ready || !hosted.tenants) return;
    if (!identity.personal || !identity.wallet || !identity.address) return;
    if (!account.ready) return;
    const current = account.current;
    // Already owns Dotti or an enabled hosted agent — also top up session account once if its balance is 0 after restart
    const enabledHere = !!current && (current === HOSTED_AGENT || hosted.agents.some(a => a.id === current));
    let cancelled = false;
    (async () => {
      const exchange = await getExchange().catch(() => null);
      if (!exchange || cancelled) return;
      const key = `${exchange.toLowerCase()}|${identity.address!.toLowerCase()}|${enabledHere ? `fund:${current}` : "provision"}`;
      if (autoTried.has(key)) return;
      autoTried.add(key);
      const lockKey = `al.autoEnable:${exchange.toLowerCase()}:${identity.address!.toLowerCase()}`;
      try {
        const recent = Number(localStorage.getItem(lockKey) ?? 0);
        if (recent && Date.now() - recent < 25_000) return;
        localStorage.setItem(lockKey, String(Date.now()));
      } catch { /* storage blocked */ }
      try {
        await enablePersonalAgent({
          wallet: identity.wallet!,
          address: identity.address!,
          userName: me.user?.name ?? null,
          existingAgentId: current,
          fundSession: true,
        });
      } catch {
        // Leave manual button available if anything failed
      }
    })();
    return () => { cancelled = true; };
  }, [hosted.ready, hosted.tenants, hosted.agents, identity.personal, identity.wallet, identity.address, account.ready, account.current, me.user?.name]);
}
