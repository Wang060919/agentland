// Serialized atomic JSON ledger store for Alipay trades, order bindings, refunds,
// platform credit sub-ledger, and an append-only SHA-256 hash chain over transitions.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { formatCny, formatYuan } from "./money.mjs";

const LEDGER_SCHEMA = "agentland-alipay-ledger/v1";
const GENESIS_HASH = `0x${"0".repeat(64)}`;

function canonicalValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value;
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = canonicalValue(value[key]);
    }
    return out;
  }
  return String(value);
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

export function sha256Hex(input) {
  return `0x${createHash("sha256").update(input, "utf8").digest("hex")}`;
}

export function computeEntryHash({ seq, at, type, ref, payload, prevHash }) {
  return sha256Hex(canonicalJson({ seq, at, type, ref, payload, prevHash }));
}

function emptyState() {
  return {
    schema: LEDGER_SCHEMA,
    trades: {},
    orders: {},
    refunds: {},
    credits: {},
    oauthStates: {},
    payouts: {},
    sellerBalances: {},
    budgetCredits: {},
    pendingSettlements: {},
    ledger: [],
  };
}

/**
 * Create a serialized, atomic, hash-chained Alipay payment ledger store.
 * Single-process writer model: mutations are serialized via an in-process async lock (`withLock`)
 * and persisted with write-temp + renameSync. If the state file is modified externally between locks,
 * `syncIfModifiedExternally` reloads the latest snapshot before mutating/writing.
 * @param {object} [opts]
 * @param {string|null} [opts.stateFile]  JSON path for persistence; null = in-memory only
 * @param {() => number} [opts.now]
 */
