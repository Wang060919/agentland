// Signed in to the agent service (agent/auth.mjs): as the agent's owner, or as a customer, which is what any
// other wallet is. A customer has a conversation of their own with the agent and nothing else; what belongs to
// the owner (decisions, tasks, the profile, the files) asks ownerReady() first. Everything that reads or changes
// something private goes through agentFetch, which adds the token. It goes in a header, never in an address.
//
// One sign-in per wallet (docs/GAME.md §2): each address keeps its own token and only the token of the address
// that is connected right now is ever sent. Switching accounts in the wallet never acts as the previous account,
// and switching back needs no new signature while its token is still good.
//
// On the local demo ledger every demo role is a different person with a public key, so the page signs in by
// itself as the selected role; a role that does not own the agent stays a visitor. On external networks the owner signs
// a message with their account; it moves no money and gives no permission to spend.
import { useSyncExternalStore } from "react";
import { signInMessage } from "@sign-in";
import { getExchange, sameAccount } from "../../shell/lib/ledger";
import { AGENT_URL, IS_LOCAL } from "../../shell/lib/config";
import { tr } from "../../shell/lib/i18n";
import { currentViewer, onViewer, signText, type SignerClient } from "../../shell/lib/identity";
import { HOSTED_AGENT, currentAccount } from "../../shell/lib/account";
import { agentBase, talkingTo } from "./hosted";

/**
 * `role` is what the service said this wallet is to Dotti when it signed in (a session saved before it said so has
 * none yet): its owner, a customer, or, where the service takes no customers but runs other agents, neither. One
 * sign-in serves every agent of the wallet: to the agent the page talks to when that is not Dotti, the wallet is
 * its owner (hosted.ts only ever picks the viewer's own).
 */
type Role = "owner" | "customer" | "none";
type Session = { token: string; address: string; expiresAt: string; role?: Role };
const roleOf = (r: unknown): Role => (r === "customer" ? "customer" : r === "owner" ? "owner" : "none");
export type AgentAuth = {
  /** The connected address's session, when it has signed in. */
  session: Session | null;
  signing: boolean;
  error: string | null;
  /** The agent service takes no customers and said the connected address does not own its agent: the owner it named ("" if none). */
  notOwner: string | null;
};

const BASE = `al.agent.session:${AGENT_URL}`;
const keyOf = (address: string) => `${BASE}:${address.toLowerCase()}`;
/** In somebody else's frame the owner may not see what they are clicking, so nothing is signed or sent from there. */
const framed = (() => { try { return window.top !== window.self; } catch { return true; } })();
const who = () => currentViewer().address?.toLowerCase() ?? null;

/** The address's saved session, or null when there is none, it is not one, or it has run out. */
function load(address: string | null): Session | null {
  if (!address || framed) return null;
  try {
    const s = JSON.parse(localStorage.getItem(keyOf(address)) ?? "null");
    return s && typeof s.token === "string" && typeof s.address === "string" && s.address.toLowerCase() === address && Date.parse(s.expiresAt) > Date.now() ? s : null;
  } catch { return null; }
}
function save(address: string, session: Session | null) {
  try { if (session) localStorage.setItem(keyOf(address), JSON.stringify(session)); else localStorage.removeItem(keyOf(address)); }
  catch { /* storage blocked: signed in for this visit only */ }
}
// Before tokens were kept per wallet there was one for the whole browser: file it under its own address.
try {
  const old = JSON.parse(localStorage.getItem(BASE) ?? "null");
  if (old && typeof old.address === "string" && typeof old.token === "string" && !localStorage.getItem(keyOf(old.address))) localStorage.setItem(keyOf(old.address), JSON.stringify(old));
  localStorage.removeItem(BASE);
} catch { /* storage blocked */ }

