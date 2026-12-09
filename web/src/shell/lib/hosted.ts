// Which agents this site's agent service runs (docs/AGENT.md §10). A fact about the whole site, like who owns what
// (account.tsx): the account panel, the world and My Agent all show it.
//
// With AGENT_TENANTS on, one service runs Dotti, the platform's own agent, and every agent whose owner signed a
// budget for its session key. Off (or an older service) there is Dotti only, and nothing here changes anything.
// Which of them a page talks to is agent/lib/hosted.ts's to say.
import { useSyncExternalStore } from "react";
import { HOSTED_AGENT, currentAccount, onAccount } from "./account";
import { isAccountId, type Address } from "./ledger";
import { AGENT_URL, CLIP_PAGE, IS_LOCAL } from "./config";

/** What it is doing, as anybody may see it: never its conversations or files. */
export type HostedActivity = { type: string; at: string; since: number; line: { zh: string; en: string }; doing?: string };
export type HostedAgent = {
  id: string;
  name: string;
  /** the look its owner gave it, or null for the default one */
  avatar: string | null;
  owner: string | null;
  activity: HostedActivity | null;
  /** nobody has used it for a while: it rests at home until somebody does */
  asleep: boolean;
  /** Dotti, the platform's own agent */
  platform: boolean;
};
export type Hosted = {
  /** the service runs more than Dotti (AGENT_TENANTS=on) */
  tenants: boolean;
  /** Dotti first, then every agent its owner enabled */
  agents: HostedAgent[];
  /** the service has been asked at least once */
  ready: boolean;
};

let hosted: Hosted = { tenants: false, agents: [], ready: false };
const subs = new Set<() => void>();
const isId = (v: unknown): v is string => typeof v === "string" && /^\d{1,30}$/.test(v);
const text = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");

export const hostedNow = () => hosted;
/** Does this site's agent service run agent `id`? Dotti always; others once their owner enabled them. */
export const isRunHere = (id: string | null | undefined) => !!id && (id === HOSTED_AGENT || hosted.agents.some(a => a.id === id));

function read(a: any): HostedAgent {
  const life = a?.life && typeof a.life === "object" ? a.life : null;
  const act = life?.activity && typeof life.activity === "object" ? life.activity : null;
  return {
    id: a.id,
    name: text(a.name, 80) || `Agent #${a.id}`,
    avatar: typeof a.avatar === "string" && a.avatar.startsWith("/agents/") ? `${AGENT_URL}${a.avatar}` : null,
    owner: typeof a.owner === "string" && isAccountId(a.owner) ? a.owner : null,
    activity: act ? { type: text(act.type, 20), at: text(act.at, 80), since: Number(act.since) || 0, line: { zh: text(act.line?.zh), en: text(act.line?.en) }, ...(typeof act.doing === "string" && { doing: text(act.doing, 20) }) } : null,
    asleep: life?.asleep === true,
    platform: a.platform === true,
  };
}

let asking: Promise<Hosted> | null = null;
/** Ask the service again now, e.g. right after an owner signed a budget: the agent wakes within seconds. */
export function refreshHosted(): Promise<Hosted> {
  if (CLIP_PAGE) return Promise.resolve(hosted); // the recording keeps the island it was recorded with
  return (asking ??= (async () => {
    try {
      const res = await fetch(`${AGENT_URL}/agents`);
      // an older service, or one with AGENT_TENANTS off, has no such route (it answers 404, or asks for a sign-in
      // as it does for every route it does not know): it runs Dotti only
      if (res.ok) {
        const body = await res.json();
        const agents = (Array.isArray(body?.agents) ? body.agents : []).filter((a: any) => isId(a?.id)).map(read);
        hosted = { tenants: true, agents, ready: true };
      } else if (res.status === 404 || res.status === 401 || res.status === 403) hosted = { tenants: false, agents: [], ready: true };
      else if (!hosted.ready) hosted = { ...hosted, ready: true };
    } catch { if (!hosted.ready) hosted = { ...hosted, ready: true }; } // offline: keep what was known
    subs.forEach(fn => fn());
    return hosted;
  })().finally(() => { asking = null; }));
}

// asked while anybody listens, and whenever the person looking or their agents change: every 10 s where the service
// runs several, every minute where it runs Dotti only (the switch is not turned often)
let timer = 0, round = 0, stopAccount: (() => void) | null = null;
const again = (r: number) => { timer = window.setTimeout(() => { void refreshHosted().finally(() => { if (r === round) again(r); }); }, hosted.tenants ? 10_000 : IS_LOCAL ? 4_000 : 60_000); };
if (!CLIP_PAGE && typeof window !== "undefined") {
  window.addEventListener("focus", () => { void refreshHosted(); });
}
/** Be told when the list changes. It is read again and again while anybody listens. */
export function onHosted(fn: () => void) {
  subs.add(fn);
  if (subs.size === 1) {
    void refreshHosted();
    again(++round);
    let last = "";
    stopAccount = onAccount(() => {
      const { address, agents } = currentAccount();
      const now = `${address}|${agents.join(",")}`;
      if (now !== last) { last = now; refreshHosted(); }
    });
  }
  return () => {
    subs.delete(fn);
    if (!subs.size) { round++; window.clearTimeout(timer); stopAccount?.(); stopAccount = null; }
  };
}
export const useHosted = () => useSyncExternalStore(onHosted, hostedNow);

/** The session key an owner signs a budget for to enable agent `id`, and whether it runs here already. Null where the service runs Dotti only. */
export async function operatorOf(id: string, check = false): Promise<{ operator: Address; enabled: boolean } | null> {
  if (!isId(id)) return null;
  const res = await fetch(`${AGENT_URL}/agents/${id}/operator${check ? "?check=1" : ""}`);
  if (!res.ok) return null;
  const body = await res.json().catch(() => ({}));
  return typeof body.operator === "string" && isAccountId(body.operator) ? { operator: body.operator, enabled: body.enabled === true } : null;
}
