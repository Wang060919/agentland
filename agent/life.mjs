// Dotti's autonomous life. Between the owner's tasks the agent lives in the office:
//   · it visits shops and asks each one for a live HTTP 402 CNY quote (free),
//     remembering price, guarantee deposit, seller reputation and whether a canary set is committed;
//   · back at its desk it turns what it saw into SUGGESTIONS — each derived deterministically from
//     ledger facts, carrying evidence and one concrete action the owner can approve;
//   · approved actions execute with the mandated session identity, bounded by the Alipay pre-auth card.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CNY_ASSET, ZERO_ACCOUNT, sameAccount, sha256Hex } from "../exchange/ledger/crypto.mjs";
import { ASSET_TYPES, ORDER_STATUS } from "../exchange/ledger/types.mjs";
import { payAndInvoke } from "../exchange/gateway/client.mjs";
import { addressOf } from "./address.mjs";
import { fmtCny, fmtMoney } from "./scorer.mjs";

const bi = (zh, en) => ({ zh, en });
const FINAL = ["Settled", "Refunded", "Rejected", "Slashed"];
const nz = l => l.name;
const ne = l => l.nameEn ?? l.name;

/** Smallest sensible first purchase per provider kind (used by "try it" suggestions). */
export const SAMPLE = {
  wordlink: { input: { prompt: 'Give me one example sentence using "serendipity".' }, units: 1 },
  "fake-wordlink": { input: { prompt: 'Give me one example sentence using "serendipity".' }, units: 1 },
  rtmpose: { input: { exercise: "squat", reps: 5 }, units: 5 },
  "gpu-node": { input: { job: "warm-up benchmark", minutes: 2 }, units: 2 },
  chronicle: { input: { query: "what happened in town today" }, units: 1 },
  inkwork: { input: { prompt: "画一台螺旋千斤顶的工程三视图、剖视图与爆炸拆解图", view: "all", theme: "blueprint" }, units: 1 },
};

/**
 * @param {object} p
 * @param {object} p.agent
 * @param {string|(() => string|null)} p.auditorUrl
 * @param {object} [p.chain]  agent/ledger-cache.mjs: shared event cache across tenants
 */
