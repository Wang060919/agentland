// The pixel office's rooms & plots, as read from the Alipay escrow & office ledger.
//
// Reading only. Whatever changes a room/plot is confirmed and signed by the owner on an action card
// (owner-actions.mjs: land_buy, land_build, land_offer, land_give), and manage.mjs verifies the ledger state.
import { CNY_ASSET } from "../exchange/ledger/crypto.mjs";
import { ringPrice } from "../exchange/ledger/types.mjs";

export const PLOT_KINDS = ["nothing", "home", "shop"];
export const ringOf = (x, y) => Math.max(Math.abs(x), Math.abs(y));
/** Land that can be owned: off the two main aisles (x = 0, y = 0), outside the public centre, inside maxRadius. */
export const ownable = (x, y, rules) => Number.isInteger(x) && Number.isInteger(y) && x !== 0 && y !== 0 && ringOf(x, y) > rules.centerRadius && ringOf(x, y) <= rules.maxRadius;
export const plotKey = (x, y) => `${x},${y}`;
const lower = a => String(a).toLowerCase();

/** A ring's plots in deterministic display order: aisle-adjacent plots first, then outward to the corners. */
export function ringPlots(ring) {
  const out = [];
  for (let d = 1; d <= ring; d++) {
    for (const s of [1, -1]) for (const t of [1, -1]) {
      out.push([s * ring, t * d]);
      if (d < ring) out.push([t * d, s * ring]);
    }
  }
  return out;
}

/** Reduce office plot events into current ownership, agent desks (homes), and listing booths (shops). */
export function reducePlots(logs) {
  const plots = new Map(), homes = new Map(), shops = new Map();
  const clear = p => {
    if (p.kind === 1 && homes.get(p.ref) === p.key) homes.delete(p.ref);
    if (p.kind === 2 && shops.get(p.ref) === p.key) shops.delete(p.ref);
    p.kind = 0; p.ref = "0";
  };
  for (const log of logs) {
    const a = log.args ?? {};
    if (a.x === undefined || a.y === undefined) continue;
    const x = Number(a.x), y = Number(a.y), key = plotKey(x, y), p = plots.get(key);
    switch (log.eventName) {
      case "PlotClaimed": plots.set(key, { key, x, y, ring: ringOf(x, y), owner: lower(a.owner), kind: 0, ref: "0", paid: BigInt(a.price), ask: 0n }); break;
      case "PlotBuilt": {
        if (!p) break;
        clear(p);
        const kind = Number(a.kind);
        if (kind !== 1 && kind !== 2) break;
        p.kind = kind; p.ref = String(a.ref);
        const index = kind === 1 ? homes : shops, before = index.get(p.ref), old = before && before !== key ? plots.get(before) : null;
        if (old && old.kind === kind && old.ref === p.ref) { old.kind = 0; old.ref = "0"; }
        index.set(p.ref, key);
        break;
      }
      case "PlotAsk": if (p) p.ask = BigInt(a.ask); break;
      case "PlotSold": if (p) { clear(p); p.owner = lower(a.to); p.paid = BigInt(a.price); p.ask = 0n; } break;
      case "PlotTransferred": if (p) { clear(p); p.owner = lower(a.to); p.ask = 0n; } break;
      default: break;
    }
  }
  return { plots, homes, shops };
}

/**
 * @param {object} deps
 * @param {object} deps.agent   agent/agent.mjs instance (uses agent.ledger)
 * @param {() => ({ id?: string, address?: string, settleAsset?: string, rules: object } | null)} [deps.where]
 */
export function createLand({ agent, where = () => null }) {
  const history = { id: null, nextSeq: 0, logs: [] };
  let reading = null;

  function registry() {
    const r = where();
    const id = r?.id ?? r?.address;
    if (!id || !r.rules) return null;
    const rules = {
      centerRadius: Number(r.rules.centerRadius),
      maxRadius: Number(r.rules.maxRadius),
      basePrice: BigInt(r.rules.basePrice),
      floorPrice: BigInt(r.rules.floorPrice),
      decayBps: Number(r.rules.decayBps),
    };
    return { id, address: id, settleAsset: r.settleAsset ?? CNY_ASSET, rules };
  }
  function need() {
    const r = registry();
    if (!r) throw new Error("this office has no plot registry enabled yet, so there are no rooms to buy or manage here. Say so; do not look for another way.");
    return r;
  }

  async function logsOf(r) {
    if (history.id !== lower(r.id)) Object.assign(history, { id: lower(r.id), nextSeq: 0, logs: [] });
    const fresh = await agent.ledger.getLandEvents({ fromSeq: history.nextSeq });
    for (const ev of fresh) {
      const seq = Number(ev.seq ?? 0);
      if (seq + 1 > history.nextSeq) history.nextSeq = seq + 1;
      history.logs.push(ev);
    }
    return [...history.logs];
  }

  return {
    registry, need,
    price: ring => { const r = registry(); return r ? ringPrice(ring, r.rules) : null; },
    async held() {
      const r = need();
      const logs = await (reading ??= logsOf(r).finally(() => { reading = null; }));
      return reducePlots(logs);
    },
    async plot(x, y) {
      need();
      const p = await agent.ledger.landRead("getPlot", [x, y]);
      return { owner: p.owner, kind: Number(p.kind), ref: String(p.ref), paid: BigInt(p.paid), ask: BigInt(p.ask), claimedAt: Number(p.claimedAt) };
    },
  };
}