/** Addresses the service said are not its agent's owner, and the owner it named. Asked again after a sign-in. */
const notOwners = new Map<string, string>();
const fresh = (): AgentAuth => { const a = who(); return { session: load(a), signing: false, error: null, notOwner: a ? notOwners.get(a) ?? null : null }; };
let state: AgentAuth = fresh();
const subs = new Set<() => void>();
function set(patch: Partial<AgentAuth>) {
  state = { ...state, ...patch };
  subs.forEach(fn => fn());
}
// another person is looking now: their session, or none
onViewer(() => { state = fresh(); subs.forEach(fn => fn()); learnRole(); });
// signing in or out in one tab does the same in the others
if (!framed) window.addEventListener("storage", e => { if (e.key === null || e.key.startsWith(BASE)) { state = { ...state, session: load(who()), error: null }; subs.forEach(fn => fn()); } });

export const onAgentAuth = (fn: () => void) => { subs.add(fn); return () => { subs.delete(fn); }; };
export const useAgentAuth = () => useSyncExternalStore(onAgentAuth, () => state);
/** Can private requests be made? Locally yes, unless the selected role turned out not to own the agent. */
export const agentReady = () => !framed && (!!state.session || (IS_LOCAL && !!who() && state.notOwner === null));
/**
 * Talking to Dotti as somebody other than its owner: a customer (or nobody, where the service takes no customers).
 * The service says so at sign-in; before that the chain does, so a visitor never sees the owner's things first.
 */
export const isCustomer = () => {
  if (talkingTo() !== HOSTED_AGENT) return false;
  const role = state.session?.role;
  if (role) return role !== "owner";
  const a = currentAccount();
  return a.ready && !!a.address && sameAccount(a.address, who()) && !a.agents.includes(HOSTED_AGENT);
};
/** Can what belongs to the owner be asked for? Not by anybody else: the service would only say no each time. */
export const ownerReady = () => agentReady() && !isCustomer();

const shortAddress = (a: string) => (a ? `${a.slice(0, 8)}…${a.slice(-6)}` : "");
/** Private, and nobody who may see it is signed in. */
export class SignInRequired extends Error {
  constructor() {
    super(framed ? tr("为了安全，嵌在别的网页里时不能使用 Agent", "For safety, the agent cannot be used inside another site's page")
      : state.notOwner !== null ? (IS_LOCAL
        ? tr(`这个演示身份不是这只 Agent 的主人${state.notOwner ? `（主人是 ${shortAddress(state.notOwner)}）` : ""}。切换到「主人」再试`, `This demo role does not own the agent${state.notOwner ? ` (its owner is ${shortAddress(state.notOwner)})` : ""}. Switch to “Owner” and try again`)
        : tr(`这个账户不是这只 Agent 的主人${state.notOwner ? `（主人是 ${shortAddress(state.notOwner)}）` : ""}`, `This account does not own the agent${state.notOwner ? ` (its owner is ${shortAddress(state.notOwner)})` : ""}`))
      : tr("先用 Agent 主人的账户登录", "Sign in with the agent owner's account first"));
  }
}

