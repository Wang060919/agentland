// Model credits. One Claude Agent SDK turn costs the operator real money, so each owner starts with a
// balance and a turn is refused once it is gone. This is not the market: buying a skill, staking a listing
// and settling an order still move settlement balances through the escrow ledger inside the owner mandate.
//
// Buying more credits is not a route here. `grant` is what a payment adds after the money has arrived.
// Nothing a browser can call increases the balance.
//
// Customers are a second, much smaller ledger. A customer is any wallet that signs in and does not own the
// agent, and a wallet costs nothing to make, so a balance per wallet bounds nothing by itself: a script could
// sign in with a new wallet for every message. What bounds the operator's bill is the daily total across ALL
// customers (`customer.daily`). The small balance per wallet only keeps one visitor from using the whole day up.
// A wallet nobody has spent from is not written down, so signing in with a million wallets fills no file.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const OPENING_CREDITS = 100;
/** What a customer may use: turns per wallet, and turns per day for all customers together. 0 turns customers' chat off. */
export const CUSTOMER_CREDITS = { opening: 3, daily: 60 };
const CUSTOMERS_KEPT = 2000;
const SCHEMA = "agentland-credits/v1";
const whole = (n, max = 1_000_000) => Number.isInteger(n) && n >= 0 && n <= max;
const flagOn = v => /^(on|yes|true|1)$/i.test(String(v ?? "").trim().split(/\s/)[0]);

/** AGENT_TEST_OPEN=on: relax model credit caps, customer limits and manual purchase gates for local/test runs. */
export const testOpen = (env = {}) => flagOn(env.AGENT_TEST_OPEN) || flagOn(env.AGENT_UNLIMITED_CREDITS);

/** Settings from .env: AGENT_OPENING_CREDITS (owner opening balance). */
export function openingCredits(env = {}, log = console.warn) {
  const raw = String(env.AGENT_OPENING_CREDITS ?? "").trim().split(/\s/)[0];
  if (!raw) return OPENING_CREDITS;
  const n = Number(raw);
  if (whole(n)) return n;
  log(`[credits] AGENT_OPENING_CREDITS="${raw}" is not a whole number from 0 to 1000000, so ${OPENING_CREDITS} is used`);
  return OPENING_CREDITS;
}

/** Settings from .env: AGENT_CUSTOMER_CREDITS (per wallet), AGENT_CUSTOMER_DAILY (all customers, per day). */
export function customerCredits(env = {}, log = console.warn) {
  const read = (name, fallback) => {
    const raw = String(env[name] ?? "").trim().split(/\s/)[0]; // the .env reader keeps a comment after a value
    if (!raw) return fallback;
    const n = Number(raw);
    if (whole(n)) return n;
    log(`[credits] ${name}="${raw}" is not a whole number from 0 to 1000000, so ${fallback} is used`);
    return fallback;
  };
  return { opening: read("AGENT_CUSTOMER_CREDITS", CUSTOMER_CREDITS.opening), daily: read("AGENT_CUSTOMER_DAILY", CUSTOMER_CREDITS.daily) };
}

export const accountId = id => {
  const raw = String(id ?? "").trim();
  if (/^al_[0-9a-f]{40}$/i.test(raw)) return raw.toLowerCase();
  const m = /^(alipay|user):([A-Za-z0-9][A-Za-z0-9._:@-]{0,127})$/i.exec(raw);
  if (!m || raw.includes("..")) return null;
  return `${m[1].toLowerCase()}:${m[2]}`;
};

