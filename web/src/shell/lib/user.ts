// Who is signed in to the open world (docs/GAME.md §2): an account at the world's service (world/) with a name, a
// look, and the linked accounts that are theirs.
//
// The password never leaves this page. It is stretched here (PBKDF2-SHA-512, 210,000 rounds) into two keys:
//   · the sign-in key: what the service gets instead of the password (it stretches it once more and keeps only
//     that, world/accounts.mjs);
//   · the vault key: never sent anywhere. In local demo mode it locks the Ed25519 account key this page makes for a
//     new user (AES-256-GCM), so the same account opens on another computer with the same password while the
//     service that stores it cannot open it.
// A page opened by IP over plain HTTP has no Web Crypto. The sign-in key is then stretched with the same
// function in pure JS, so register and login still work. The vault needs Web Crypto and stays on https/localhost.
import { pbkdf2Async } from "@noble/hashes/pbkdf2";
import { sha512 } from "@noble/hashes/sha512";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";
import { useSyncExternalStore } from "react";
import { accountFromKey, generateSecretKey, sameAccount } from "@ledger/crypto.mjs";
import { linkMessage } from "@world-sign-in";
import { balanceOf, type Address, type Hex } from "./ledger";
import { CLIP_PAGE, IS_LOCAL, NETWORK, WORLD_URL } from "./config";
import { tr } from "./i18n";

export const HEROES = 8;
export type UserWallet = { address: Address; kind: "demo" | "own"; addedAt: number };
type Vault = { v?: number; address: string; iv: string; data: string };
export type User = { id: string; username: string; name: string; hero: number; createdAt: number; wallets: UserWallet[]; vault: Vault | null };
export type LandRules = { centerRadius: number; maxRadius: number; basePrice: string; floorPrice: string; decayBps: number };
export type WorldConfig = {
  network: string;
  ledgerId: string;
  exchange: string;
  settleAsset: string | null;
  /** Null while this environment has no office plot registry: the world shows, and nothing can be claimed. */
  land: { id?: string; address: string; fromBlock?: string; rules: LandRules } | null;
  demoCredit: boolean;
  heroes: number;
};

export type UserState = {
  /** The stored session has been checked with the service since this page loaded (or there was none). */
  ready: boolean;
  /** The world's service does not answer: the world still shows, without accounts. */
  offline: boolean;
  user: User | null;
  /** Local demo mode only: the key of the linked account this profile made, open in this browser. */
  demoKey: Hex | null;
};

// ─────────────── talking to the world's service ───────────────

export class WorldError extends Error {
  code: string;
  constructor(code: string, hint?: string) { super(hint ? `${code}: ${hint}` : code); this.code = code; }
}

const TEXT: Record<string, [string, string]> = {
  offline: ["世界服务没有回应。本机演示用 `npm run local` 会把它一起启动", "The world's service does not answer. `npm run local` starts it with the rest of the demo"],
  invalid_username: ["用户名要 3 到 20 位，只能用字母、数字和下划线", "A username is 3 to 20 letters, digits or underscores"],
  username_taken: ["这个用户名已经有人用了", "That username is taken"],
  invalid_name: ["名字不能为空", "The name cannot be empty"],
  invalid_hero: ["选一个形象", "Choose a look"],
  invalid_address: ["账户编号格式不对", "Invalid account ID"],
  wrong_name_or_password: ["用户名或密码不对", "Wrong username or password"],
  too_many_tries: ["试得太频繁了，过一会儿再来", "Too many tries. Wait a little and try again"],
  sign_in_required: ["登录已过期，请重新登录", "The session has expired. Sign in again"],
  challenge_expired: ["这次签名请求过期了，再点一次", "That signing request expired. Try once more"],
  bad_signature: ["签名不对：要用这个账户自己签", "The signature does not match: the account itself has to sign"],
  wallet_taken: ["这个账户已经绑在另一个账号上了", "This account is already linked to another profile"],
  too_many_wallets: ["一个账号最多绑 5 个账户", "A profile holds 5 linked accounts at most"],
  not_your_wallet: ["这个账户不在你的账号上", "That account is not linked to your profile"],
  no_demo_credit: ["只有演示模式支持领取体验额度", "Only demo mode hands out test credit"],
  demo_credit_failed: ["演示服务没有回应，体验额度未到账", "The demo service did not answer, so no test credit was issued"],
  origin_not_allowed: ["世界服务不认识这个网址（运营方可以把它加进 WORLD_WEB_ORIGINS）", "The world's service does not know this site (its operator can add it to WORLD_WEB_ORIGINS)"],
  world_full: ["世界满员了，暂时不能注册", "The world is full. Registration is closed for now"],
};
/** A failure of the world's service, in the reader's language. */
export function explainWorld(error: unknown): string {
  const code = error instanceof WorldError ? error.code : "";
  if (TEXT[code]) return tr(TEXT[code][0], TEXT[code][1]);
  const said = String((error as Error)?.message ?? error).split("\n")[0];
  return code ? tr(`世界服务拒绝了：${said}`, `The world's service refused: ${said}`) : said;
}

