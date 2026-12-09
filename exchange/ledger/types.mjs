// Shared ledger enums, constants, office plot rules, and error types.
// Browser-safe (zero Node imports).
import { CNY_ASSET, LAND_ID, LEDGER_ID, ZERO_ACCOUNT } from "./crypto.mjs";

export { CNY_ASSET, LAND_ID, LEDGER_ID, ZERO_ACCOUNT };

export const ASSET_TYPES = ["Skill", "Model", "Compute", "Data", "Physical"];
export const PRICING_MODELS = ["PerCall", "License", "PerMinute", "Escrow"];
export const DELIVERY_MODES = ["Instant", "Async"];
export const ORDER_STATUS = ["Funded", "Accepted", "Rejected", "Delivered", "Settled", "Refunded", "Challenged", "Slashed"];

export const PLOT_KIND = { empty: 0, home: 1, shop: 2 };
export const PLOT_KIND_NAMES = ["Empty", "Home", "Shop"];

/**
 * Rings 1–2 are the public centre. Ring 3 costs ¥50.00 (50_000_000 micro-yuan); every ring further
 * costs 85% of the one before; from ring 28 on a plot costs the floor, ¥1.00. Max ring 64.
 */
export const LAND_RULES = {
  centerRadius: 2,
  maxRadius: 64,
  basePrice: 50_000_000n,
  floorPrice: 1_000_000n,
  decayBps: 8500,
  resaleFeeBps: 500,
  settleAsset: CNY_ASSET,
};

export function ringOf(x, y) {
  return Math.max(Math.abs(Number(x)), Math.abs(Number(y)));
}

export function ringPrice(ring, rules = LAND_RULES) {
  const r = Number(ring);
  if (!Number.isInteger(r) || r <= rules.centerRadius || r > rules.maxRadius) return null;
  let price = BigInt(rules.basePrice);
  const floor = BigInt(rules.floorPrice);
  const decay = BigInt(rules.decayBps);
  for (let i = 0; i < r - rules.centerRadius - 1 && price > floor; i++) {
    price = (price * decay) / 10_000n;
  }
  return price < floor ? floor : price;
}

export function plotKey(x, y) {
  return `${Number(x)},${Number(y)}`;
}

export function plotOfKey(key) {
  if (!key || key === "0" || key === 0n) return null;
  if (typeof key === "string" && key.includes(",")) {
    const [xs, ys] = key.split(",");
    const x = Number(xs), y = Number(ys);
    return Number.isInteger(x) && Number.isInteger(y) ? { x, y } : null;
  }
  return null;
}

export class LedgerError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "LedgerError";
    this.code = code;
    this.errorName = code;
  }
}
