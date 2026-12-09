// Who is looking, and which agents are theirs (docs/GAME.md §2).
//
// Ownership is always read from the ledger's identity registry (`ownerOfAgent`). What this browser
// remembers — agents registered or added here, the one last chosen — only says which numbers to ask about.
// Everything remembered is filed under the account ID, so two people on one computer, or one person with
// two accounts, never see each other's choices.
import { useEffect, useState, useSyncExternalStore } from "react";
import { AGENT_IDS } from "@devkeys";
import { getEvents, isZeroAccount, ownerOfAgent, sameAccount, type Address, type LedgerEvent } from "./ledger";
import { IS_LOCAL } from "./config";
import { tr } from "./i18n";
import { HOSTED_AGENT_ID, currentViewer, onViewer } from "./identity";

/** The agent this site's agent service runs, as text (see HOSTED_AGENT_ID). */
export const HOSTED_AGENT = String(HOSTED_AGENT_ID);

export const sameAddress = (a?: string | null, b?: string | null) => sameAccount(a, b);
const sameOpt = (a?: string | null, b?: string | null) => (!a && !b) || sameAccount(a, b);
const isId = (id: string) => /^\d{1,30}$/.test(id);

// ─────────────── owners ───────────────

const owners = new Map<string, { owner: Address | null; at: number }>();
const asking = new Map<string, Promise<Address | null>>();
const ownerSubs = new Set<() => void>();
// a town can hold hundreds of agents: ask the gateway a few at a time
let inFlight = 0;
const queue: (() => void)[] = [];
const slot = () => (inFlight < 6 ? (inFlight++, Promise.resolve()) : new Promise<void>(go => queue.push(() => { inFlight++; go(); })));
const release = () => { inFlight--; queue.shift()?.(); };

/** Who owns agent `id` (null: no such agent). An answer younger than `maxAge` ms comes from memory. */
export function ownerOf(id: string, maxAge = 20_000): Promise<Address | null> {
  if (!isId(id)) return Promise.resolve(null);
  const known = owners.get(id);
  if (known && Date.now() - known.at < maxAge) return Promise.resolve(known.owner);
  const running = asking.get(id);
  if (running) return running;
  const asked = (async () => {
    await slot();
    try {
      const owner = await ownerOfAgent(id);
      return isZeroAccount(owner) ? null : owner;
    } finally {
      release();
    }
  })()
    .then(owner => {
      const before = owners.get(id);
      owners.set(id, { owner, at: Date.now() });
      if (!before || before.owner !== owner) ownerSubs.forEach(fn => fn());
      return owner;
    })
    .finally(() => asking.delete(id));
  asking.set(id, asked);
  return asked;
}

/** The owners of these agents, read now and every `interval` ms. The getter answers undefined until read. */
export function useOwners(ids: readonly string[], interval = 30_000): (id: string) => Address | null | undefined {
  const key = [...new Set(ids.filter(isId))].sort().join(",");
  const [, bump] = useState(0);
  useEffect(() => {
    const changed = () => bump(n => n + 1);
    ownerSubs.add(changed);
    return () => { ownerSubs.delete(changed); };
  }, []);
  useEffect(() => {
    if (!key) return;
    const list = key.split(",");
    const ask = () => { for (const id of list) ownerOf(id, interval - 1000).catch(() => { /* asked again next round */ }); };
    ask();
    const timer = setInterval(ask, interval);
    return () => clearInterval(timer);
  }, [key, interval]);
  return (id: string) => owners.get(id)?.owner;
}

// ─────────────── what this browser remembers, per account ───────────────

export type AgentRole = "seller" | "buyer";
export type MyAgents = Record<AgentRole, string>;
const rolesKey = (address: string) => `al.myAgents.${address.toLowerCase()}`;
const addedKey = (address: string) => `al.agents.${address.toLowerCase()}`;
const currentKey = (address: string) => `al.currentAgent.${address.toLowerCase()}`;
const readJson = <T,>(key: string, fallback: T): T => { try { return { ...fallback, ...JSON.parse(localStorage.getItem(key) ?? "null") } as T; } catch { return fallback; } };
const write = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* storage blocked: chosen again next visit */ } };

/** Which agents this account uses here as seller and buyer. A convenience only: ownership is always read from the ledger. */
export function savedAgents(address: Address): MyAgents {
  return readJson<MyAgents>(rolesKey(address), { seller: "", buyer: "" });
}
export function saveAgent(address: Address, role: AgentRole, id: string) {
  write(rolesKey(address), JSON.stringify({ ...savedAgents(address), [role]: id }));
  remember(address, id);
}
function added(address: string): string[] {
  try { const list = JSON.parse(localStorage.getItem(addedKey(address)) ?? "[]"); return Array.isArray(list) ? list.filter((v): v is string => typeof v === "string" && isId(v)) : []; } catch { return []; }
}
function remember(address: string, id: string) {
  if (!isId(id) || added(address).includes(id)) return;
  write(addedKey(address), JSON.stringify([...added(address), id].slice(-50)));
}

// ─────────────── the viewer's agents ───────────────

/** Agent numbers the exchange has seen: every seller, buyer and demand poster. */
export function agentIdsIn(events: readonly LedgerEvent[]): string[] {
  const ids = new Set<string>();
  for (const e of events) {
    const a = e.args ?? {};
    if (a.providerAgentId !== undefined) ids.add(String(a.providerAgentId));
    if (a.buyerAgentId !== undefined) ids.add(String(a.buyerAgentId));
  }
  return [...ids];
}