export function createLife({ agent, auditorUrl, now = () => Date.now(), tryable = Object.keys(SAMPLE), stateFile = null, chain = null }) {
  const { account, buyerAgentId, gatewayUrl, name } = agent;
  const fmt = v => fmtCny(v);
  const money = v => fmtMoney(v);

  const discovered = new Map();
  const diary = [];
  const suggestions = new Map();
  const closed = new Set();
  const ordered = new Set();
  const orderCache = new Map();
  let activity = { type: "resting", at: "home", since: now(), line: bi("在家待命", "Waiting at home") };
  let ticks = 0;
  let busy = false;
  const stats = { visits: 0, accepted: 0, dismissed: 0 };

  function persist() {
    if (!stateFile) return;
    const payload = {
      schema: "agentland-life/v1",
      ticks, stats, activity, diary,
      closed: [...closed],
      ordered: [...ordered],
      discovered: Object.fromEntries([...discovered].map(([k, v]) => [k, { ...v, price: String(v.price ?? 0), stake: String(v.stake ?? 0) }])),
      suggestions: [...suggestions.values()],
    };
    try {
      mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(payload)}\n`);
      renameSync(tmp, stateFile);
    } catch { /* office keeps running if disk write fails */ }
  }
  if (stateFile && existsSync(stateFile)) {
    try {
      const saved = JSON.parse(readFileSync(stateFile, "utf8"));
      if (saved?.schema === "agentland-life/v1") {
        ticks = Number(saved.ticks) || 0;
        if (saved.stats && typeof saved.stats === "object") Object.assign(stats, saved.stats);
        if (saved.activity?.line?.zh && saved.activity?.line?.en) activity = saved.activity;
        if (Array.isArray(saved.diary)) diary.push(...saved.diary.slice(-80));
        for (const id of saved.closed ?? []) closed.add(String(id));
        for (const id of saved.ordered ?? []) ordered.add(String(id));
        for (const [k, v] of Object.entries(saved.discovered ?? {})) {
          discovered.set(k, { ...v, price: BigInt(v.price ?? 0), stake: BigInt(v.stake ?? 0) });
        }
        for (const s of saved.suggestions ?? []) if (s?.id) suggestions.set(s.id, s);
      }
    } catch { /* corrupt file starts fresh */ }
  }
  const remember = discovered.set.bind(discovered);
  discovered.set = (k, v) => { const r = remember(k, v); persist(); return r; };
  const markOrdered = ordered.add.bind(ordered);
  ordered.add = k => { const r = markOrdered(k); persist(); return r; };

  const setActivity = (type, at, line, doing = null, talk = null) => {
    activity = { type, at, since: now(), line, ...(doing && { doing }), ...(talk && { talk }) };
  };
  const note = (kind, zh, en, extra = {}) => {
    diary.push({ at: now(), kind, zh, en, ...extra });
    if (diary.length > 80) diary.shift();
    persist();
  };
  const repText = l => {
    const sold = Number(l.reputation?.totalSold ?? 0), lost = Number(l.reputation?.challengesLost ?? 0);
    const q = Number(l.reputation?.qualityScoreBps ?? 0) / 100;
    return sold + lost > 0
      ? bi(`卖家信誉 ${q}%（成交 ${sold}${lost ? `，被抓 ${lost}` : ""}）`, `seller reputation ${q}% (${sold} sold${lost ? `, caught ${lost}×` : ""})`)
      : bi("新卖家，还没有成交", "new seller, no sales yet");
  };

  async function liveCatalog() {
    return (await agent.catalog()).filter(l => l.ledgerListingId && l.active !== false);
  }

  /** Walk to a shop and ask for a live HTTP 402 CNY quote (free). */
  async function visit(l) {
    setActivity("looking", l.id, bi(`在「${nz(l)}」门口问价`, `Asking "${ne(l)}" for a quote`));
    const sample = SAMPLE[l.provider] ?? { input: {}, units: 1 };
    const res = await fetch(`${gatewayUrl.replace(/\/$/, "")}/invoke/${encodeURIComponent(l.id)}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-quote-only": "1" },
      body: JSON.stringify({ buyerAgentId: String(buyerAgentId), input: sample.input, units: 1, nonce: `look-${now()}`, quoteOnly: true }),
    });
    const quote = res.status === 402 ? (await res.json()).quote : null;
    const canary = !/^0x0+$/.test(await agent.read("canaryRoot", [BigInt(l.ledgerListingId)]));
    const seen = {
      at: now(),
      price: quote?.price ?? l.price,
      stake: l.stake,
      sold: Number(l.reputation?.totalSold ?? 0),
      lost: Number(l.reputation?.challengesLost ?? 0),
      canary,
    };
    const before = discovered.get(l.id);
    discovered.set(l.id, seen);
    stats.visits += 1;
    const rep = repText(l);
    if (!before) {
      note("discover",
        `发现「${nz(l)}」：${fmtCny(seen.price)}，保证金 ${fmtCny(seen.stake)}，${rep.zh}${canary ? "，已承诺抽查题库" : ""}`,
        `Found "${ne(l)}": ${fmtCny(seen.price)}, deposit ${fmtCny(seen.stake)}, ${rep.en}${canary ? ", canary set committed" : ""}`,
        { listingId: l.id });
    } else if (before.lost !== seen.lost && seen.lost > 0) {
      note("warn", `「${nz(l)}」的卖家被抓到作假了，以后不去`, `The seller of "${ne(l)}" was caught cheating — I'll stay away`, { listingId: l.id });
    } else if (String(before.price) !== String(seen.price)) {
      note("price", `「${nz(l)}」改价了：${fmt(before.price)} → ${fmt(seen.price)}`, `"${ne(l)}" changed its price: ${fmt(before.price)} → ${fmt(seen.price)}`, { listingId: l.id });
    }
    return seen;
  }

  async function myOrders() {
    const logs = chain
      ? await chain.ordersOf(buyerAgentId)
      : (await agent.ledger.getEvents({ scope: "exchange", eventName: "OrderCreated" }))
          .filter(ev => String(ev.args.buyerAgentId) === String(buyerAgentId))
          .map(ev => ({ orderId: BigInt(ev.args.orderId), listingId: BigInt(ev.args.listingId) }));
    const out = [];
    for (const { orderId: id, listingId } of logs) {
      let status = orderCache.get(String(id)) ?? chain?.closed.get(String(id))?.statusName;
      let order;
      if (!status) {
        order = await agent.read("getOrder", [id]);
        status = ORDER_STATUS[Number(order.status)];
        if (FINAL.includes(status)) {
          orderCache.set(String(id), status);
          chain?.closed.set(String(id), { ...order, id: String(id), listingId: String(order.listingId), statusName: status });
        }
      }
      out.push({ id, listingId: String(listingId), status, order });
    }
    return out;
  }

  /** Recompute open suggestions deterministically from current ledger facts. */
  async function evaluate(items) {
    items ??= await liveCatalog();
    const byLedgerId = new Map(items.map(l => [String(l.ledgerListingId), l]));
    const [budget, orders] = await Promise.all([agent.budget(), myOrders()]);
    for (const o of orders) { const l = byLedgerId.get(o.listingId); if (l) ordered.add(l.id); }
    const want = new Map();
    const add = s => { if (!closed.has(s.id)) want.set(s.id, s); };
    const lostOf = l => Number(l?.reputation?.challengesLost ?? 0);
    const soldOf = l => Number(l?.reputation?.totalSold ?? 0);
    const secondsNow = Math.floor(now() / 1000);

    // R1 · deliveries waiting in the review window, from clean sellers → confirm them
    const reviewing = orders.filter(o => o.status === "Delivered" && Number(o.order.reviewBy) > secondsNow);
    const clean = reviewing.filter(o => lostOf(byLedgerId.get(o.listingId)) === 0);
    if (clean.length) {
      const total = clean.reduce((s, o) => s + o.order.amount, 0n);
      add({
        id: `confirm:${clean.map(o => o.id).join("-")}`, kind: "confirm", tone: "ok",
        title: bi(`${clean.length} 单已交付，回执都验过了，帮你确认收货？`, clean.length === 1 ? "1 order was delivered with a verified receipt. Confirm it?" : `${clean.length} orders were delivered with verified receipts. Confirm them?`),
        body: bi("确认后支付宝担保交易按 90/5/5 分账给卖家。不确认的话，审核期一过也会自动结算。", "Confirming settles the Alipay escrow 90/5/5 to the seller. If you do nothing they settle automatically when the review window closes."),
        evidence: [[bi("订单", "Orders"), clean.map(o => `#${o.id}`).join(" ")], [bi("合计", "Total"), money(total)]],
        action: { type: "confirm", orderIds: clean.map(o => String(o.id)) },
        cta: bi("确认收货", "Confirm"),
      });
    }
    // R2 · delivery in review whose seller has since been caught → challenge it
    for (const o of reviewing.filter(o => lostOf(byLedgerId.get(o.listingId)) > 0)) {
      const l = byLedgerId.get(o.listingId);
      add({
        id: `challenge:${o.id}`, kind: "challenge", tone: "danger", at: l.id,
        title: bi(`订单 #${o.id} 的卖家刚被抓到作假，要挑战这一单吗？`, `The seller of order #${o.id} was just caught cheating — challenge this order?`),
        body: bi(`「${nz(l)}」这单还在担保审核期。发起申诉后资金会继续冻结，等平台裁决并退回支付宝。`, `"${ne(l)}" is still in its review window. A challenge keeps the Alipay escrow frozen until the platform rules and refunds you.`),
        evidence: [[bi("金额", "Amount"), money(o.order.amount)], [bi("卖家被抓", "Seller caught"), `${lostOf(l)}×`]],
        action: { type: "challenge", orderId: String(o.id), listingId: l.id },
        cta: bi("发起挑战", "Challenge"),
      });
    }
    // R3 / R4 · shops seen but never bought from
    const fresh = items.filter(l => discovered.has(l.id) && !ordered.has(l.id) && lostOf(l) === 0 && tryable.includes(l.provider));
    for (const l of fresh) {
      const seen = discovered.get(l.id);
      const sample = SAMPLE[l.provider];
      const amount = BigInt(l.price) * BigInt(sample.units);
      const typeOk = (budget.allowedAssetTypes & (1 << ASSET_TYPES.indexOf(l.assetType))) !== 0;
      if (!typeOk || amount > budget.perOrder || amount > budget.today || amount > budget.total) continue;
      const proven = soldOf(l) > 0;
      if (!proven && seen.canary && addressOf(auditorUrl) && !closed.has(`audit:${l.id}`)) {
        add({
          id: `audit:${l.id}`, kind: "audit", tone: "wait", at: l.id,
          title: bi(`「${nz(l)}」还没人买过，先请平台抽查一次？`, `Nobody has bought from "${ne(l)}" yet — ask the platform to audit it first?`),
          body: bi("它承诺了抽查题库。平台会像普通买家一样下一单考题：答对就算它一笔成交，答错保证金当场罚没并触发支付宝原路退款。不花你的钱。", "It has a committed canary set. The platform orders one probe like any buyer: a right answer counts as a sale, a wrong one slashes the guarantee deposit on the spot and triggers an Alipay refund. It costs you nothing."),
          evidence: [[bi("价格", "Price"), money(l.price)], [bi("保证金", "Deposit"), money(l.stake)], [bi("成交", "Sales"), "0"]],
          action: { type: "audit", listingId: l.id },
          cta: bi("请平台抽查", "Ask for an audit"),
        });
        continue;
      }
      add({
        id: `try:${l.id}`, kind: "try", tone: proven ? "ok" : "wait", at: l.id,
        title: proven
          ? bi(`「${nz(l)}」口碑不错，花 ${fmt(amount)} 试一次？`, `"${ne(l)}" has a clean record — try it once for ${fmt(amount)}?`)
          : bi(`「${nz(l)}」是新店，花 ${fmt(amount)} 买最小一单试试？`, `"${ne(l)}" is new — try the smallest order for ${fmt(amount)}?`),
        body: proven
          ? bi("回执四项全过我就直接验收。", "If all four receipt checks pass I'll confirm it myself.")
          : bi("新卖家的首单我不自动验收，留在审核期等你看过再确认。", "For a new seller I won't auto-confirm: the order stays in review until you've looked."),
        evidence: [[bi("本单", "This order"), money(amount)], [bi("卖家", "Seller"), repText(l)], [bi("保证金", "Deposit"), money(l.stake)]],
        action: { type: "try", listingId: l.id, units: sample.units },
        cta: bi("去买一次", "Buy once"),
      });
    }
    // R5 · mandate running low or about to expire → owner renews pre-auth budget card
    const mandate = await agent.read("getMandate", [buyerAgentId, account.address]);
    if (!sameAccount(mandate.operator, ZERO_ACCOUNT) && !mandate.revoked) {
      const leftDays = (Number(mandate.validUntil) - secondsNow) / 86400;
      const low = mandate.totalLimit > 0n && budget.total * 5n < mandate.totalLimit;
      if (low || leftDays < 2) {
        add({
          id: `renew:${mandate.validUntil}:${mandate.totalLimit}`, kind: "renew", tone: "wait",
          title: low ? bi("预授权额度快用完了，要充值续额吗？", "The pre-auth budget card is almost used up — top it up?") : bi("预授权额度卡快到期了，要续期吗？", "The pre-auth mandate is about to expire — renew it?"),
          body: bi("续期需要主人确认支付宝预授权：总额翻倍、有效期再延 7 天，其它上限不变。", "Renewing needs your Alipay pre-auth confirmation as the owner: double the total and extend by 7 days, other limits unchanged."),
          evidence: [[bi("剩余", "Left"), `${fmtCny(budget.total)} / ${fmtCny(mandate.totalLimit)}`], [bi("剩余天数", "Days left"), leftDays.toFixed(1)]],
          action: { type: "renew-mandate", client: true, settleAsset: mandate.settleAsset || CNY_ASSET, totalLimit: String(mandate.totalLimit * 2n), perOrderLimit: String(mandate.perOrderLimit), dailyLimit: String(mandate.dailyLimit), allowedAssetTypes: Number(mandate.allowedAssetTypes), extendDays: 7 },
          cta: bi("确认续额", "Confirm renewal"),
        });
      }
    }
    // R6 · refunds / compensation sitting in escrow → claim back
    const pending = await agent.read("pendingWithdrawal", [account.address, CNY_ASSET]);
    if (pending > 0n) {
      add({
        id: `withdraw:${pending}`, kind: "withdraw", tone: "ok",
        title: bi(`担保金库里有 ${fmtCny(pending)} 退款/赔付可以领回`, `${fmtCny(pending)} in refunds/payouts is waiting in escrow`),
        body: bi("这是担保退款、按量未用完部分或违约赔付，领回至你的预授权账户。", "Refunds, unused metered units or slashing compensation — claim it back to your balance."),
        evidence: [[bi("可领", "Claimable"), money(pending)]],
        action: { type: "withdraw", asset: CNY_ASSET },
        cta: bi("领回来", "Claim"),
      });
    }

    for (const [id, s] of suggestions) if (s.status === "open" && !want.has(id)) suggestions.delete(id);
    let fresh_ = 0;
    for (const [id, s] of want) if (!suggestions.has(id)) { suggestions.set(id, { ...s, status: "open", createdAt: now() }); fresh_ += 1; }
    persist();
    return fresh_;
  }

  /** One step of Dotti's day. Reads and free quotes only — never spends. */
  async function tick() {
    if (busy) return activity;
    busy = true;
    try {
      const items = await liveCatalog();
      ticks += 1;
      const unseen = items.filter(l => !discovered.has(l.id));
      const open = [...suggestions.values()].filter(s => s.status === "open").length;
      const goHome = ticks % 3 === 0 || (unseen.length === 0 && ticks % 2 === 0);
      if (goHome) {
        setActivity("thinking", "home", bi("回家整理今天看到的", "Back home, sorting out what I saw"));
        const added = await evaluate(items);
        if (added) note("idea", `想到 ${added} 条建议，等你拍板`, `I have ${added} new ${added === 1 ? "suggestion" : "suggestions"} for you`);
        else if (open === 0) setActivity("resting", "home", bi("没什么新鲜事，歇一会儿", "Nothing new — taking a break"));
      } else {
        const target = unseen[0] ?? items.slice().sort((a, b) => (discovered.get(a.id)?.at ?? 0) - (discovered.get(b.id)?.at ?? 0))[0];
        if (target) await visit(target);
      }
    } catch (error) {
      setActivity("resting", "home", bi(`出了点状况：${error.message}`, `Something went wrong: ${error.message}`));
    } finally {
      busy = false;
    }
    return activity;
  }

  async function accept(id, body = {}) {
    const s = suggestions.get(id);
    if (!s || s.status !== "open") return { ok: false, error: bi("这条建议已经处理过或不再成立", "This suggestion was already handled or no longer applies") };
    s.status = "running";
    busy = true;
    const a = s.action;
    try {
      const items = await liveCatalog();
      const l = a.listingId ? items.find(x => x.id === a.listingId) : null;
      let result;
      if (a.type === "confirm") {
        setActivity("working", "home", bi("去支付宝担保平台确认结算", "Confirming escrow settlement"));
        let done = 0;
        for (const orderId of a.orderIds) { try { await agent.write("confirmDelivery", [BigInt(orderId)]); done += 1; } catch { /* already settled */ } }
        result = bi(`确认了 ${done} 单，已结算`, `Confirmed and settled ${done} ${done === 1 ? "order" : "orders"}`);
      } else if (a.type === "challenge") {
        setActivity("working", a.listingId, bi("发起挑战", "Filing a challenge"));
        await agent.write("challenge", [BigInt(a.orderId), sha256Hex(`owner-approved-challenge:${a.orderId}`)]);
        result = bi(`订单 #${a.orderId} 已挑战，等平台裁决`, `Order #${a.orderId} challenged — waiting for the platform's ruling`);
      } else if (a.type === "try") {
        if (!l) throw new Error("listing gone");
        setActivity("working", l.id, bi(`去「${nz(l)}」买一次`, `Buying once at "${ne(l)}"`));
        const sample = SAMPLE[l.provider];
        const payWith = agent.payingWallet(l);
        const out = await payAndInvoke({ gatewayUrl, listingId: l.id, buyerAgentId, input: sample.input, units: a.units, nonce: `try-${now()}`, wallet: payWith });
        ordered.add(l.id);
        if (out.failed) result = bi(`订单 #${out.orderId}：卖家没接住，钱已退回`, `Order #${out.orderId}: the seller failed, money refunded`);
        else if (!out.verified) {
          await agent.write("challenge", [out.orderId, sha256Hex(`receipt-mismatch:${out.orderId}`)]);
          result = bi(`订单 #${out.orderId}：回执对不上，我已发起挑战`, `Order #${out.orderId}: the receipt didn't check out, I challenged it`);
        } else if (Number(l.reputation?.totalSold ?? 0) > 0) {
          await agent.write("confirmDelivery", [out.orderId]);
          result = bi(`订单 #${out.orderId}：回执四项全过，已验收结算`, `Order #${out.orderId}: all four receipt checks passed, confirmed and settled`);
        } else {
          result = bi(`订单 #${out.orderId}：已交付、回执四项全过，留给你验收`, `Order #${out.orderId}: delivered, all four receipt checks passed — left for you to review`);
        }
        result.orderId = String(out.orderId);
      } else if (a.type === "audit") {
        if (!l) throw new Error("listing gone");
        setActivity("working", l.id, bi(`陪平台抽查「${nz(l)}」`, `Watching the platform audit "${ne(l)}"`));
        if (!addressOf(auditorUrl)) throw new Error("no platform auditor is running here");
        const r = await (await fetch(`${addressOf(auditorUrl)}/audit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ listingId: l.id }) })).json();
        const st = r.audit?.status;
        result = st === "slashed" ? bi(`抽查不符：「${nz(l)}」答错考题，保证金被罚没，我把它拉黑了`, `Audit failed: "${ne(l)}" answered a probe wrong and was slashed — I've blacklisted it`)
          : st === "passed" ? bi(`抽查通过：「${nz(l)}」答对了，算它一笔成交`, `Audit passed: "${ne(l)}" answered correctly and earned its first sale`)
          : bi(`这次没抽成：${r.error?.zh ?? st ?? "未知原因"}`, `The audit didn't run: ${r.error?.en ?? st ?? "unknown"}`);
        if (r.audit?.orderId) result.orderId = String(r.audit.orderId);
      } else if (a.type === "withdraw") {
        setActivity("working", "plaza", bi("去担保金库领回退款", "Claiming money from the escrow vault"));
        await agent.write("withdraw", [a.asset || CNY_ASSET]);
        result = bi("已领回至账户余额", "Claimed back to account balance");
      } else if (a.type === "renew-mandate") {
        if (!body.done) throw new Error("the owner must confirm this one");
        result = bi("主人已确认预授权续期", "The owner confirmed the pre-auth renewal");
      } else throw new Error(`unknown action ${a.type}`);

      s.status = "done"; s.result = result; s.doneAt = now();
      closed.add(id); stats.accepted += 1;
      note("done", result.zh, result.en, { listingId: a.listingId, orderId: result.orderId });
      setActivity("resting", "home", bi("办完了，回家", "Done — heading home"));
      busy = false;
      await evaluate().catch(() => {});
      return { ok: true, result };
    } catch (error) {
      s.status = "open";
      persist();
      setActivity("resting", "home", bi("没办成，回家", "That didn't work — heading home"));
      const msg = String(error?.message ?? error);
      const balMatch = msg.match(/Insufficient(?: RMB)? balance: have ([^,]+), need (.+)/i);
      if (balMatch) {
        return {
          ok: false,
          error: bi(
            `没办成：Agent 额度卡可用备付金不足（当前 ${balMatch[1].trim()}，本单需 ${balMatch[2].trim()}），请先为预授权额度卡充值。`,
            `Failed: Agent pre-auth card balance is too low (have ${balMatch[1].trim()}, need ${balMatch[2].trim()}). Top up the pre-auth card first.`,
          ),
        };
      }
      return { ok: false, error: bi(`没办成：${msg}`, `Failed: ${msg}`) };
    } finally {
      busy = false;
    }
  }

  function dismiss(id) {
    const s = suggestions.get(id);
    if (!s || s.status !== "open") return { ok: false };
    s.status = "dismissed"; closed.add(id); stats.dismissed += 1;
    note("dismiss", `你没采纳：${s.title.zh}`, `You passed on: ${s.title.en}`);
    return { ok: true };
  }

  function snapshot() {
    const list = [...suggestions.values()].sort((a, b) => b.createdAt - a.createdAt);
    return {
      name, buyerAgentId: String(buyerAgentId), wallet: account.address,
      activity, busy, stats,
      discovered: Object.fromEntries([...discovered].map(([k, v]) => [k, { ...v, price: String(v.price), stake: String(v.stake) }])),
      suggestions: list.filter(s => s.status === "open" || s.status === "running"),
      history: list.filter(s => s.status === "done" || s.status === "dismissed").slice(0, 20),
      diary: diary.slice(-40).reverse(),
    };
  }

  return { tick, evaluate, accept, dismiss, snapshot, discovered, ordered, act: setActivity, activity: () => activity, note, isBusy: () => busy, setBusy: v => { busy = v; } };
}
