// What the Alipay escrow ledger says about the owner: who they are, what they sell, which orders involve them.
// Dotti manages only what belongs to its owner, as registered in the ledger.
import { ORDER_STATUS } from "../exchange/ledger/types.mjs";

/** Orders in these states never change again, so they are read once. */
const FINAL = new Set(["Settled", "Refunded", "Rejected", "Slashed"]);
export const same = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();

async function inBatches(ids, fn, width = 20) {
  const out = [];
  for (let i = 0; i < ids.length; i += width) out.push(...await Promise.all(ids.slice(i, i + width).map(fn)));
  return out;
}

/**
 * @param {object} deps
 * @param {object} deps.agent    agent/agent.mjs instance
 * @param {object} [deps.chain]  agent/ledger-cache.mjs: shared final-order cache across tenants
 */
export function createBooks({ agent, chain = null }) {
  const closed = chain?.closed ?? new Map();

  /** The account that owns this agent. Read every time, because an identity can be transferred. */
  async function owner() {
    return agent.ledger.ownerOf(agent.buyerAgentId);
  }

  /** Available CNY balance in the escrow ledger. Accepts `(account)` or `(asset, account)`. */
  const balance = (assetOrAccount, maybeAccount) => {
    const acct = maybeAccount ?? assetOrAccount;
    return agent.ledger.balanceOf(acct);
  };

  const listing = async registryId => ({ registryId: String(registryId), ...(await agent.read("getListing", [BigInt(registryId)])) });

  /** Every listing this account published, newest first, whatever its state and whether or not the gateway serves it. */
  async function listingsOf(accountId) {
    const count = Number(await agent.read("listingCount", []));
    const all = await inBatches(Array.from({ length: count }, (_, i) => count - i), listing);
    const mine = all.filter(l => same(l.provider, accountId));
    return inBatches(mine, async l => ({ ...l, openOrders: Number(await agent.read("openOrders", [BigInt(l.registryId)])) }));
  }

  async function order(id) {
    const key = String(id);
    if (closed.has(key)) return closed.get(key);
    const o = await agent.read("getOrder", [BigInt(id)]);
    const full = { ...o, id: key, listingId: String(o.listingId), statusName: ORDER_STATUS[Number(o.status)] };
    if (FINAL.has(full.statusName)) closed.set(key, full);
    return full;
  }

  /** The newest orders first. `scanned` is how many were looked at, so a partial answer can say so. */
  async function recentOrders(max = 200) {
    const total = Number(await agent.read("orderCount", []));
    const ids = Array.from({ length: Math.min(total, max) }, (_, i) => total - i);
    return { total, scanned: ids.length, orders: await inBatches(ids, order) };
  }

  return { owner, balance, listing, listingsOf, order, recentOrders };
}