const SESSION_KEY = `al.world.${NETWORK}`;
const demoKeyKey = (userId: string) => `al.world.${NETWORK}.key.${userId}`;
type Session = { token: string; expiresAt: string };
const store = {
  get<T>(key: string): T | null { try { return JSON.parse(localStorage.getItem(key) ?? "null") as T | null; } catch { return null; } },
  set(key: string, value: unknown) { try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage blocked: lasts for this visit */ } },
};

const saved = CLIP_PAGE ? null : store.get<{ session: Session; user: User }>(SESSION_KEY);
let session: Session | null = saved?.session?.token && Date.parse(saved.session.expiresAt) > Date.now() ? saved.session : null;
const isKey = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-f]{64}$/i.test(v);
const savedKey = (user: User | null) => { const key = user && IS_LOCAL ? store.get<string>(demoKeyKey(user.id)) : null; return isKey(key) ? key : null; };

let state: UserState = { ready: !session, offline: false, user: session ? saved!.user : null, demoKey: session ? savedKey(saved!.user) : null };
const subs = new Set<() => void>();
function set(patch: Partial<UserState>) {
  state = { ...state, ...patch };
  if (session && state.user) store.set(SESSION_KEY, { session, user: state.user });
  subs.forEach(fn => fn());
}
export const userState = () => state;
export const onUser = (fn: () => void) => { subs.add(fn); return () => { subs.delete(fn); }; };

/** One request to the world's service, as the signed-in account when there is one. */
export async function worldCall<T = any>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${WORLD_URL}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...(body !== undefined && { "content-type": "application/json" }), ...(session && { authorization: `Bearer ${session.token}` }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch { throw new WorldError("offline"); }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && json?.error === "sign_in_required") forget();
    throw new WorldError(String(json?.error ?? `http_${res.status}`), json?.hint);
  }
  return json as T;
}

let config: Promise<WorldConfig> | null = null;
/** Which ledger and office plot registry this world uses. Asked once; asked again after a failure. */
export const worldConfig = () => (config ??= worldCall<WorldConfig>("/config").catch(error => { config = null; throw error; }));

// ─────────────── keys ───────────────

async function deriveKeys(username: string, password: string): Promise<{ authKey: string; vaultKey: CryptoKey | null }> {
  const text = new TextEncoder();
  const pass = text.encode(password.normalize("NFKC"));
  // the network is part of the salt: what signs in to one world's service is worth nothing at another's
  const salt = text.encode(`agentland-world:v1:${NETWORK}:${username.toLowerCase()}`);
  const subtle = globalThis.crypto?.subtle;
  let bits: Uint8Array;
  if (subtle) {
    const material = await subtle.importKey("raw", pass, "PBKDF2", false, ["deriveBits"]);
    bits = new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-512", salt, iterations: 210_000 }, material, 512));
  } else {
    // plain HTTP has no Web Crypto; this is the same PBKDF2-SHA-512, so the sign-in key matches
    bits = await pbkdf2Async(sha512, pass, salt, { c: 210_000, dkLen: 64 });
  }
  const vaultKey = subtle ? await subtle.importKey("raw", bits.slice(32), "AES-GCM", false, ["encrypt", "decrypt"]) : null;
  return { authKey: bytesToHex(bits.slice(0, 32)), vaultKey };
}

async function lock(vaultKey: CryptoKey, key: Hex): Promise<Vault> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, vaultKey, hexToBytes(key.slice(2))));
  return { address: accountFromKey(key).accountId, iv: bytesToHex(iv), data: bytesToHex(data) };
}

async function unlock(vaultKey: CryptoKey, vault: Vault): Promise<Hex | null> {
  try {
    const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: hexToBytes(vault.iv) }, vaultKey, hexToBytes(vault.data)));
    const key = `0x${bytesToHex(plain)}` as Hex;
    return isKey(key) && sameAccount(accountFromKey(key).accountId, vault.address) ? key : null;
  } catch {
    return null;
  }
}

// ─────────────── signing in and out ───────────────

function forget() {
  const user = state.user;
  session = null;
  store.set(SESSION_KEY, null);
  // the demo account's key stays in this browser's storage only while its profile is signed in
  if (user) store.set(demoKeyKey(user.id), null);
  set({ user: null, demoKey: null, ready: true });
}

function signedIn(answer: { token: string; expiresAt: string; user: User }) {
  session = { token: answer.token, expiresAt: answer.expiresAt };
  set({ user: answer.user, demoKey: savedKey(answer.user), ready: true, offline: false });
}