const tradeRefOf = ref => {
  const s = String(ref ?? "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/.test(s) ? s : null;
};

/**
 * @param {object} [p]
 * @param {string|null} [p.stateFile]  survives a restart; omitted in tests that do not care
 * @param {number} [p.opening]         what an owner's wallet that has never been seen starts with
 * @param {{ opening: number, daily: number }} [p.customer]  see CUSTOMER_CREDITS
 * @param {() => number} [p.now]
 */
export function createCredits({ stateFile = null, opening = OPENING_CREDITS, customer = CUSTOMER_CREDITS, unlimited = false, now = () => Date.now() } = {}) {
  if (!whole(opening)) throw new Error("opening credits must be a whole number");
  if (!whole(customer?.opening) || !whole(customer?.daily)) throw new Error("customer credits must be whole numbers");
  const accounts = new Map(), customers = new Map(), grantedTrades = new Map();
  /** Customer turns used on one UTC day, all wallets together. */
  let today = { day: "", used: 0 };
  const dayOf = () => new Date(now()).toISOString().slice(0, 10);
  const usedToday = () => { const day = dayOf(); if (today.day !== day) today = { day, used: 0 }; return today; };

  function persist() {
    if (!stateFile) return;
    const payload = {
      schema: SCHEMA, opening,
      accounts: Object.fromEntries(accounts),
      customers: Object.fromEntries(customers),
      customerDay: today,
      ...(grantedTrades.size > 0 && { grantedTrades: Object.fromEntries(grantedTrades) }),
    };
    mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`);
    renameSync(tmp, stateFile);
  }

  if (stateFile && existsSync(stateFile)) {
    try {
      const saved = JSON.parse(readFileSync(stateFile, "utf8"));
      if (saved?.schema === SCHEMA && saved.accounts && typeof saved.accounts === "object") {
        const rows = (from, into) => {
          for (const [id, row] of Object.entries(from && typeof from === "object" ? from : {})) {
            const key = accountId(id);
            if (!key || !row || typeof row !== "object") continue;
            const balance = Number(row.balance), spent = Number(row.spent), granted = Number(row.granted);
            if (![balance, spent, granted].every(n => Number.isInteger(n) && n >= 0)) continue;
            into.set(key, { balance, spent, granted });
          }
        };
        rows(saved.accounts, accounts);
        rows(saved.customers, customers);
        if (saved.grantedTrades && typeof saved.grantedTrades === "object") {
          for (const [ref, rec] of Object.entries(saved.grantedTrades)) {
            const cleanRef = tradeRefOf(ref);
            if (cleanRef && rec && typeof rec === "object") grantedTrades.set(cleanRef, rec);
          }
        }
        if (typeof saved.customerDay?.day === "string" && whole(saved.customerDay.used)) today = { day: saved.customerDay.day, used: saved.customerDay.used };
      }
    } catch { /* a broken file means those wallets start again at the opening balance */ }
  }

  /**
   * The wallet's row in its ledger. A wallet that has spent nothing has none and is not given one for being looked
   * at (`create` false): only spending or a grant writes it down.
   */
  function rowOf(id, isCustomer, create) {
    const key = accountId(id);
    if (!key) return null;
    const ledger = isCustomer ? customers : accounts, start = isCustomer ? customer.opening : opening;
    let row = ledger.get(key);
    if (!row) {
      row = { balance: start, spent: 0, granted: 0 };
      if (create) {
        ledger.set(key, row);
        // the oldest customers are forgotten first; coming back, they are a new customer, inside the same daily total
        while (customers.size > CUSTOMERS_KEPT) customers.delete(customers.keys().next().value);
      }
    }
    return row;
  }

  return {
    opening,
    customer,
    unlimited,
    /** @param {{ customer?: boolean }} [who]  a wallet that does not own the agent */
    view(id, { customer: isCustomer = false } = {}) {
      const row = rowOf(id, isCustomer, false);
      if (!row) return { ok: false, error: "bad_account" };
      const start = isCustomer ? customer.opening : opening;
      if (unlimited) {
        const balance = Math.max(row.balance, start, 999_999);
        return { ok: true, balance, spent: row.spent, granted: row.granted, opening: Math.max(start, 999_999), ...(isCustomer && { customer: true }) };
      }
      const base = { ok: true, balance: row.balance, spent: row.spent, granted: row.granted, opening: start };
      if (!isCustomer) return base;
      const left = Math.max(0, customer.daily - usedToday().used);
      return { ...base, balance: Math.min(row.balance, left), customer: true };
    },
    /** One model turn. Refuses without changing the balance when there is not enough. */
    spend(id, n = 1, { customer: isCustomer = false } = {}) {
      if (!Number.isInteger(n) || n < 1) return { ok: false, error: "bad_amount" };
      const seen = rowOf(id, isCustomer, false);
      if (!seen) return { ok: false, error: "bad_account" };
      if (!unlimited) {
        if (seen.balance < n) return { ok: false, error: "credits_exhausted", balance: seen.balance, need: n };
        // every customer together: checked after the wallet's own balance, so a used-up wallet is told so
        if (isCustomer && usedToday().used + n > customer.daily) return { ok: false, error: "customers_limit", balance: 0, need: n };
      }
      const row = rowOf(id, isCustomer, true);
      if (unlimited && row.balance < n + 999_000) row.balance = Math.max(isCustomer ? customer.opening : opening, 999_999);
      row.balance -= n;
      row.spent += n;
      if (isCustomer) usedToday().used += n;
      persist();
      return { ok: true, balance: row.balance, spent: n };
    },
    /** Put back a turn that never started (the agent was still busy). */
    refund(id, n = 1, { customer: isCustomer = false } = {}) {
      if (!Number.isInteger(n) || n < 1) return { ok: false, error: "bad_amount" };
      const key = accountId(id), row = key && (isCustomer ? customers : accounts).get(key);
      if (!row || row.spent < n) return { ok: false, error: "nothing_to_refund" };
      row.balance += n;
      row.spent -= n;
      if (isCustomer) { const t = usedToday(); t.used = Math.max(0, t.used - n); }
      persist();
      return { ok: true, balance: row.balance };
    },
    /** Credits bought from the operator. No HTTP route calls this. Supports idempotent `outTradeNo` for Alipay top-ups. */
    grant(id, n, { customer: isCustomer = false, outTradeNo = null, tradeNo = null, paidFen = null } = {}) {
      if (!Number.isInteger(n) || n < 1 || n > 1_000_000) return { ok: false, error: "bad_amount" };
      const key = accountId(id);
      if (!key) return { ok: false, error: "bad_account" };
      let cleanRef = null;
      if (outTradeNo !== null && outTradeNo !== undefined) {
        cleanRef = tradeRefOf(outTradeNo);
        if (!cleanRef) return { ok: false, error: "bad_trade_ref" };
        if (grantedTrades.has(cleanRef)) {
          const rec = grantedTrades.get(cleanRef);
          if (rec?.account && rec.account !== key) {
            return { ok: false, error: "trade_already_claimed", outTradeNo: cleanRef, record: rec };
          }
          const existing = rowOf(key, isCustomer, false) ?? { balance: isCustomer ? customer.opening : opening, granted: 0 };
          return { ok: true, idempotent: true, balance: existing.balance, granted: existing.granted, outTradeNo: cleanRef, record: rec };
        }
      }
      const row = rowOf(key, isCustomer, true);
      if (!row) return { ok: false, error: "bad_account" };
      row.balance += n;
      row.granted += n;
      if (cleanRef) {
        grantedTrades.set(cleanRef, {
          account: key, credits: n, customer: !!isCustomer, outTradeNo: cleanRef,
          ...(tradeNo && { tradeNo: String(tradeNo) }),
          ...(paidFen != null && Number.isFinite(Number(paidFen)) && { paidFen: Number(paidFen) }),
          at: now(),
        });
      }
      persist();
      return { ok: true, ...(cleanRef && { idempotent: false, outTradeNo: cleanRef }), balance: row.balance, granted: row.granted };
    },
    /**
     * Idempotent Alipay-funded credit grant keyed by `outTradeNo` (or `tradeRef`).
     * Accepts either `(id, outTradeNo, amount, opts)` or `(id, amount, { outTradeNo, ... })`.
     */
    grantAlipay(id, amountOrTradeRef, optsOrAmount, maybeOpts) {
      let n, opts;
      if (typeof amountOrTradeRef === "string") {
        n = optsOrAmount;
        opts = { ...(maybeOpts && typeof maybeOpts === "object" ? maybeOpts : {}), outTradeNo: amountOrTradeRef };
      } else {
        n = amountOrTradeRef;
        opts = optsOrAmount && typeof optsOrAmount === "object" ? optsOrAmount : {};
      }
      const ref = opts.outTradeNo ?? opts.tradeRef;
      const cleanRef = tradeRefOf(ref);
      if (!cleanRef) return { ok: false, error: "bad_trade_ref" };
      const res = this.grant(id, n, {
        customer: !!opts.customer,
        outTradeNo: cleanRef,
        tradeNo: opts.tradeNo ?? null,
        paidFen: opts.paidFen ?? null,
      });
      if (!res.ok) return res;
      return {
        ok: true,
        granted: res.idempotent ? 0 : n,
        alreadyGranted: Boolean(res.idempotent),
        idempotent: Boolean(res.idempotent),
        outTradeNo: cleanRef,
        totalGranted: res.granted,
        balance: res.balance,
        ...(res.record && { record: res.record }),
      };
    },
    hasTradeGrant(outTradeNo) {
      const ref = tradeRefOf(outTradeNo);
      return ref ? grantedTrades.has(ref) : false;
    },
  };
}