export type Account = {
  /** The person looking: a demo role or their signed-in profile account, null while nobody is connected. */
  address: Address | null;
  /** The agents this account owns, by number, ascending. */
  agents: string[];
  /** The one they are acting as right now; null when they own none. */
  current: string | null;
  /** Ownership has been read for this account at least once. */
  ready: boolean;
  error: string | null;
};

let account: Account = { address: null, agents: [], current: null, ready: false, error: null };
const subs = new Set<() => void>();
let checking: Promise<void> | null = null;
let timer = 0;

function set(patch: Partial<Account>) {
  account = { ...account, ...patch };
  subs.forEach(fn => fn());
}
function choice(address: string, agents: string[]): string | null {
  let saved: string | null = null;
  try { saved = localStorage.getItem(currentKey(address)); } catch { /* storage blocked */ }
  if (saved && agents.includes(saved)) return saved;
  if (agents.includes(HOSTED_AGENT)) return HOSTED_AGENT; // the one this site can also talk to
  return agents[0] ?? null;
}

/** Read which agents the person looking owns. Every candidate number is checked on the ledger. */
function check(): Promise<void> {
  if (checking) return checking;
  checking = (async () => {
    const address = currentViewer().address;
    if (!address) { set({ address: null, agents: [], current: null, ready: true, error: null }); return; }
    if (!sameOpt(address, account.address)) set({ address, agents: [], current: null, ready: false, error: null });
    const events = await getEvents().catch(() => [] as LedgerEvent[]);
    const demo = IS_LOCAL ? Object.values(AGENT_IDS).map(String) : [];
    const roles = Object.values(savedAgents(address));
    const candidates = new Set([...agentIdsIn(events), ...added(address), ...roles, ...demo, HOSTED_AGENT].filter(isId));
    let failed = 0;
    const found = (await Promise.all([...candidates].map(async id => {
      const owner = await ownerOf(id).catch(() => { failed++; return null; });
      return sameAccount(owner, address) ? id : null;
    }))).filter((id): id is string => id !== null).sort((a, b) => Number(a) - Number(b));
    if (!sameOpt(currentViewer().address, address)) return; // somebody else is looking by now
    // a gateway that did not answer must not make an agent look lost: keep what was known until it answers
    const agents = failed && account.ready ? [...new Set([...account.agents, ...found])].sort((a, b) => Number(a) - Number(b)) : found;
    set({
      agents,
      current: choice(address, agents),
      ready: true,
      error: failed === candidates.size && candidates.size > 0 ? tr("读不到身份登记台账，暂时认不出你的 Agent", "The identity registry cannot be read, so your agents cannot be recognised right now") : null,
    });
  })().finally(() => { checking = null; });
  return checking;
}

function subscribe(fn: () => void) {
  subs.add(fn);
  if (subs.size === 1) {
    check();
    timer = window.setInterval(check, 15_000);
  }
  return () => {
    subs.delete(fn);
    if (!subs.size) window.clearInterval(timer);
  };
}
onViewer(() => {
  const address = currentViewer().address;
  if (!sameOpt(address, account.address)) set({ address, agents: [], current: null, ready: !address, error: null });
  if (subs.size) check();
});

/** The person looking and their agents, as last read: for code outside React. */
export const currentAccount = () => account;
/** Be told when that changes. Ownership keeps being read while anybody listens. */
export const onAccount = subscribe;

/** Act as another of your agents. Remembered for this account only. */
export function chooseAgent(id: string) {
  if (!account.address || !account.agents.includes(id)) return;
  write(currentKey(account.address), id);
  set({ current: id });
}

/** Add an agent by its number. It is kept only when the ledger says this account owns it. */
export async function addAgent(id: string): Promise<{ ok: boolean; message: string }> {
  const address = account.address ?? currentViewer().address;
  if (!address) return { ok: false, message: tr("先连接账户", "Connect an account first") };
  if (!isId(id)) return { ok: false, message: tr("Agent 编号是一串数字", "An agent number is digits only") };
  const owner = await ownerOf(id, 0).catch(() => undefined);
  if (owner === undefined) return { ok: false, message: tr("现在读不到身份登记台账，请稍后再试", "The identity registry cannot be read right now. Please try again later") };
  if (!sameAccount(owner, address)) {
    return {
      ok: false,
      message: owner
        ? tr(`Agent #${id} 属于 ${owner.slice(0, 6)}…${owner.slice(-4)}，不是当前账号`, `Agent #${id} belongs to ${owner.slice(0, 6)}…${owner.slice(-4)}, not to this account`)
        : tr(`台账里没有 Agent #${id}`, `There is no Agent #${id} in the registry`),
    };
  }
  remember(address, id);
  await check();
  chooseAgent(id);
  return { ok: true, message: tr(`已加入 Agent #${id}`, `Agent #${id} added`) };
}

/** The person looking, their agents, and the one they act as. Shared by every component that asks. */
export function useAccount() {
  const a = useSyncExternalStore(subscribe, () => account);
  return {
    ...a,
    /** True for agents this person owns. */
    mine: (id: string | null | undefined) => !!id && a.agents.includes(id),
    /** The current agent is Dotti, the one this site's agent service always runs. With AGENT_TENANTS on it may run the viewer's own too: shell/lib/hosted.ts. */
    hosted: a.current === HOSTED_AGENT,
    choose: chooseAgent,
    add: addAgent,
    refresh: check,
  };
}
