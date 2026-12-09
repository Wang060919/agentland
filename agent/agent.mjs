// Dotti, the autonomous buyer. One sentence from the owner →
//   plan (LLM understands) → per need: read pre-auth budget → score sellers (rules decide money)
//   → post a Demand on the ledger → pay the gateway's HTTP 402 quote into Alipay escrow → verify
//   the Ed25519 seller receipt (4 checks) → confirm (or challenge) → log every decision with its reason.
import { CNY_ASSET, LEDGER_ID, sha256Hex } from "../exchange/ledger/crypto.mjs";
import { ASSET_TYPES } from "../exchange/ledger/types.mjs";
import { payAndInvoke } from "../exchange/gateway/client.mjs";
import { planTask } from "./planner.mjs";
import { fmtCny, scoreCandidates } from "./scorer.mjs";

/**
 * @param {object} deps
 * @param {{ ledger: object, account: object }} [deps.wallet]  the agent's Ed25519 session identity + ledger client
 * @param {object} [deps.ledger]                               ledger client (shorthand when not using wallet)
 * @param {object} [deps.account]                              Ed25519 session signer account
 * @param {string} [deps.ledgerId]
 * @param {string} [deps.exchange]                             alias for ledgerId
 * @param {string} deps.gatewayUrl
 * @param {bigint} deps.buyerAgentId
 * @param {object|null} deps.llm  agent/llm.mjs client, or null for rule-based planning
 */
