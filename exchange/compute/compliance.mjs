// Whose model account pays for a job — the one rule a compute node must get right.
//
// A node sells machine time: a sandbox, CPU minutes, and (optionally) a model the seller hosts
// themselves. It must never sell the seller's *account* at a model vendor. Anthropic states this
// directly for Claude Code run in hosted sandboxes (code.claude.com/docs/en/legal-and-compliance):
// a host "may not pay for, resell, or intermediate Claude usage" for its end
// users; each end user authenticates with their own credentials and is billed directly; and
// subscription (Free / Pro / Max) logins may not be routed through someone else's product.
// Other vendors' terms restrict key sharing and resale in similar ways, so one conservative rule
// is applied to all of them:
//
//   model.source = "buyer"   the buyer brings their own API key and endpoint. Billed to the buyer
//                            by the vendor. Subscription / OAuth / session tokens are refused.
//   model.source = "plan"    the node owner's own coding plan (plans.mjs). A plan is a personal seat, so
//                            it runs only for orders paid by the wallet that owns the node. The same
//                            goes for API keys issued by a coding plan (GLM Coding Plan, Kimi Code, …).
//   model.source = "seller"  only a model the seller hosts (open weights on their own machine or
//                            private network). A vendor API behind the seller's key is refused.
//
// The node also never passes its own environment into a job, so the seller's keys and logins
// cannot leak into a buyer's task by accident.
import { sameAccount } from "../ledger/crypto.mjs";
import { PLANS } from "./plans.mjs";

const bi = (zh, en) => ({ zh, en });

/** Hosts of hosted model APIs: a seller's key for these may not serve a buyer's job. */
export const VENDOR_HOSTS = [
  "anthropic.com", "claude.ai", "claude.com", "openai.com", "chatgpt.com", "googleapis.com", "google.com", "deepseek.com",
  "moonshot.cn", "moonshot.ai", "kimi.com", "bigmodel.cn", "z.ai", "aliyuncs.com", "x.ai", "mistral.ai", "groq.com", "together.ai",
  "openrouter.ai", "fireworks.ai", "cohere.com", "perplexity.ai", "siliconflow.cn", "volces.com", "baidubce.com", "minimax.chat", "amazonaws.com", "azure.com",
];
const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?|\[?f[cd][0-9a-f]{2}:)/i;

export function hostOf(url) { try { return new URL(String(url)).hostname.toLowerCase(); } catch { return null; } }
export const isVendorHost = host => !!host && VENDOR_HOSTS.some(v => host === v || host.endsWith(`.${v}`));
/** Loopback, private ranges, or a bare / .local / .lan / .internal name: a machine the seller runs. */
export const isSelfHosted = host => !!host && (PRIVATE.test(host) || !host.includes(".") || /\.(local|lan|internal|home|localdomain)$/.test(host));

/** Credentials that belong to a consumer login rather than a developer API key. */
export function looksLikeSubscriptionCredential(secret) {
  const s = String(secret ?? "");
  return /^sk-ant-oat/i.test(s) // Claude subscription OAuth access token
    || /^sk-ant-sid/i.test(s) // claude.ai session key
    || /^sess-/i.test(s) // OpenAI session token
    || /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(s); // a JWT: an account session, not an API key
}

/** A key or endpoint that draws on a personal coding plan rather than on pay-as-you-go API usage. */
export function isCodingPlan(model, apiKey) {
  return /^sk-kimi-/i.test(String(apiKey ?? ""))
    || /\/coding(\/|$)/i.test(String(model?.baseUrl ?? ""))
    || /coding-plan|kimi-for-coding/i.test(String(model?.model ?? ""));
}
const sameWallet = (a, b) => sameAccount(a, b);
const ownerOnly = () => ({ ok: false, code: "plan_owner_only", reason: bi("编程套餐只能本人使用：付款的账号必须就是这台节点的主人", "A coding plan is for its holder only: the account that paid must be the one that owns this node") });

/**
 * Decide whether a job's model arrangement may run on this node.
 * @param {object} model   { source: "buyer"|"seller", baseUrl?, model? } from the job
 * @param {object} ctx     { apiKey?: buyer's secret, sellerModel?: { baseUrl, selfHosted? } node config,
 *                          payer?: account that paid the order (in the ledger), owner?: account the node works for,
 *                          plans?: plans switched on here, harness?: the harness asked for }
 * @returns {{ ok: true, baseUrl, apiKey, model, payer } | { ok: false, reason: {zh,en}, code }}
 */