/** Link an AgentLand account to the signed-in profile: the account signs one message that moves no money (world/sign-in.mjs). */
export async function linkAccount(address: string, sign: (message: string) => Promise<string>, kind: "own" | "demo" = "own"): Promise<User> {
  const asked = await worldCall<{ address: string; ledgerId: string; username: string; nonce: string; issuedAt: string; expiresAt: string }>("/wallets/challenge", { address });
  const signature = await sign(linkMessage({ site: location.origin, ...asked }));
  const { user } = await worldCall<{ user: User }>("/wallets/link", { address: asked.address, nonce: asked.nonce, signature, kind });
  set({ user });
  return user;
}

export async function unlinkAccount(address: Address): Promise<User> {
  const { user } = await worldCall<{ user: User }>("/wallets/unlink", { address });
  set({ user });
  return user;
}

/** Local demo mode: the profile's own Ed25519 account, made here on first use and reopened with the same password. */
async function openDemoAccount(vaultKey: CryptoKey) {
  let user = state.user!;
  let key: Hex | null = user.vault ? await unlock(vaultKey, user.vault) : null;
  if (!key) {
    key = generateSecretKey();
    ({ user } = await worldCall<{ user: User }>("/me", { vault: await lock(vaultKey, key) }));
  }
  const account = accountFromKey(key);
  store.set(demoKeyKey(user.id), key);
  set({ user, demoKey: key });
  if (!user.wallets.some(w => sameAccount(w.address, account.accountId))) {
    await linkAccount(account.accountId, message => account.signMessage({ message }), "demo");
  }
  await drip().catch(() => { /* the account card offers it again */ });
}

export type DripAnswer = { cny: string; currency: string; balance: { cny: string } };
let dripping: Promise<DripAnswer | null> | null = null;
/** Local demo mode: top up the demo account with test RMB credit when its balance is low. */
export async function drip(): Promise<DripAnswer> {
  if (!state.demoKey) throw new WorldError("not_your_wallet");
  return worldCall<DripAnswer>("/demo-credit", { address: accountFromKey(state.demoKey).accountId });
}

/**
 * Demo mode: when the local ledger was restarted while the user stayed signed in, their demo account's balance is 0.
 * Checks CNY balance before sending a call and tops up from the demo credit endpoint once if needed.
 */
export async function ensureDemoFunds(address?: string | null): Promise<void> {
  if (!IS_LOCAL || CLIP_PAGE || !state.demoKey || !address) return;
  const demoAddr = accountFromKey(state.demoKey).accountId;
  if (!sameAccount(demoAddr, address)) return;
  const bal = await balanceOf(demoAddr).catch(() => null);
  if (bal !== null && bal >= 60_000_000n) return;
  await (dripping ??= drip().catch(() => null).finally(() => { dripping = null; }));
}

export async function register(p: { username: string; password: string; name?: string; hero: number }): Promise<User> {
  const { authKey, vaultKey } = await deriveKeys(p.username, p.password);
  signedIn(await worldCall("/register", { username: p.username, authKey, name: p.name?.trim() || undefined, hero: p.hero }));
  if (IS_LOCAL && vaultKey) await openDemoAccount(vaultKey).catch(() => { /* signed in all the same; signing in again makes the account */ });
  return state.user!;
}

export async function login(username: string, password: string): Promise<User> {
  const { authKey, vaultKey } = await deriveKeys(username, password);
  signedIn(await worldCall("/login", { username, authKey }));
  if (IS_LOCAL && vaultKey) await openDemoAccount(vaultKey).catch(() => { /* the account works without it; the card says so */ });
  return state.user!;
}

export async function logout() {
  await worldCall("/logout", {}).catch(() => { /* gone here all the same */ });
  forget();
}

/** Change the name or the look everybody sees. */
export async function updateProfile(patch: { name?: string; hero?: number }): Promise<User> {
  const { user } = await worldCall<{ user: User }>("/me", patch);
  set({ user });
  return user;
}

// the stored session is checked once when the page loads: the account may have changed elsewhere, or be gone
if (session) {
  worldCall<{ user: User }>("/me")
    .then(({ user }) => {
      const demoKey = savedKey(user);
      set({ user, demoKey, ready: true, offline: false });
      if (IS_LOCAL && demoKey) void ensureDemoFunds(accountFromKey(demoKey).accountId);
    })
    .catch(error => { if (state.user) set({ ready: true, offline: error instanceof WorldError && error.code === "offline" }); });
}

/** The signed-in account, shared by every component that asks. */
export function useUser() {
  return useSyncExternalStore(onUser, userState);
}

// ─────────────── asking somebody to sign in ───────────────
// One dialog for the whole app (shell/components/SignIn.tsx); anything may ask for it.

let asking: "login" | "register" | null = null;
const askSubs = new Set<() => void>();
export function askSignIn(mode: "login" | "register" | null = "login") {
  asking = mode;
  askSubs.forEach(fn => fn());
}
export const useSignInAsked = () => useSyncExternalStore(fn => { askSubs.add(fn); return () => { askSubs.delete(fn); }; }, () => asking);