export function createAgent({ wallet = null, ledger: ledgerArg = null, account: accountArg = null, ledgerId = null, exchange = null, gatewayUrl, buyerAgentId, llm = null, autoConfirm = true, name = "Dotti" }) {
  const ledger = ledgerArg ?? wallet?.ledger;
  const account = accountArg ?? wallet?.account;
  if (!ledger || !account) throw new Error("createAgent requires ledger and account");
  const resolvedLedgerId = ledgerId ?? exchange ?? ledger.ledgerId ?? LEDGER_ID;
  const resolvedWallet = wallet ?? { ledger, account };

  const read = (functionName, args = []) => ledger.read(functionName, args);
  async function writeFrom(from, functionName, args = []) {
    const signer = from?.account ?? from;
    const out = await ledger.write(signer, functionName, args);
    return { hash: out.txHash, txHash: out.txHash, result: out.result };
  }
  async function write(functionName, args = []) {
    return writeFrom(account, functionName, args);
  }

  async function budget() {
    const [m, [total, today]] = await Promise.all([
      read("getMandate", [buyerAgentId, account.address]),
      read("remainingBudget", [buyerAgentId, account.address]),
    ]);
    return { total, today, perOrder: m.perOrderLimit, allowedAssetTypes: Number(m.allowedAssetTypes), revoked: m.revoked, validUntil: m.validUntil };
  }

  async function catalog() {
    const res = await fetch(`${gatewayUrl.replace(/\/$/, "")}/listings`);
    if (!res.ok) throw new Error(`gateway /listings → ${res.status}`);
    return (await res.json()).listings;
  }

  /**
   * @param {string} task
   * @param {(decision) => void} [onUpdate]  called after every state change (for live UIs)
   */
  async function runTask(task, onUpdate = () => {}) {
    const decision = { agent: name, task, startedAt: Date.now(), status: "planning", planner: null, note: null, steps: [], log: [] };
    const log = (zh, en) => { decision.log.push({ at: Date.now(), zh, en }); onUpdate(decision); };
    try {
      const items = await catalog();
      const plan = await planTask(task, items, llm);
      decision.planner = plan.planner;
      decision.note = plan.note ?? null;
      if (plan.fallbackReason) log(`改用规则规划（${plan.fallbackReason.zh}）`, `Switched to rule-based planning (${plan.fallbackReason.en})`);
      log(`${name} 把任务拆成 ${plan.steps.length} 个需求（${plan.planner}）`, `${name} split the task into ${plan.steps.length} ${plan.steps.length === 1 ? "need" : "needs"} (${plan.planner})`);
      if (!plan.steps.length) {
        decision.status = "nothing-to-buy";
        log("目录里没有能满足这个任务的能力", "Nothing in the catalog can do this task");
        return decision;
      }
      decision.status = "running";
      const byId = new Map(items.map(l => [l.id, l]));

      for (const step of plan.steps) {
        const record = { need: step.need, input: step.input, units: step.units, status: "scoring" };
        decision.steps.push(record);
        const b = await budget();
        if (b.revoked || Number(b.validUntil) * 1000 < Date.now()) {
          record.status = "blocked";
          record.reason = { zh: "主人的预算授权已撤销或过期", en: "the owner's budget mandate is revoked or expired" };
          log(`「${step.need.zh}」：${record.reason.zh}`, `"${step.need.en}": ${record.reason.en}`);
          continue;
        }
        const scored = scoreCandidates(step.candidateIds.map(id => byId.get(id)).filter(Boolean), { units: step.units, budget: b });
        record.reason = scored.reason;
        record.candidates = [...scored.ranked, ...scored.excluded].map(r => ({
          id: r.listing.id, name: r.listing.name, nameEn: r.listing.nameEn ?? r.listing.name, amount: r.amount.toString(), score: r.score ?? null, parts: r.parts ?? null, excluded: r.excluded ?? null,
        }));
        log(`「${step.need.zh}」：${scored.reason.zh}`, `"${step.need.en}": ${scored.reason.en}`);
        if (!scored.chosen) { record.status = "no-seller"; continue; }

        const chosen = scored.chosen.listing;
        record.chosen = { id: chosen.id, name: chosen.name, nameEn: chosen.nameEn ?? chosen.name, amount: scored.chosen.amount.toString() };
        record.status = "demand";
        const demand = await write("postDemand", [
          buyerAgentId,
          sha256Hex(`${task} :: ${step.need.zh}`),
          chosen.settleAsset || CNY_ASSET,
          scored.chosen.amount,
          BigInt(Math.floor(Date.now() / 1000) + 3600),
          1 << ASSET_TYPES.indexOf(chosen.assetType),
          true,
        ]);
        record.demandId = demand.result.toString();
        record.demandTx = demand.hash;
        log(`发布需求单 #${record.demandId}（最高价 ${fmtCny(scored.chosen.amount)}）`, `Posted demand #${record.demandId} (max price ${fmtCny(scored.chosen.amount)})`);

        record.status = "paying";
        onUpdate(decision);
        const out = await payAndInvoke({
          gatewayUrl, listingId: chosen.id, buyerAgentId, input: step.input, units: step.units,
          nonce: `${decision.startedAt}-${decision.steps.length}`, wallet: resolvedWallet, demandId: BigInt(record.demandId),
        });
        record.orderId = out.orderId?.toString();
        record.txs = out.txs;
        if (out.failed) {
          record.status = "refunded";
          record.error = out.message || out.error;
          log(`订单 #${record.orderId}：卖家执行失败，已自动拒单退款`, `Order #${record.orderId}: seller failed, auto-rejected and refunded`);
          continue;
        }
        record.result = out.result;
        record.unitsUsed = out.unitsUsed;
        record.verified = out.verified;
        record.deliveryTx = out.deliveryTx;
        log(
          `订单 #${record.orderId}：卖家已交付，回执校验${out.verified ? "通过（签名 / 指纹 / 请求 / 输出）" : `失败：${out.verification?.reason}`}`,
          `Order #${record.orderId}: delivered, receipt check ${out.verified ? "passed (signature / fingerprint / request / output)" : `failed: ${out.verification?.reason}`}`,
        );

        const proven = Number(chosen.reputation?.totalSold ?? 0) > 0 && Number(chosen.reputation?.challengesLost ?? 0) === 0;
        if (!out.verified) {
          const c = await write("challenge", [out.orderId, sha256Hex(`receipt-mismatch:${out.orderId}:${out.verification?.reason}`)]);
          record.challengeTx = c.hash;
          record.status = "challenged";
          log(`订单 #${record.orderId}：回执对不上，${name} 发起挑战`, `Order #${record.orderId}: receipt mismatch, ${name} filed a challenge`);
        } else if (autoConfirm && proven) {
          const c = await write("confirmDelivery", [out.orderId]);
          record.confirmTx = c.hash;
          record.status = "settled";
          log(`订单 #${record.orderId}：老卖家、回执全过，${name} 自动验收，已结算`, `Order #${record.orderId}: proven seller, receipt passed — ${name} auto-confirmed and settled`);
        } else {
          record.status = "awaiting-review";
          log(`订单 #${record.orderId}：${autoConfirm ? "新卖家首单，" : ""}留给主人在审核窗口内验收或挑战`, `Order #${record.orderId}: ${autoConfirm ? "new seller's first order — " : ""}left for the owner to confirm or challenge in the review window`);
        }
      }
      decision.status = decision.steps.every(s => s.status === "settled" || s.status === "awaiting-review") ? "done" : "partial";
    } catch (error) {
      decision.status = "error";
      decision.error = error.message;
      log(`出错：${error.message}`, `Error: ${error.message}`);
    } finally {
      decision.finishedAt = Date.now();
      onUpdate(decision);
    }
    return decision;
  }

  /** All capabilities settle natively in CNY via the agent's mandated session identity. */
  function payingWallet() {
    return resolvedWallet;
  }

  return {
    runTask,
    budget,
    catalog,
    read,
    write,
    writeFrom,
    wallet: resolvedWallet,
    payingWallet,
    ledger,
    ledgerId: resolvedLedgerId,
    exchange: resolvedLedgerId,
    account,
    gatewayUrl,
    buyerAgentId,
    name,
  };
}