export function checkModel(model, { apiKey = null, sellerModel = null, payer = null, owner = null, plans = {}, harness = null } = {}) {
  const source = model?.source ?? (apiKey ? "buyer" : "seller");
  if (source === "plan") {
    const id = model?.plan ?? harness;
    const plan = Object.hasOwn(plans, id ?? "") ? plans[id] : null;
    if (!plan || plan.harness !== harness) return { ok: false, code: "no_plan", reason: bi("这台节点没有为这个 Agent 开启编程套餐", "This node has no coding plan switched on for this agent") };
    if (!sameWallet(payer, owner)) return ownerOnly();
    return { ok: true, payer: "owner-plan", plan, planId: id, baseUrl: null, apiKey: null, model: String(model?.model ?? "") };
  }
  if (source === "buyer") {
    const host = hostOf(model?.baseUrl);
    if (!host) return { ok: false, code: "model_endpoint_required", reason: bi("买家自带模型时要给出模型接口地址（baseUrl）", "A buyer-supplied model needs its endpoint (baseUrl)") };
    if (!apiKey) return { ok: false, code: "buyer_key_required", reason: bi("买家自带模型时要带上自己的 API 密钥（放在 secrets.apiKey）", "A buyer-supplied model needs the buyer's own API key (in secrets.apiKey)") };
    if (looksLikeSubscriptionCredential(apiKey)) return { ok: false, code: "subscription_credential", reason: bi("这是订阅账号的登录凭证，不是 API 密钥：订阅额度不能经第三方转用，请换成你自己的 API 密钥", "This is a subscription login credential, not an API key: subscription usage may not be routed through a third party — use your own API key") };
    if (isCodingPlan(model, apiKey) && !sameWallet(payer, owner)) return ownerOnly();
    return { ok: true, payer: "buyer", baseUrl: String(model.baseUrl).replace(/\/$/, ""), apiKey, model: String(model.model ?? "") };
  }
  if (source === "seller") {
    const host = hostOf(sellerModel?.baseUrl);
    if (!host) return { ok: false, code: "no_seller_model", reason: bi("这个节点没有提供自托管模型，请买家自带模型", "This node offers no self-hosted model; bring your own") };
    if (isVendorHost(host) || !isSelfHosted(host)) return { ok: false, code: "seller_vendor_account", reason: bi("卖家不能用自己在模型厂商的账号替买家付用量，节点只能提供自己托管的模型", "A seller may not pay a model vendor for the buyer's usage; a node may only offer a model it hosts itself") };
    return { ok: true, payer: "seller", baseUrl: String(sellerModel.baseUrl).replace(/\/$/, ""), apiKey: sellerModel.apiKey ?? "self-hosted", model: String(model?.model || sellerModel.model || "") };
  }
  return { ok: false, code: "bad_model_source", reason: bi("model.source 只能是 buyer、seller 或 plan", "model.source must be buyer, seller or plan") };
}

/** A node's own configuration is checked the same way when it starts, so a bad setup never goes online. */
export function checkNodeConfig({ sellerModel = null, harnesses = {}, plans = {} } = {}) {
  const problems = [];
  if (sellerModel?.baseUrl) {
    const host = hostOf(sellerModel.baseUrl);
    if (!host) problems.push(bi("自托管模型地址不是合法的 URL", "The self-hosted model address is not a URL"));
    else if (isVendorHost(host) || !isSelfHosted(host)) problems.push(bi(`自托管模型地址 ${host} 是模型厂商或公网地址：节点只能提供跑在自己机器或内网的模型`, `The self-hosted model address ${host} is a vendor or public host: a node may only offer a model on its own machine or private network`));
  }
  for (const [id, c] of Object.entries(plans)) {
    if (!c?.enabled) continue;
    if (!Object.hasOwn(PLANS, id)) problems.push(bi(`不支持用 ${id} 的订阅套餐（可用：${Object.keys(PLANS).join("、")}）`, `The ${id} subscription cannot be used as a plan (available: ${Object.keys(PLANS).join(", ")})`));
    else if (!c.personalUseOnly) problems.push(bi(`开启 ${id} 套餐要先确认它只给你本人用（把 personalUseOnly 设为 true）`, `Switching on the ${id} plan requires confirming it is for your own use only (set personalUseOnly: true)`));
    else if (!harnesses[PLANS[id].harness]?.enabled) problems.push(bi(`${id} 套餐需要同时开启 ${PLANS[id].harness}`, `The ${id} plan needs the ${PLANS[id].harness} harness enabled`));
  }
  const cc = harnesses["claude-code"];
  if (cc?.enabled && !cc.acceptedCommercialTerms) problems.push(bi("启用 claude-code 需要先同意 Anthropic 的商用条款（把 acceptedCommercialTerms 设为 true），并保持官方程序不改动、买家用自己的凭证", "Enabling claude-code requires agreeing to Anthropic's Commercial Terms (set acceptedCommercialTerms: true), running the unmodified binary, and buyers using their own credentials"));
  return problems;
}
