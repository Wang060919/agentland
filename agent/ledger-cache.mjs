// Shared ledger event & final-order cache across all agents hosted by one service (agent/tenants.mjs).
// Reads incremental ledger events (`OrderCreated`, `MandateSet`, `MandateRevoked`) by sequence cursor
// and caches terminal orders once settled/refunded/rejected/slashed.

const KINDS = new Set(["OrderCreated", "MandateSet", "MandateRevoked"]);

/**
 * @param {object} p
 * @param {object} p.ledger         In-process or HTTP ledger client (exchange/ledger/client.mjs)
 * @param {number} [p.everyMs]      Minimum interval between refreshes (unless forced)
 */
export function createLedgerCache({ ledger, everyMs = 1500, now = () => Date.now() }) {
  let nextSeq = 0;
  const orders = new Map(); // agentId string → Map(orderId string → { orderId: bigint, listingId: bigint })
  const mandates = [];      // MandateSet / MandateRevoked normalized event records
  let lookedAt = 0, reading = null, looked = false;
  const listeners = new Set();
  /** Final orders by id, in the shape agent/books.mjs keeps them; shared by every agent. */
  const closed = new Map();

  async function look() {
    const fresh = await ledger.getEvents({ fromSeq: nextSeq, scope: "exchange" });
    const newMandates = [];
    for (const ev of fresh) {
      const seq = Number(ev.seq ?? 0);
      if (seq + 1 > nextSeq) nextSeq = seq + 1;
      if (!KINDS.has(ev.eventName)) continue;
      if (ev.eventName === "OrderCreated") {
        const agent = String(ev.args.buyerAgentId);
        if (!orders.has(agent)) orders.set(agent, new Map());
        orders.get(agent).set(String(ev.args.orderId), {
          orderId: BigInt(ev.args.orderId),
          listingId: BigInt(ev.args.listingId),
        });
      } else {
        const record = {
          eventName: ev.eventName,
          seq,
          txHash: ev.txHash,
          args: {
            ...ev.args,
            buyerAgentId: BigInt(ev.args.buyerAgentId),
          },
        };
        mandates.push(record);
        newMandates.push(record);
      }
    }
    looked = true;
    if (newMandates.length) {
      for (const fn of listeners) {
        try { fn(newMandates); } catch { /* a listener's trouble is its own */ }
      }
    }
  }

  function refresh({ force = false } = {}) {
    if (reading) return reading;
    if (!force && looked && now() - lookedAt < everyMs) return Promise.resolve();
    lookedAt = now();
    reading = look().finally(() => { reading = null; });
    return reading;
  }

  return {
    refresh,
    closed,
    async ordersOf(agentId) {
      await refresh();
      const map = orders.get(String(agentId));
      if (!map) return [];
      return [...map.values()].sort((a, b) => (a.orderId < b.orderId ? -1 : a.orderId > b.orderId ? 1 : 0));
    },
    onMandate(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    mandates: () => [...mandates],
  };
}
