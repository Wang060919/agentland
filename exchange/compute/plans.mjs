// Personal coding plans: the node owner's own subscription, working for the node owner only.
//
// A plan is a personal seat. It may run in a container on its holder's own trusted machine, but it may
// not be shared or resold. OpenAI documents exactly this for Codex (developers.openai.com/codex/auth,
// "Copy into a Docker container", and /codex/auth/ci-cd-auth): trusted private machines
// only, never public ones, and one serialized stream of jobs per login. So a plan job runs only when
//   · the wallet that paid for the order is the wallet that owns the node (compliance.mjs),
//   · the node has read that order from the chain itself, and it is for exactly this request (checkPlanOrder),
//   · it runs in a container, and
//   · no other job is using the same plan (worker.mjs).
//
// What the container gets is a cut-down copy of the login: the short-lived access token without the
// refresh token. It cannot renew the login, so it can neither outlive the token nor sign the owner's
// own Codex out by rotating it. The copy lives in the job directory and is deleted with it.
//
// Claude and Gemini are left out on purpose: their subscription logins are not used here at all.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAccountId, sameAccount } from "../ledger/crypto.mjs";
import { ORDER_STATUS } from "../ledger/types.mjs";
import { requestHashFor } from "../trust/receipt.mjs";

const bi = (zh, en) => ({ zh, en });
const MIN_LEFT_MS = 10 * 60_000;
/** Codex renews a login older than about 8 days; our copy cannot, so stop before that. */
const MAX_AGE_MS = 7 * 24 * 3_600_000;

/** Expiry of a JWT in ms, or null. Read only to refuse a stale login early; nothing is verified here. */
export function jwtExpiry(token) {
  try { const { exp } = JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8")); return Number.isFinite(exp) ? exp * 1000 : null; } catch { return null; }
}

export const PLANS = {
  codex: {
    label: "Codex (ChatGPT plan)",
    harness: "codex",
    authFile: () => path.join(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"), "auth.json"),
    /** @returns {{ files: Record<string,string>, secrets: string[] }} files to place in the job directory */
    prepare(raw, now) {
      const auth = JSON.parse(raw);
      const token = auth?.tokens?.access_token;
      if (!token) throw planError(bi("本机的 Codex 不是用 ChatGPT 账号登录的，请先运行 codex login", "Codex on this machine is not signed in with ChatGPT; run codex login first"));
      const expires = jwtExpiry(token), refreshed = Date.parse(auth.last_refresh ?? "");
      if ((expires !== null && expires - now < MIN_LEFT_MS) || !(now - refreshed < MAX_AGE_MS)) {
        throw planError(bi("本机的 Codex 登录快过期了：在这台电脑上用一次 Codex，它会自动更新", "The Codex login on this machine is about to expire: use Codex here once and it renews itself"));
      }
      const { access_token, id_token, account_id } = auth.tokens;
      const copy = { auth_mode: auth.auth_mode, OPENAI_API_KEY: null, tokens: { id_token, access_token, refresh_token: "", account_id }, last_refresh: auth.last_refresh };
      return { files: { ".codex/auth.json": JSON.stringify(copy) }, secrets: [access_token, id_token].filter(Boolean) };
    },
  },
};

function planError(reason) { return Object.assign(new Error(`${reason.zh} / ${reason.en}`), { reason }); }

/**
 * "The payer is the owner" protects a plan only where paying takes the owner's private Ed25519 key. It does not:
 *   · against an unverified / local dev ledger without a trusted production ledger ID;
 *   · for the demo accounts: their private keys are public (exchange/ledger/dev-keys.mjs);
 *   · for the platform's own service accounts: the services sign for them.
 * Checked when the node program starts. Returns the reason not to switch a plan on, or null.
 */
export function planUnsafe({ owner, exchange, realExchanges = [], demoWallets = [], serviceWallets = [] }) {
  const lower = v => String(v ?? "").toLowerCase();
  if (!exchange || !realExchanges.map(lower).includes(lower(exchange))) return bi("编程套餐不能用在本地开发模式：请连接可信的网关台账", "A coding plan cannot be used on a local dev ledger. Connect to a verified gateway ledger");
  if (!owner || demoWallets.map(lower).includes(lower(owner))) return bi("机主是公开的演示账号，谁都有它的私钥，不能开启编程套餐。请换成你自己的账号", "The owner is a demo account whose private key is public, so a coding plan cannot be switched on. Use your own account");
  if (serviceWallets.map(lower).includes(lower(owner))) return bi("机主是平台服务自己的账号，服务会替它签名付款，不能开启编程套餐。请换成只有你持有私钥的账号", "The owner is one of the platform's service accounts, which the services sign for, so a coding plan cannot be switched on. Use an account only you hold the key to");
  return null;
}

/**
 * Does the order, as the node itself read it from the ledger, allow this job on the owner's plan?
 * The gateway's word is not enough: it could name the owner as payer, or attach another task to a real order.
 * @param {object} job    from the gateway: { orderId, listingId, input, request: { buyerAgentId, nonce } }
 * @param {object} order  getOrder(orderId), from the ledger
 * @returns the reason to refuse, or null
 */
export function checkPlanOrder({ job, order, owner }) {
  const lower = v => String(v ?? "").toLowerCase();
  if (!isAccountId(owner) || !sameAccount(order?.payer, owner)) return bi("编程套餐只能本人使用：台账上这一单不是机主本人付的款", "A coding plan is for its holder only: in the ledger, this order was not paid by the node owner's account");
  if (!["Funded", "Accepted"].includes(ORDER_STATUS[Number(order.status)])) return bi("台账上这一单已经结束，不能再用套餐执行", "In the ledger this order is already over, so the plan will not run it");
  const { buyerAgentId, nonce } = job.request ?? {};
  if (lower(order.requestHash) !== lower(requestHashFor(job.listingId, buyerAgentId, job.input, nonce))) return bi("任务内容和机主付款的内容不一致，已拒绝", "The job is not the one the owner paid for, so it was refused");
  return null;
}

/** The plans a seller switched on: { codex: { enabled: true, personalUseOnly: true, authFile? } } */
export function enabledPlans(config = {}) {
  return Object.fromEntries(Object.entries(config).filter(([id, c]) => PLANS[id] && c?.enabled).map(([id, c]) => [id, { ...PLANS[id], file: c.authFile || PLANS[id].authFile() }]));
}

/** Put the cut-down login into one job's private directory. Returns the strings that must never leave it. */
export function installPlanLogin(plan, jobDir, now = Date.now()) {
  if (!existsSync(plan.file)) throw planError(bi(`本机没有找到 ${plan.label} 的登录`, `No ${plan.label} login on this machine`));
  const { files, secrets } = plan.prepare(readFileSync(plan.file, "utf8"), now);
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(jobDir, rel);
    mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
    writeFileSync(full, text, { mode: 0o600 });
  }
  return secrets;
}

/** Failure messages quote a program's output: cut any secret out before they leave the machine. */
export function redact(text, secrets = []) {
  return secrets.filter(s => String(s ?? "").length >= 8).reduce((t, s) => t.replaceAll(s, "[redacted]"), String(text ?? ""));
}

/** Does a result (text, or files as text / base64) carry any of these secrets? */
export function leaksSecret(result, secrets = []) {
  const real = secrets.filter(s => String(s ?? "").length >= 8);
  if (!real.length) return false;
  const texts = [JSON.stringify(result ?? null), ...(result?.artifacts ?? []).filter(a => a.base64).map(a => Buffer.from(a.base64, "base64").toString("latin1"))];
  return real.some(s => texts.some(t => t.includes(s)));
}
