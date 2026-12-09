// Identity: who signs with RFC 8032 Ed25519 keys on the AgentLand Alipay Escrow & Office Ledger.
// There are two kinds of actors: the local demo roles (derived deterministically from DEV_KEYS), and
// the person themselves once signed in to the world (user.ts), acting with their profile's demo account.
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode } from "react";
import { accountFromKey, txMessage } from "@ledger/crypto.mjs";
import { AGENT_IDS, DEV_KEYS } from "@devkeys";
import { decodeWire, encodeWire, getExchange, type Address, type Hex } from "./ledger";
import { CLIP_PAGE, GATEWAY_URL, IS_LOCAL } from "./config";
import { tr } from "./i18n";
import { ensureDemoFunds, useUser, userState } from "./user";

export type SignerAccount = {
  accountId: string;
  address: string;
  publicKey: string;
  secretKey: Hex;
  signMessage: (input: string | { message: string }) => Promise<string>;
};

export type SignerClient = {
  account: SignerAccount;
  signMessage: (input: string | { message: string; account?: SignerAccount }) => Promise<string>;
};

export type Role = "owner" | "agent" | "provider" | "creator" | "impostor";
export const ROLE_LIST: Role[] = ["owner", "agent", "provider", "creator", "impostor"];
export const roleLabel = (role: Role) => ({
  owner: tr("主人", "Owner"),
  agent: tr("Agent 托管账户", "Agent escrow account"),
  provider: tr("卖家", "Seller"),
  creator: tr("独立卖家", "Independent seller"),
  impostor: tr("冒充者", "Impostor"),
}[role]);
export const roleHint = (role: Role) => ({
  owner: tr("Agent 的主人：签预算授权、确认或挑战订单", "The agent's owner: signs the budget mandate, confirms or challenges orders"),
  agent: tr("Agent 自己的托管账户：在授权额度内下单", "The agent's own account: orders within the mandate"),
  provider: tr("WordLink 等能力的提供方", "Provider of WordLink and other capabilities"),
  creator: tr("普通用户来卖技能：平台不持有其签名密钥，上传的技能由他授权的托管执行人代跑", "An ordinary user selling a skill: the platform holds no signing key of theirs; uploads are served by the hosting executor they appoint"),
  impostor: tr("演示用：拿小模型冒充 WordLink 的卖家", "Demo only: a seller passing off a small model as WordLink"),
}[role]);

const DEV_KEY_OF: Record<Role, string> = {
  owner: DEV_KEYS.buyerOwner,
  agent: DEV_KEYS.operator,
  provider: DEV_KEYS.provider,
  creator: DEV_KEYS.creator,
  impostor: DEV_KEYS.fakeProvider,
};

/**
 * The one agent this site's agent service runs: Dotti, the platform's own agent.
 * Which agents belong to the viewer is read from the ledger (shell/lib/account.tsx).
 */
export const HOSTED_AGENT_ID: bigint = AGENT_IDS.buyer;

function signerFromAccount(account: SignerAccount): SignerClient {
  return {
    account,
    signMessage: input => account.signMessage(typeof input === "string" ? input : input.message),
  };
}

export function devAccount(role: Role): SignerAccount {
  return accountFromKey(DEV_KEY_OF[role]);
}

export function devSigner(role: Role): SignerClient {
  return signerFromAccount(devAccount(role));
}

export function personalSigner(key: Hex): SignerClient {
  return signerFromAccount(accountFromKey(key));
}

type Identity = {
  /** "local": a demo role signs with its DEV key. "account": the signed-in person's own world profile key signs. */
  mode: "local" | "account";
  role: Role;
  /** Act as this demo role (and no longer as yourself). */
  setRole: (role: Role) => void;
  /** The signed-in person acts as themselves, with their profile's account. */
  personal: boolean;
  /** Somebody is signed in and their account key is open here, so they can act as themselves. */
  hasPersonal: boolean;
  setPersonal: (on: boolean) => void;
  address: Address | null;
  wallet: SignerClient | null;
  connect: (_walletId?: string) => Promise<void>;
  wallets: { id: string; name: string }[];
  walletName: string | null;
  notice: string | null;
  /** The hosted agent's session account (the operator that spends within its mandate). */
  agentAddress: Address | null;
};

// ─────────────── who is looking, for code outside React ───────────────

export type Viewer = { address: Address | null; wallet: SignerClient | null };
const savedRole = (): Role => { try { const r = localStorage.getItem("al.role") as Role; return ROLE_LIST.includes(r) ? r : "owner"; } catch { return "owner"; } };
const savedPersonal = () => { try { return localStorage.getItem("al.personal") !== "0"; } catch { return true; } };