const post = async (path: string, body: unknown) => {
  const res = await fetch(`${AGENT_URL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { ok: res.ok, body: await res.json().catch(() => ({})) };
};
function explain(body: { error?: string; owner?: string; message?: string }) {
  const { error, owner = "" } = body;
  if (error === "not_the_owner") return tr(`这个账户不是 Agent 的主人。请换成 ${shortAddress(owner)} 再登录`, `This account does not own the agent. Switch to ${shortAddress(owner)} and sign in again`);
  if (error === "challenge_expired") return tr("登录消息过期了，请再试一次", "The sign-in message has expired. Please try again");
  if (error === "bad_signature") return tr("签名和登录消息对不上，请再试一次", "The signature does not match the sign-in message. Please try again");
  if (error === "owner_unknown") return tr("现在读不到身份台账，无法确认谁是主人，请稍后再试", "The identity ledger cannot be read right now, so the owner cannot be checked. Please try again later");
  if (error === "origin_not_allowed") return tr(`Agent 服务不接受来自 ${window.location.origin} 的请求。部署这个服务的人可以把它加到 AGENT_WEB_ORIGINS`, `The agent service does not accept requests from ${window.location.origin}. Whoever runs it can add this address to AGENT_WEB_ORIGINS`);
  if (error === "host_not_allowed") return tr("Agent 服务不接受用这个地址访问它。部署这个服务的人可以把地址加到 AGENT_HOSTS", "The agent service does not accept being reached at this address. Whoever runs it can add it to AGENT_HOSTS");
  if (error === "sign_in_required") return tr("先用 Agent 主人的账户登录", "Sign in with the agent owner's account first");
  return error ? tr(`登录失败（${error}）`, `Signing in failed (${error})`) : tr("登录失败", "Signing in failed");
}
const refused = (body: { error?: string; owner?: string }) => Object.assign(new Error(explain(body)), { code: body.error, owner: body.owner });

async function signInWith(wallet: SignerClient): Promise<Session> {
  const address = wallet.account!.address.toLowerCase();
  // the message names the agent this page is about; the sign-in serves every agent of the account
  const [ledgerId, asked] = await Promise.all([getExchange(), post("/auth/challenge", { address, agentId: talkingTo() })]);
  if (!asked.ok) throw refused(asked.body);
  const { agentId, nonce, issuedAt, expiresAt } = asked.body;
  // The message is built here, from values checked here. Whatever answers as the agent service decides only
  // these four, none of them can hold anything but itself, and all the rest is what this page knows.
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
  if (!/^\d{1,30}$/.test(agentId) || !/^[0-9a-f]{32}$/.test(nonce) || !iso.test(issuedAt) || !iso.test(expiresAt)) throw new Error(tr("Agent 服务发来的登录信息不对，没有签名", "The agent service sent invalid sign-in details, so nothing was signed"));
  const bodyLedger = String(asked.body.ledgerId ?? asked.body.exchange ?? "").toLowerCase();
  if (bodyLedger !== ledgerId.toLowerCase()) throw new Error(tr("Agent 服务连的是另一个台账，没有签名", "The agent service is connected to a different ledger, so nothing was signed"));
  const signature = await signText(wallet, signInMessage({ site: window.location.origin, address, ledgerId, agentId, nonce, issuedAt, expiresAt }));
  const done = await post("/auth/login", { address, nonce, signature });
  if (!done.ok) throw refused(done.body);
  return { token: done.body.token, address: done.body.address, expiresAt: done.body.expiresAt, role: roleOf(done.body.role) };
}

/** A session saved before the service told roles apart: ask once, so a customer's pages stop asking for the owner's things. */
const asked = new Set<string>();
function learnRole() {
  const address = who(), session = state.session;
  if (!address || !session || session.role || asked.has(session.token)) return;
  asked.add(session.token);
  fetch(`${AGENT_URL}/auth/me`, { headers: { authorization: `Bearer ${session.token}` } }).then(r => (r.ok ? r.json() : null)).then(me => {
    if (!me || !("role" in me) || state.session?.token !== session.token) return;
    const known = { ...session, role: roleOf(me.role) };
    save(address, known);
    set({ session: known });
  }).catch(() => { /* asked again after the next sign-in */ });
}

/** Remember a sign-in for its address, and show it when that address is the one looking. */
function signedIn(address: string, session: Session) {
  save(address, session);
  notOwners.delete(address);
  if (who() === address) set({ session, error: null, notOwner: null });
}
function notTheOwner(address: string, owner: string) {
  notOwners.set(address, owner);
  if (who() === address) set({ notOwner: owner });
}

/** The owner asked to sign in. Errors end up in the state, to be shown next to the button. */
export async function signIn(wallet: SignerClient) {
  if (state.signing || framed) return false;
  const address = wallet.account!.address.toLowerCase();
  set({ signing: true, error: null });
  try { signedIn(address, await signInWith(wallet)); set({ signing: false }); return true; }
  catch (e: any) {
    if (e?.code === "not_the_owner") notTheOwner(address, String(e.owner ?? ""));
    set({ signing: false, error: e instanceof TypeError ? tr("连不上 Agent 服务", "The agent service cannot be reached") : e.message });
    return false;
  }
}
/** Sign the connected address out. Other addresses' sessions in this browser stay as they are. */
export function signOut() {
  const address = who();
  const { session } = state;
  if (address) save(address, null);
  set({ session: null, error: null });
  if (session) fetch(`${AGENT_URL}/auth/logout`, { method: "POST", headers: { authorization: `Bearer ${session.token}` } }).catch(() => { /* it runs out by itself */ });
}

/** Local demo: sign in as the selected role, once however many requests are waiting, and not again at once after a failure. */
const signingLocally = new Map<string, Promise<Session>>();
const failedAt = new Map<string, number>();
function signInLocally(): Promise<Session> {
  const { wallet } = currentViewer();
  const address = who();
  if (!address || !wallet) return Promise.reject(new SignInRequired());
  if (notOwners.has(address)) return Promise.reject(new SignInRequired());
  const running = signingLocally.get(address);
  if (running) return running;
  if (Date.now() - (failedAt.get(address) ?? 0) < 2500) return Promise.reject(new Error(state.error ?? tr("暂时登录不了 Agent 服务", "Could not sign in to the agent service")));
  const asked = signInWith(wallet)
    .then(session => { signedIn(address, session); return session; })
    .catch(e => {
      failedAt.set(address, Date.now());
      if (e?.code === "not_the_owner") { notTheOwner(address, String(e.owner ?? "")); throw new SignInRequired(); }
      if (who() === address) set({ error: e instanceof TypeError ? null : e.message });
      throw e;
    })
    .finally(() => { signingLocally.delete(address); });
  signingLocally.set(address, asked);
  return asked;
}

/** The service's own routes (signing in, its health, the list of agents) are not any one agent's. */
const serviceWide = (path: string) => /^\/(auth\/|health\b|agents(\/|$|\?))/.test(path);

/**
 * fetch() from the agent service, as the owner.
 * @param open  anybody may ask for this; the owner, if signed in, may get more back
 * @param agent  which agent's routes: the one this page talks to unless said (a conversation stays with its agent)
 */
export async function agentFetch(path: string, init: RequestInit = {}, { open = false, agent = talkingTo() } = {}): Promise<Response> {
  learnRole();
  const url = serviceWide(path) ? `${AGENT_URL}${path}` : `${agentBase(agent)}${path}`;
  const go = (session: Session | null) => fetch(url, { ...init, headers: { ...(init.headers as Record<string, string>), ...(session && { authorization: `Bearer ${session.token}` }) } });
  if (framed && !open) throw new SignInRequired();
  const address = who();
  if (state.session && Date.parse(state.session.expiresAt) <= Date.now()) { if (address) save(address, null); set({ session: null }); }
  let session = state.session;
  const mayTry = IS_LOCAL && !framed && !!address && !notOwners.has(address);
  if (!session && mayTry) session = open ? await signInLocally().catch(() => null) : await signInLocally();
  if (!session && !open) throw new SignInRequired();
  const res = await go(session);
  if (res.status !== 401) return res;
  // The service no longer knows this session: it restarted, or the agent has a new owner.
  if (session && state.session?.token === session.token) { if (address) save(address, null); set({ session: null }); }
  if (!(IS_LOCAL && address && !notOwners.has(address))) { if (open) return res; throw new SignInRequired(); }
  return go(await signInLocally());
}

/** Fetch raw bytes of a delivered artifact so it can be previewed safely in-memory (no script execution). */
export async function fetchArtifactBytes(path: string): Promise<Uint8Array> {
  const res = await agentFetch(path);
  if (!res.ok) throw new Error(tr(`加载失败（${res.status}）`, `Failed to load (${res.status})`));
  return new Uint8Array(await res.arrayBuffer());
}

/** Save a file a seller's agent delivered. A plain link cannot carry the token. */
export async function saveArtifact(path: string, name: string) {
  const res = await agentFetch(path);
  if (!res.ok) throw new Error(tr(`下载失败（${res.status}）`, `The download failed (${res.status})`));
  // Saved, never opened here: opened as a page of ours, a file from a seller could act as us.
  const url = URL.createObjectURL(new Blob([await res.arrayBuffer()], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url; a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