export function createAlipayStore({ stateFile = null, now = Date.now } = {}) {
  let state = loadInitialState(stateFile);
  let lastKnownMtimeNs = getFileMtimeNs(stateFile);
  let queue = Promise.resolve();
  let tmpSeq = 0;

  function getFileMtimeNs(file) {
    if (!file || !existsSync(file)) return null;
    try {
      return statSync(file, { bigint: true }).mtimeNs;
    } catch {
      return null;
    }
  }

  function loadInitialState(file) {
    if (!file || !existsSync(file)) return emptyState();
    try {
      const raw = readFileSync(file, "utf8");
      if (!raw.trim()) return emptyState();
      const parsed = JSON.parse(raw);
      if (parsed?.schema === LEDGER_SCHEMA) {
        return {
          schema: LEDGER_SCHEMA,
          trades: parsed.trades && typeof parsed.trades === "object" ? parsed.trades : {},
          orders: parsed.orders && typeof parsed.orders === "object" ? parsed.orders : {},
          refunds: parsed.refunds && typeof parsed.refunds === "object" ? parsed.refunds : {},
          credits: parsed.credits && typeof parsed.credits === "object" ? parsed.credits : {},
          oauthStates: parsed.oauthStates && typeof parsed.oauthStates === "object" ? parsed.oauthStates : {},
          payouts: parsed.payouts && typeof parsed.payouts === "object" ? parsed.payouts : {},
          sellerBalances: parsed.sellerBalances && typeof parsed.sellerBalances === "object" ? parsed.sellerBalances : {},
          budgetCredits: parsed.budgetCredits && typeof parsed.budgetCredits === "object" ? parsed.budgetCredits : {},
          pendingSettlements: parsed.pendingSettlements && typeof parsed.pendingSettlements === "object" ? parsed.pendingSettlements : {},
          ledger: Array.isArray(parsed.ledger) ? parsed.ledger : [],
        };
      }
    } catch {
      // Ignore corrupt/empty recovery file only if unreadable? Wait: fail closed if corrupt non-empty JSON!
      throw new Error(`支付宝账本文件损坏，无法加载 / Corrupted Alipay ledger file: ${file}`);
    }
    return emptyState();
  }

  function syncIfModifiedExternally() {
    if (!stateFile) return;
    const currentMtimeNs = getFileMtimeNs(stateFile);
    if (currentMtimeNs !== null && currentMtimeNs !== lastKnownMtimeNs) {
      state = loadInitialState(stateFile);
      lastKnownMtimeNs = currentMtimeNs;
    }
  }

  function persistSync() {
    if (!stateFile) return;
    mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.${++tmpSeq}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, stateFile);
    lastKnownMtimeNs = getFileMtimeNs(stateFile);
  }

  function withLock(fn) {
    const run = () => {
      syncIfModifiedExternally();
      return fn();
    };
    const next = queue.then(run, run);
    queue = next.catch(() => {});
    return next;
  }

  function computeRefundedFen(orderId, outTradeNo = null) {
    const order = orderId !== null && orderId !== undefined ? (state.orders[String(orderId)] ?? null) : null;
    const tradeKey = outTradeNo ? String(outTradeNo) : order?.outTradeNo ?? null;
    const trade = tradeKey ? (state.trades[tradeKey] ?? null) : null;
    const orderRefundSum = Array.isArray(order?.refunds)
      ? order.refunds.reduce((sum, key) => {
          const r = state.refunds[key];
          return r && r.ok ? sum + Number(r.refundFen ?? 0) : sum;
        }, 0)
      : 0;
    return Math.max(
      Number(order?.refundedFen ?? 0),
      Number(trade?.refundedFen ?? 0),
      orderRefundSum,
    );
  }

  function tradeWithSettlement(trade) {
    const order = trade.orderId ? state.orders[trade.orderId] : null;
    if (!order || order.settledAt == null) return clone(trade);
    return clone({ ...trade, settlement: { finalized: Boolean(order.finalized && order.settleStatus !== "SETTLE_PENDING") } });
  }

  function appendLedger(type, ref, payload) {
    const seq = state.ledger.length;
    const prevHash = seq === 0 ? GENESIS_HASH : state.ledger[seq - 1].hash;
    const at = Number(now());
    const normalizedPayload = canonicalValue(payload);
    const hash = computeEntryHash({ seq, at, type, ref: String(ref), payload: normalizedPayload, prevHash });
    const entry = { seq, at, type, ref: String(ref), payload: normalizedPayload, prevHash, hash };
    state.ledger.push(entry);
    return entry;
  }

  function clone(v) {
    return v === undefined ? undefined : structuredClone(v);
  }

  return {
    get stateFile() {
      return stateFile;
    },

    getTrade(outTradeNo) {
      syncIfModifiedExternally();
      const t = state.trades[String(outTradeNo)];
      return t ? tradeWithSettlement(t) : null;
    },

    findTradeByPrePayId(prePayId) {
      if (!prePayId) return null;
      syncIfModifiedExternally();
      const target = String(prePayId);
      for (const trade of Object.values(state.trades)) {
        if (trade.prePayId && String(trade.prePayId) === target) {
          return clone(trade);
        }
      }
      return null;
    },

    findTradeByTradeNo(tradeNo) {
      if (!tradeNo) return null;
      syncIfModifiedExternally();
      const target = String(tradeNo);
      for (const trade of Object.values(state.trades)) {
        if (trade.tradeNo && String(trade.tradeNo) === target) {
          return clone(trade);
        }
      }
      return null;
    },

    findPendingQuote({ listingId, buyerAgentId, buyerAddress = null, operator = null, units, requestHash, amountFen, mode = null }) {
      if (!requestHash) return null;
      syncIfModifiedExternally();
      const currentMs = Number(now());
      for (const trade of Object.values(state.trades)) {
        const payBeforeMs = trade.payBefore ? Date.parse(trade.payBefore) : NaN;
        const notExpired = !trade.payBefore || (Number.isFinite(payBeforeMs) && payBeforeMs > currentMs);
        if (
          trade.status === "PENDING" &&
          trade.kind === "order" &&
          (!mode || trade.mode === mode) &&
          notExpired &&
          trade.meta?.requestHash === requestHash &&
          String(trade.meta?.listingId ?? "") === String(listingId ?? "") &&
          String(trade.meta?.buyerAgentId ?? "") === String(buyerAgentId ?? "") &&
          (trade.meta?.operator ?? null) === operator &&
          (trade.meta?.buyerAddress ?? null) === buyerAddress &&
          Number(trade.meta?.units ?? 1) === Number(units ?? 1) &&
          Number(trade.amountFen) === Number(amountFen)
        ) {
          return clone(trade);
        }
      }
      return null;
    },

    createTrade(record) {
      return withLock(() => {
        const key = String(record.outTradeNo);
        if (state.trades[key]) {
          return { created: false, trade: clone(state.trades[key]) };
        }
        const ts = Number(now());
        const trade = {
          outTradeNo: key,
          tradeNo: record.tradeNo ?? null,
          mode: record.mode,
          channel: record.channel ?? "auto",
          kind: record.kind ?? "order",
          status: record.status ?? "PENDING",
          fulfillStatus: record.fulfillStatus ?? "UNFULFILLED",
          amountFen: Number(record.amountFen),
          amountYuan: formatYuan(record.amountFen),
          displayAmount: formatCny(record.amountFen),
          paidFen: Number(record.paidFen ?? 0),
          refundedFen: Number(record.refundedFen ?? 0),
          subject: record.subject ?? "AgentLand",
          meta: canonicalValue(record.meta ?? {}),
          orderId: record.orderId ? String(record.orderId) : null,
          resourceId: record.resourceId ?? null,
          payBefore: record.payBefore ?? null,
          paymentNeeded: record.paymentNeeded ? canonicalValue(record.paymentNeeded) : null,
          cachedDelivery: record.cachedDelivery !== undefined ? canonicalValue(record.cachedDelivery) : null,
          confirmedAt: record.confirmedAt ?? null,
          ...(record.prePayId && { prePayId: record.prePayId }),
          ...(record.amtPaymentLink && { amtPaymentLink: record.amtPaymentLink }),
          ...(record.qrCode && { qrCode: record.qrCode }),
          ...(record.checkoutUrl && { checkoutUrl: record.checkoutUrl }),
          buyerId: record.buyerId ?? null,
          createdAt: ts,
          paidAt: record.paidAt ?? null,
          updatedAt: ts,
        };
        state.trades[key] = trade;
        appendLedger("TRADE_CREATED", key, {
          mode: trade.mode,
          channel: trade.channel,
          kind: trade.kind,
          amountFen: trade.amountFen,
          status: trade.status,
          listingId: trade.meta?.listingId ?? null,
          requestHash: trade.meta?.requestHash ?? null,
          ...(trade.resourceId && { resourceId: trade.resourceId }),
        });
        persistSync();
        return { created: true, trade: clone(trade) };
      });
    },

    prepareFulfillment(outTradeNo, { tradeNo = null, cachedDelivery = undefined } = {}) {
      return withLock(() => {
        const key = String(outTradeNo ?? "").trim();
        const trade = state.trades[key];
        if (!trade) return { ok: false, error: "trade_not_found" };
        if (trade.status === "CLOSED" || trade.status === "REFUNDED") {
          return { ok: false, error: "trade_not_fillable", status: trade.status, trade: clone(trade) };
        }
        const prevFulfillStatus = trade.fulfillStatus || "UNFULFILLED";
        if (prevFulfillStatus === "FULFILLED") {
          return {
            ok: true,
            state: "FULFILLED",
            fulfillStatus: "FULFILLED",
            alreadyFulfilled: true,
            trade: clone(trade),
            cachedDelivery: clone(trade.cachedDelivery ?? null),
          };
        }
        const ts = Number(now());
        let dirty = false;
        if (tradeNo && !trade.tradeNo) {
          trade.tradeNo = tradeNo;
          dirty = true;
        }
        if (cachedDelivery !== undefined) {
          trade.cachedDelivery = canonicalValue(cachedDelivery);
          dirty = true;
        }
        if (prevFulfillStatus !== "PENDING_CONFIRM") {
          trade.fulfillStatus = "PENDING_CONFIRM";
          trade.updatedAt = ts;
          appendLedger("FULFILLMENT_PENDING", key, {
            tradeNo: trade.tradeNo ?? null,
            resourceId: trade.resourceId ?? null,
          });
          dirty = true;
        } else if (dirty) {
          trade.updatedAt = ts;
        }
        if (dirty) persistSync();
        return {
          ok: true,
          state: prevFulfillStatus,
          fulfillStatus: trade.fulfillStatus,
          alreadyFulfilled: false,
          trade: clone(trade),
          cachedDelivery: clone(trade.cachedDelivery ?? null),
        };
      });
    },

    markFulfilled(outTradeNo, { tradeNo = null, cachedDelivery = undefined } = {}) {
      return withLock(() => {
        const key = String(outTradeNo ?? "").trim();
        const trade = state.trades[key];
        if (!trade) return { ok: false, error: "trade_not_found" };
        if (trade.fulfillStatus === "FULFILLED") {
          return {
            ok: true,
            idempotent: true,
            trade: clone(trade),
            cachedDelivery: clone(trade.cachedDelivery ?? null),
          };
        }
        const ts = Number(now());
        trade.fulfillStatus = "FULFILLED";
        if (tradeNo && !trade.tradeNo) trade.tradeNo = tradeNo;
        if (cachedDelivery !== undefined) trade.cachedDelivery = canonicalValue(cachedDelivery);
        trade.confirmedAt = ts;
        trade.updatedAt = ts;
        appendLedger("FULFILLMENT_CONFIRMED", key, {
          tradeNo: trade.tradeNo ?? null,
          resourceId: trade.resourceId ?? null,
          confirmedAt: ts,
        });
        persistSync();
        return {
          ok: true,
          idempotent: false,
          trade: clone(trade),
          cachedDelivery: clone(trade.cachedDelivery ?? null),
        };
      });
    },

    markPaid(outTradeNo, { tradeNo = null, paidFen = null, buyerId = null, channel = null, paymentProofDigest = null } = {}) {
      return withLock(() => {
        const key = String(outTradeNo);
        const trade = state.trades[key];
        if (!trade) return null;
        if (tradeNo) {
          const targetTradeNo = String(tradeNo);
          const conflict = Object.values(state.trades).find(
            other => other && other.outTradeNo !== key && other.tradeNo && String(other.tradeNo) === targetTradeNo,
          );
          if (conflict) {
            return { conflict: true, error: "trade_no_reused", existingOutTradeNo: conflict.outTradeNo, trade: clone(trade) };
          }
        }
        if (trade.status === "PAID" || trade.status === "REFUNDED") {
          // Idempotent: if already paid/refunded, update missing metadata only if absent, never re-emit transition.
          let dirty = false;
          if (!trade.tradeNo && tradeNo) { trade.tradeNo = tradeNo; dirty = true; }
          if (!trade.buyerId && buyerId) { trade.buyerId = buyerId; dirty = true; }
          if (!trade.paymentProofDigest && paymentProofDigest) { trade.paymentProofDigest = paymentProofDigest; dirty = true; }
          if (dirty) {
            trade.updatedAt = Number(now());
            persistSync();
          }
          return { idempotent: true, trade: clone(trade) };
        }
        if (trade.status === "CLOSED") {
          return { closed: true, idempotent: true, trade: clone(trade) };
        }
        const ts = Number(now());
        trade.status = "PAID";
        if (tradeNo) trade.tradeNo = tradeNo;
        trade.paidFen = paidFen !== null && paidFen !== undefined ? Number(paidFen) : trade.amountFen;
        if (buyerId) trade.buyerId = buyerId;
        if (paymentProofDigest) trade.paymentProofDigest = paymentProofDigest;
        if (channel && trade.channel === "auto") trade.channel = channel;
        trade.paidAt = ts;
        trade.updatedAt = ts;
        if (trade.orderId && state.orders[trade.orderId]) {
          state.orders[trade.orderId].tradeNo = trade.tradeNo;
        }
        appendLedger("TRADE_PAID", key, {
          tradeNo: trade.tradeNo,
          paidFen: trade.paidFen,
          buyerId: trade.buyerId,
          kind: trade.kind,
        });
        persistSync();
        return { idempotent: false, trade: clone(trade) };
      });
    },

    markClosed(outTradeNo) {
      return withLock(() => {
        const key = String(outTradeNo);
        const trade = state.trades[key];
        if (!trade) return null;
        if (trade.status !== "PENDING") return { idempotent: true, trade: clone(trade) };
        trade.status = "CLOSED";
        trade.updatedAt = Number(now());
        appendLedger("TRADE_CLOSED", key, { status: "CLOSED" });
        persistSync();
        return { idempotent: false, trade: clone(trade) };
      });
    },

    bindOrder(outTradeNo, orderId, extra = {}) {
      return withLock(() => {
        const tradeKey = String(outTradeNo ?? "").trim();
        const orderKey = String(orderId ?? "").trim();
        if (!tradeKey || !orderKey) {
          throw new Error("bindOrder 需要有效的 outTradeNo 和 orderId / bindOrder requires outTradeNo and orderId");
        }
        const existingOrder = state.orders[orderKey];
        if (existingOrder && existingOrder.outTradeNo !== tradeKey) {
          throw new Error(`订单 ${orderKey} 已绑定交易 ${existingOrder.outTradeNo}，不能改绑 ${tradeKey} / Order ${orderKey} is already bound to ${existingOrder.outTradeNo}`);
        }
        let trade = state.trades[tradeKey];
        if (trade && !trade.orderId) {
          if (trade.refundPending) return { error: "refund_pending", refundPending: clone(trade.refundPending) };
          if (trade.status === "REFUNDED" || Number(trade.refundedFen ?? 0) > 0) return { error: "order_refunded" };
        }
        const ts = Number(now());
        if (!trade) {
          const amountFen = Number(extra.amountFen ?? extra.paidFen ?? 0);
          const paidFen = Number(extra.paidFen ?? (extra.tradeNo ? amountFen : 0));
          const initialStatus = extra.status ?? (paidFen > 0 || extra.tradeNo ? "PAID" : "PENDING");
          trade = {
            outTradeNo: tradeKey,
            tradeNo: extra.tradeNo ?? null,
            mode: extra.mode ?? "mock",
            channel: extra.channel ?? "auto",
            kind: extra.kind ?? "order",
            status: initialStatus,
            fulfillStatus: extra.fulfillStatus ?? "UNFULFILLED",
            amountFen,
            amountYuan: formatYuan(amountFen),
            displayAmount: formatCny(amountFen),
            paidFen,
            refundedFen: 0,
            subject: extra.subject ?? `AgentLand #${orderKey}`,
            meta: canonicalValue({ ...(extra.listingId && { listingId: extra.listingId }), ...(extra.buyerAgentId && { buyerAgentId: extra.buyerAgentId }), ...(extra.requestHash && { requestHash: extra.requestHash }), ...(extra.units && { units: extra.units }) }),
            orderId: orderKey,
            resourceId: extra.resourceId ?? null,
            payBefore: extra.payBefore ?? null,
            paymentNeeded: null,
            cachedDelivery: null,
            confirmedAt: null,
            buyerId: extra.buyerId ?? null,
            createdAt: ts,
            paidAt: initialStatus === "PAID" ? ts : null,
            updatedAt: ts,
          };
          state.trades[tradeKey] = trade;
          appendLedger("TRADE_CREATED", tradeKey, {
            mode: trade.mode,
            channel: trade.channel,
            kind: trade.kind,
            amountFen: trade.amountFen,
            status: trade.status,
            imported: true,
          });
        } else {
          if (trade.orderId && trade.orderId !== orderKey) {
            throw new Error(`交易 ${tradeKey} 已绑定订单 ${trade.orderId} / Trade ${tradeKey} is already bound to order ${trade.orderId}`);
          }
          trade.orderId = orderKey;
          trade.updatedAt = ts;
        }
        if (existingOrder) {
          existingOrder.extra = { ...existingOrder.extra, ...canonicalValue(extra) };
          if (!existingOrder.tradeNo && trade.tradeNo) existingOrder.tradeNo = trade.tradeNo;
          persistSync();
          return clone(existingOrder);
        }
        const orderRecord = {
          orderId: orderKey,
          outTradeNo: tradeKey,
          tradeNo: trade.tradeNo ?? extra.tradeNo ?? null,
          amountFen: extra.amountFen !== undefined ? Number(extra.amountFen) : trade.amountFen,
          listingId: extra.listingId ?? trade.meta?.listingId ?? null,
          buyerAgentId: extra.buyerAgentId !== undefined ? String(extra.buyerAgentId) : (trade.meta?.buyerAgentId ? String(trade.meta.buyerAgentId) : null),
          requestHash: extra.requestHash ?? trade.meta?.requestHash ?? null,
          units: extra.units !== undefined ? Number(extra.units) : (trade.meta?.units ?? 1),
          extra: canonicalValue(extra),
          chargedFen: null,
          unusedFen: null,
          split: null,
          settledAt: null,
          refundedFen: 0,
          refunds: [],
          boundAt: ts,
        };
        state.orders[orderKey] = orderRecord;
        appendLedger("ORDER_BOUND", orderKey, {
          outTradeNo: tradeKey,
          tradeNo: orderRecord.tradeNo,
          amountFen: orderRecord.amountFen,
          listingId: orderRecord.listingId,
        });
        persistSync();
        return clone(orderRecord);
      });
    },

    getRefundedFen(orderId, outTradeNo = null) {
      syncIfModifiedExternally();
      return computeRefundedFen(orderId, outTradeNo);
    },

    getOrderPayment(orderId) {
      syncIfModifiedExternally();
      const order = state.orders[String(orderId)];
      if (!order) return null;
      const trade = state.trades[order.outTradeNo] ?? null;
      const refunds = (order.refunds || []).map(k => state.refunds[k]).filter(Boolean).map(clone);
      const creditAccount = trade?.buyerId || order.extra?.buyerId || order.buyerAgentId || order.orderId;
      const creditBalanceFen = Number(state.credits[String(creditAccount)] ?? 0);
      const fallbackCredit = refunds.some(r => r.fallbackCredit === true);
      const amountFen = Number(order.amountFen ?? trade?.amountFen ?? 0);
      const paidFen = Number(trade?.paidFen ?? 0);
      const refundedFen = computeRefundedFen(order.orderId, order.outTradeNo);
      const refundableFen = Math.max(0, paidFen - refundedFen);
      return {
        orderId: order.orderId,
        outTradeNo: order.outTradeNo,
        tradeNo: trade?.tradeNo ?? order.tradeNo ?? null,
        status: trade?.status ?? "UNKNOWN",
        fulfillStatus: trade?.fulfillStatus ?? "UNFULFILLED",
        resourceId: trade?.resourceId ?? null,
        payBefore: trade?.payBefore ?? null,
        confirmedAt: trade?.confirmedAt ?? null,
        mode: trade?.mode ?? null,
        channel: trade?.channel ?? null,
        listingId: order.listingId ?? trade?.meta?.listingId ?? null,
        buyerAgentId: order.buyerAgentId ?? trade?.meta?.buyerAgentId ?? null,
        requestHash: order.requestHash ?? trade?.meta?.requestHash ?? null,
        units: order.units ?? trade?.meta?.units ?? null,
        amountFen,
        amountYuan: formatYuan(amountFen),
        displayAmount: formatCny(amountFen),
        paidFen,
        refundedFen,
        refundableFen,
        chargedFen: order.chargedFen,
        unusedFen: order.unusedFen,
        split: clone(order.split),
        ...(order.soloSeller !== undefined && { soloSeller: Boolean(order.soloSeller) }),
        ...(order.settlementModel && { settlementModel: order.settlementModel }),
        settleStatus: order.settleStatus ?? null,
        finalized: Boolean(order.finalized),
        sellerCredited: Boolean(order.sellerCredited),
        refunds,
        fallbackCredit,
        creditAccount: String(creditAccount),
        creditBalanceFen,
        meta: clone(trade?.meta ?? {}),
        extra: clone(order.extra ?? {}),
        boundAt: order.boundAt,
        settledAt: order.settledAt,
      };
    },

    recordSettlement(orderId, { units, unitsUsed, amountFen, chargedFen, unusedFen, split, settlementModel = "platform_escrow_ledger", settleStatus = "LEDGER", sellerAddress = null, soloSeller = false, finalize = true }) {
      return withLock(() => {
        const orderKey = String(orderId);
        let order = state.orders[orderKey];
        const ts = Number(now());
        if (!order) {
          order = {
            orderId: orderKey,
            outTradeNo: `DIRECT_${orderKey}`,
            tradeNo: null,
            amountFen: Number(amountFen),
            listingId: null,
            buyerAgentId: null,
            requestHash: null,
            units: Number(units),
            extra: {},
            chargedFen: null,
            unusedFen: null,
            split: null,
            settlementModel: null,
            settleStatus: null,
            finalized: false,
            sellerCredited: false,
            settledAt: null,
            refundedFen: 0,
            refunds: [],
            boundAt: ts,
          };
          state.orders[orderKey] = order;
        }
        if (
          order.settledAt !== null &&
          order.chargedFen === chargedFen &&
          order.unusedFen === unusedFen &&
          order.settleStatus !== "SETTLE_PENDING" &&
          (!finalize || order.finalized === true)
        ) {
          return { idempotent: true, order: clone(order) };
        }
        order.units = Number(units);
        order.unitsUsed = Number(unitsUsed);
        order.amountFen = Number(amountFen);
        order.chargedFen = Number(chargedFen);
        order.unusedFen = Number(unusedFen);
        order.split = canonicalValue(split);
        order.settlementModel = settlementModel;
        order.settleStatus = settleStatus;
        order.soloSeller = Boolean(soloSeller);
        if (finalize) order.finalized = true;
        order.settledAt = ts;

        const effectiveSeller = sellerAddress || order.extra?.sellerAddress || null;
        const creditFen = Number(split?.providerFen ?? 0);
        if (
          finalize &&
          settleStatus !== "SETTLE_PENDING" &&
          settlementModel !== "alipay_trade_order_settle" &&
          !order.sellerCredited &&
          effectiveSeller &&
          creditFen > 0
        ) {
          const trade = order.outTradeNo ? (state.trades[order.outTradeNo] ?? null) : null;
          const fulfillmentReady = Boolean(
            trade &&
            trade.fulfillStatus !== "PENDING_CONFIRM" &&
            (trade.channel !== "aipay" || trade.fulfillStatus === "FULFILLED"),
          );
          const unrefundedFen = trade
            ? Math.max(0, Number(trade.paidFen ?? 0) - computeRefundedFen(orderKey, order.outTradeNo))
            : 0;
          if (fulfillmentReady && trade && (trade.status === "PAID" || trade.status === "REFUNDED") && unrefundedFen >= creditFen) {
            const sellerKey = String(effectiveSeller).toLowerCase();
            state.sellerBalances[sellerKey] = Number(state.sellerBalances[sellerKey] ?? 0) + creditFen;
            order.sellerCredited = true;
            appendLedger("SELLER_CREDITED", orderKey, {
              sellerAddress: sellerKey,
              amountFen: creditFen,
              outTradeNo: order.outTradeNo,
            });
          }
        }

        appendLedger("SETTLEMENT_RECORDED", orderKey, {
          units: order.units,
          unitsUsed: order.unitsUsed,
          amountFen: order.amountFen,
          chargedFen: order.chargedFen,
          unusedFen: order.unusedFen,
          split: order.split,
          settlementModel: order.settlementModel,
          settleStatus: order.settleStatus,
          finalized: Boolean(order.finalized),
        });
        persistSync();
        return { idempotent: false, order: clone(order) };
      });
    },

    getRefund(outRequestNo) {
      syncIfModifiedExternally();
      const r = state.refunds[String(outRequestNo)];
      return r ? clone(r) : null;
    },

    markRefundPending(outTradeNo, meta = {}) {
      return withLock(() => {
        const key = String(outTradeNo);
        const trade = state.trades[key];
        if (!trade) return null;
        const updatedAt = Number(now());
        trade.refundPending = { ...canonicalValue(meta), pending: true, updatedAt };
        trade.updatedAt = updatedAt;
        appendLedger("REFUND_PENDING", key, trade.refundPending);
        persistSync();
        return clone(trade.refundPending);
      });
    },

    recordRefund(refundRecord) {
      return withLock(() => {
        const key = String(refundRecord.outRequestNo);
        if (state.refunds[key]) {
          return { idempotent: true, refund: clone(state.refunds[key]) };
        }
        const orderKey = refundRecord.orderId == null ? null : String(refundRecord.orderId);
        const order = orderKey === null ? null : (state.orders[orderKey] ?? null);
        const tradeKey = refundRecord.outTradeNo ? String(refundRecord.outTradeNo) : (order?.outTradeNo ?? null);
        const trade = tradeKey ? (state.trades[tradeKey] ?? null) : null;
        const requestedFen = Number(refundRecord.refundFen ?? 0);
        const alreadyRefunded = computeRefundedFen(orderKey, tradeKey);
        const paidFen = trade ? Number(trade.paidFen ?? 0) : Number(order?.amountFen ?? 0);
        if (refundRecord.ok && requestedFen > 0 && (paidFen <= 0 || alreadyRefunded + requestedFen > paidFen)) {
          return {
            idempotent: false,
            exceeded: true,
            refund: {
              ok: false,
              error: "refund_exceeds_paid",
              outRequestNo: key,
              orderId: orderKey,
              outTradeNo: tradeKey,
              requestedFen,
              alreadyRefundedFen: alreadyRefunded,
              remainingFen: Math.max(0, paidFen - alreadyRefunded),
              paidFen,
            },
          };
        }

        const ts = Number(now());
        const record = {
          ...canonicalValue(refundRecord),
          outRequestNo: key,
          createdAt: ts,
        };
        state.refunds[key] = record;

        if (order) {
          if (!Array.isArray(order.refunds)) order.refunds = [];
          if (!order.refunds.includes(key)) order.refunds.push(key);
          if (record.ok) {
            order.refundedFen = alreadyRefunded + requestedFen;
          }
        }
        if (trade && record.ok) {
          delete trade.refundPending;
          trade.refundedFen = alreadyRefunded + requestedFen;
          if (trade.paidFen > 0 && trade.refundedFen >= trade.paidFen) {
            trade.status = "REFUNDED";
          }
          trade.updatedAt = ts;
        }
        if (record.fallbackCredit && record.creditAccount) {
          const acct = String(record.creditAccount);
          state.credits[acct] = Number(state.credits[acct] ?? 0) + Number(record.refundFen);
          record.creditBalanceFen = state.credits[acct];
        }
        appendLedger(record.fallbackCredit ? "REFUND_FALLBACK_CREDIT" : "REFUND_COMPLETED", key, {
          orderId: record.orderId,
          outTradeNo: record.outTradeNo ?? null,
          refundFen: record.refundFen,
          reason: record.reason,
          fallbackCredit: Boolean(record.fallbackCredit),
          ...(record.creditAccount && { creditAccount: record.creditAccount }),
          ...(record.creditBalanceFen !== undefined && { creditBalanceFen: record.creditBalanceFen }),
        });
        persistSync();
        return { idempotent: false, refund: clone(record) };
      });
    },

    saveOAuthState(stateToken, meta = {}) {
      return withLock(() => {
        const key = String(stateToken);
        state.oauthStates[key] = { createdAt: Number(now()), ...canonicalValue(meta) };
        const keys = Object.keys(state.oauthStates);
        if (keys.length > 200) {
          for (const old of keys.slice(0, keys.length - 200)) delete state.oauthStates[old];
        }
        persistSync();
        return clone(state.oauthStates[key]);
      });
    },

    consumeOAuthState(stateToken, { maxAgeMs = 10 * 60_000 } = {}) {
      return withLock(() => {
        const key = String(stateToken ?? "").trim();
        if (!key) return { ok: false, reason: "unknown_state" };
        const entry = state.oauthStates[key];
        if (!entry) return { ok: false, reason: "unknown_state" };
        delete state.oauthStates[key];
        persistSync();
        const ageMs = Number(now()) - Number(entry.createdAt ?? 0);
        if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > maxAgeMs) {
          return { ok: false, reason: "expired_state" };
        }
        return { ok: true, entry: clone(entry) };
      });
    },

    getPayout(outBizNo) {
      syncIfModifiedExternally();
      const p = state.payouts[String(outBizNo)];
      return p ? clone(p) : null;
    },

    recordPayout(payoutRecord) {
      return withLock(() => {
        const key = String(payoutRecord.outBizNo);
        if (state.payouts[key]) {
          return { idempotent: true, payout: clone(state.payouts[key]) };
        }
        const record = {
          ...canonicalValue(payoutRecord),
          outBizNo: key,
          createdAt: Number(now()),
        };
        state.payouts[key] = record;
        appendLedger(record.ok ? (record.pending ? "PAYOUT_PENDING" : "PAYOUT_COMPLETED") : "PAYOUT_FAILED", key, {
          payeeAccount: record.payeeAccount ?? null,
          amountFen: record.amountFen ?? 0,
          mode: record.mode ?? null,
          ok: Boolean(record.ok),
          ...(record.pending && { pending: true }),
          ...(record.status && { status: record.status }),
          ...(record.orderId && { alipayOrderId: record.orderId }),
        });
        persistSync();
        return { idempotent: false, payout: clone(record) };
      });
    },

    getSellerBalance(sellerAddress) {
      syncIfModifiedExternally();
      return Number(state.sellerBalances[String(sellerAddress ?? "").toLowerCase()] ?? 0);
    },

    reserveSellerBalance(sellerAddress, amountFen) {
      return withLock(() => {
        const key = String(sellerAddress ?? "").toLowerCase();
        const availableFen = Number(state.sellerBalances[key] ?? 0);
        const target = Number(amountFen);
        if (!key || !Number.isInteger(target) || target <= 0 || availableFen < target) {
          return { ok: false, availableFen };
        }
        state.sellerBalances[key] = availableFen - target;
        appendLedger("SELLER_BALANCE_RESERVED", key, { amountFen: target, remainingFen: state.sellerBalances[key] });
        persistSync();
        return { ok: true, remainingFen: state.sellerBalances[key] };
      });
    },

    releaseSellerBalance(sellerAddress, amountFen) {
      return withLock(() => {
        const key = String(sellerAddress ?? "").toLowerCase();
        const target = Number(amountFen);
        if (!key || !Number.isInteger(target) || target <= 0) {
          return { ok: false };
        }
        state.sellerBalances[key] = Number(state.sellerBalances[key] ?? 0) + target;
        appendLedger("SELLER_BALANCE_RELEASED", key, { amountFen: target, balanceFen: state.sellerBalances[key] });
        persistSync();
        return { ok: true, balanceFen: state.sellerBalances[key] };
      });
    },

    getBudgetCredit(outTradeNo) {
      syncIfModifiedExternally();
      const rec = state.budgetCredits[String(outTradeNo)];
      return rec ? clone(rec) : null;
    },

    reserveBudgetCredit(outTradeNo, meta = {}) {
      return withLock(() => {
        const key = String(outTradeNo ?? "").trim();
        if (!key) throw new Error("reserveBudgetCredit requires outTradeNo");
        const existing = state.budgetCredits[key];
        if (existing) {
          return {
            reserved: false,
            status: existing.status ?? "COMPLETED",
            credit: clone(existing),
          };
        }
        const record = {
          outTradeNo: key,
          status: "PENDING",
          ...canonicalValue(meta),
          reservedAt: Number(now()),
        };
        state.budgetCredits[key] = record;
        appendLedger("BUDGET_CREDIT_PENDING", key, record);
        persistSync();
        return { reserved: true, status: "PENDING", credit: clone(record) };
      });
    },

    claimBudgetCredit(outTradeNo, meta = {}) {
      return withLock(() => {
        const key = String(outTradeNo ?? "").trim();
        if (!key) throw new Error("claimBudgetCredit requires outTradeNo");
        const existing = state.budgetCredits[key];
        if (existing && existing.status !== "PENDING") {
          return { idempotent: true, credit: clone(existing) };
        }
        const record = {
          ...(existing || {}),
          outTradeNo: key,
          ...canonicalValue(meta),
          status: "COMPLETED",
          claimedAt: Number(now()),
        };
        state.budgetCredits[key] = record;
        appendLedger("BUDGET_CREDITED", key, record);
        persistSync();
        return { idempotent: false, credit: clone(record) };
      });
    },

    releaseBudgetCredit(outTradeNo) {
      return withLock(() => {
        const key = String(outTradeNo ?? "").trim();
        if (!key) return { released: false, reason: "missing_out_trade_no" };
        const existing = state.budgetCredits[key];
        if (!existing) return { released: false, reason: "not_found" };
        if (existing.status !== "PENDING") {
          return { released: false, status: existing.status ?? "COMPLETED", credit: clone(existing) };
        }
        delete state.budgetCredits[key];
        appendLedger("BUDGET_CREDIT_RELEASED", key, { outTradeNo: key });
        persistSync();
        return { released: true, outTradeNo: key };
      });
    },

    listPendingSettlements() {
      syncIfModifiedExternally();
      return Object.values(state.pendingSettlements || {}).map(clone);
    },

    listFulfilledUnsettledTrades() {
      syncIfModifiedExternally();
      return Object.values(state.trades)
        .filter(trade => trade.fulfillStatus === "FULFILLED" && trade.orderId)
        .map(tradeWithSettlement)
        .filter(trade => !trade.settlement?.finalized);
    },

    savePendingSettlement(orderId, payload = {}) {
      return withLock(() => {
        const key = String(orderId ?? "").trim();
        if (!key) throw new Error("savePendingSettlement requires orderId");
        const existing = state.pendingSettlements[key] ?? null;
        const record = {
          ...(existing || {}),
          ...canonicalValue(payload),
          orderId: key,
          updatedAt: Number(now()),
          createdAt: existing?.createdAt ?? Number(now()),
        };
        state.pendingSettlements[key] = record;
        persistSync();
        return clone(record);
      });
    },

    clearPendingSettlement(orderId) {
      return withLock(() => {
        const key = String(orderId ?? "").trim();
        if (!key || !state.pendingSettlements[key]) return { cleared: false };
        delete state.pendingSettlements[key];
        persistSync();
        return { cleared: true, orderId: key };
      });
    },

    getCreditBalance(accountId) {
      syncIfModifiedExternally();
      return Number(state.credits[String(accountId)] ?? 0);
    },

    getLedger() {
      syncIfModifiedExternally();
      return state.ledger.map(clone);
    },

    verifyChain() {
      syncIfModifiedExternally();
      let expectedPrev = GENESIS_HASH;
      for (let i = 0; i < state.ledger.length; i++) {
        const entry = state.ledger[i];
        if (entry.seq !== i) {
          return { ok: false, brokenAt: i, reason: `序号不连续 / Sequence mismatch at ${i}` };
        }
        if (entry.prevHash !== expectedPrev) {
          return { ok: false, brokenAt: i, reason: `prevHash 断裂 / Broken prevHash at ${i}` };
        }
        const recomputed = computeEntryHash(entry);
        if (recomputed !== entry.hash) {
          return { ok: false, brokenAt: i, reason: `SHA-256 校验失败 / Hash mismatch at ${i}` };
        }
        expectedPrev = entry.hash;
      }
      return {
        ok: true,
        length: state.ledger.length,
        headHash: state.ledger.length ? state.ledger[state.ledger.length - 1].hash : GENESIS_HASH,
      };
    },
  };
}