function firstViewer(): Viewer {
  if (!IS_LOCAL || CLIP_PAGE) return { address: null, wallet: null };
  const key = userState().demoKey;
  let wallet: SignerClient;
  try {
    wallet = key && savedPersonal() ? personalSigner(key) : devSigner(savedRole());
  } catch {
    wallet = devSigner(savedRole());
  }
  return { address: wallet.account.address, wallet };
}

let viewer: Viewer = firstViewer();
const viewerSubs = new Set<() => void>();
export const currentViewer = () => viewer;
export const onViewer = (fn: () => void) => { viewerSubs.add(fn); return () => { viewerSubs.delete(fn); }; };
function publishViewer(next: Viewer) {
  if (next.address === viewer.address && next.wallet === viewer.wallet) return;
  viewer = next;
  viewerSubs.forEach(fn => fn());
}

const Ctx = createContext<Identity | null>(null);

/** Sign a text message with the connected Ed25519 signer (`ed25519:<pub>:<sig>`). */
export async function signText(wallet: SignerClient, message: string): Promise<string> {
  try {
    return await wallet.signMessage({ account: wallet.account, message });
  } catch (error) {
    throw new Error(explainRevert(error));
  }
}

export function IdentityProvider({ children }: { children: ReactNode }) {
  const [role, setRole] = useState<Role>(savedRole);
  const me = useUser();
  const [asMyself, setAsMyself] = useState(savedPersonal);
  const mine = useMemo(() => {
    if (!IS_LOCAL || CLIP_PAGE || !me.demoKey) return null;
    try { return personalSigner(me.demoKey); } catch { return null; }
  }, [me.demoKey]);
  const myName = me.user?.name ?? null;
  useEffect(() => { try { localStorage.setItem("al.role", role); } catch { /* ignore */ } }, [role]);
  useEffect(() => { try { localStorage.setItem("al.personal", asMyself ? "1" : "0"); } catch { /* ignore */ } }, [asMyself]);

  const value = useMemo<Identity>(() => {
    const nobody = { personal: false, hasPersonal: false, setPersonal: () => {} };
    if (CLIP_PAGE) {
      return {
        mode: "local",
        role,
        setRole,
        ...nobody,
        address: null,
        wallet: null,
        connect: async () => {},
        wallets: [],
        walletName: null,
        notice: null,
        agentAddress: null,
      };
    }
    const acting = asMyself ? mine : null;
    return {
      mode: acting ? "account" : "local",
      role,
      setRole: (next: Role) => { setRole(next); setAsMyself(false); },
      personal: !!acting,
      hasPersonal: !!mine,
      setPersonal: setAsMyself,
      address: acting ? acting.account.address : devAccount(role).address,
      wallet: acting ?? devSigner(role),
      connect: async () => {},
      wallets: [],
      walletName: acting ? myName : null,
      notice: null,
      agentAddress: devAccount("agent").address,
    };
  }, [role, asMyself, mine, myName]);

  useLayoutEffect(() => publishViewer({ address: value.address, wallet: value.wallet }), [value.address, value.wallet]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useIdentity() {
  const v = useContext(Ctx);
  if (!v) throw new Error("IdentityProvider missing");
  return v;
}

// ─────────────── Ed25519-signed ledger writes ───────────────

function randomNonce(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  return `${Date.now()}_${hex}`;
}

async function sendLedgerTx(
  scope: "exchange" | "land",
  wallet: SignerClient,
  functionName: string,
  args: unknown[] = [],
): Promise<{ hash: Hex; result: any; recordSeq: bigint }> {
  const account = wallet.account;
  if (!account?.accountId) throw new Error(tr("请先连接签名账户", "Connect a signing account first"));
  await ensureDemoFunds(account.accountId);
  try {
    const ledgerId = await getExchange();
    const nonce = randomNonce();
    const wireArgs = encodeWire(args) as unknown[];
    const msg = txMessage({ ledgerId, scope, fn: functionName, args: wireArgs, nonce });
    const signature = await wallet.signMessage({ message: msg });
    const route = scope === "land" ? "/ledger/land/tx" : "/ledger/tx";
    const res = await fetch(`${GATEWAY_URL}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actor: account.accountId,
        fn: functionName,
        args: wireArgs,
        nonce,
        signature,
      }),
    });
    const text = await res.text();
    let parsed: any = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
    if (!res.ok) {
      const err: any = new Error(parsed.message || parsed.error || `Ledger HTTP ${res.status}`);
      err.code = parsed.code || parsed.error;
      err.errorName = err.code;
      err.status = res.status;
      throw err;
    }
    const decoded = decodeWire(parsed);
    return {
      hash: (decoded?.txHash || "0x") as Hex,
      result: decoded?.result,
      recordSeq: BigInt(decoded?.seq ?? 0),
    };
  } catch (error: any) {
    throw new Error(explainRevert(error));
  }
}

export async function writeExchange(wallet: SignerClient, functionName: string, args: unknown[] = [], _value?: bigint) {
  return sendLedgerTx("exchange", wallet, functionName, args);
}

export async function writeLand(wallet: SignerClient, functionName: string, args: unknown[] = []) {
  return sendLedgerTx("land", wallet, functionName, args);
}

// ─────────────── error formatting ───────────────

const REVERT_TEXT: Record<string, [string, string]> = {
  PerOrderLimitExceeded: ["超出单笔上限，风控规则拒绝", "Rejected by settlement policy: over the per-order cap"],
  DailyBudgetExceeded: ["超出今日额度，风控规则拒绝", "Rejected by settlement policy: over today's budget"],
  TotalBudgetExceeded: ["超出总预算，风控规则拒绝", "Rejected by settlement policy: over the total budget"],
  MandateExpired: ["授权已撤销或过期，风控规则拒绝", "Rejected by settlement policy: the mandate is revoked or expired"],
  MandateRevoked: ["授权已撤销，风控规则拒绝", "Rejected by settlement policy: the mandate has been revoked"],
  MandateMissing: ["这个账户没有预算授权", "This account has no budget mandate"],
  NoMandate: ["这个账户没有预算授权", "This account has no budget mandate"],
  AssetTypeNotAllowed: ["授权里没开放这个品类", "This category is not allowed by the mandate"],
  AssetNotAllowed: ["授权的结算币种不一致", "Settlement asset differs from the mandate"],
  AssetMismatch: ["授权的结算币种不一致", "Settlement asset differs from the mandate"],
  NotAgentOwner: ["只有 Agent 主人能做这件事", "Only the agent's owner can do this"],
  NotBuyer: ["只有买方能做这件事", "Only the buyer can do this"],
  NotProvider: ["只有卖家能做这件事", "Only the seller can do this"],
  NotPlatform: ["只有平台能做这件事", "Only the platform can do this"],
  NotAuthorized: ["没有权限执行这一步", "Not authorized to perform this operation"],
  ReviewClosed: ["审核窗口已关闭，不能再挑战", "The review window has closed, so it is too late to challenge"],
  InvalidStatus: ["订单当前状态不允许这个操作", "Not allowed in the order's current state"],
  InvalidAmount: ["金额不合法，或没有可提取余额", "Invalid amount or nothing available to withdraw"],
  InsufficientBalance: ["账户人民币余额不足", "Insufficient RMB balance"],
  DuplicateRequest: ["同一个请求已经付过款了", "This exact request was already paid for"],
  InsufficientStake: ["卖家押金不足，暂停接单", "The seller's stake is too low to take orders"],
  BadCanaryProof: ["抽查考题的证明与存证题库不符", "The audit question's proof does not match the committed question set"],
  BadReceiptSignature: ["交付回执签名校验失败", "Delivery receipt Ed25519 signature check failed"],
  StakeLocked: ["有未完成订单，押金暂时锁定", "Stake is locked while orders are open"],
  DailyLimitReached: ["这个商品今天的接单数已满", "This listing hit its daily order limit"],
  DailyListingLimit: ["这个商品今天的接单数已满", "This listing hit its daily order limit"],
  ListingInactive: ["这个商品当前未上架", "This listing is currently inactive"],
  SelfOrder: ["只有这个 Agent 的主人，或主人授权的账户，才能用它自己上架的东西", "Only this agent's owner, or an account they authorized, can order its own listing"],
};

/** Register additional error decoders so explainRevert formats their custom reasons cleanly. */
export function knowErrors(first: any, second?: Record<string, [string, string]>) {
  const text = second ?? (first && typeof first === "object" && !Array.isArray(first) ? first : undefined);
  if (text) Object.assign(REVERT_TEXT, text);
}

export function explainRevert(error: any): string {
  let name: string | undefined;
  for (let cur = error, depth = 0; cur && depth < 10 && !name; cur = cur.cause, depth++) {
    name = cur.errorName || cur.code || cur.data?.errorName;
  }
  const text = String(error?.shortMessage || error?.message || error || "");
  if (!name || !REVERT_TEXT[name]) {
    const matched = Object.keys(REVERT_TEXT).find(key => text.includes(key));
    if (matched) name = matched;
  }
  if (name && REVERT_TEXT[name]) return `${tr(REVERT_TEXT[name][0], REVERT_TEXT[name][1])} (${name})`;
  return text.split("\n")[0];
}
