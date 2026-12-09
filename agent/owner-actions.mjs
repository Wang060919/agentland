// What the owner can be asked to confirm & sign, and the exact ledger operations each card makes.
//
// The agent proposes { kind, params }. The browser shows the exact values in `params` and builds the
// signed Ed25519 ledger transactions from those values, so what the owner reads is what they sign.
// Anything outside this allowlist cannot be signed from a card.
//
// No imports: this file is bundled directly into the web app.

const ASSETS = ["Skill", "Model", "Compute", "Data", "Physical"];
const PRICING = ["PerCall", "License", "PerMinute", "Escrow"];
const ZERO = "al_0000000000000000000000000000000000000000";
const indexIn = (list, value, what) => { const i = list.indexOf(value); if (i < 0) throw new Error(`unknown ${what}: ${value}`); return i; };

const CALLS = {
  set_budget: p => [{ fn: "setMandate", args: [BigInt(p.buyerAgentId), p.operator, p.settleAsset || "CNY", BigInt(p.totalLimit), BigInt(p.perOrderLimit), BigInt(p.dailyLimit), BigInt(p.validUntil), Number(p.allowedAssetTypes)] }],
  revoke_budget: p => [{ fn: "revokeMandate", args: [BigInt(p.buyerAgentId), p.operator] }],
  authorize_agent: p => CALLS.set_budget(p),
  revoke_agent: p => CALLS.revoke_budget(p),
  update_listing: p => [{ fn: "updateListing", args: [BigInt(p.listingId), BigInt(p.price), Number(p.dailyLimit), !!p.active] }],
  stake: p => (p.direction === "add"
    ? [{ fn: "depositStake", args: [BigInt(p.listingId), BigInt(p.amount)] }]
    : [{ fn: "withdrawStake", args: [BigInt(p.listingId), BigInt(p.amount)] }]),
  sale: p => [{ fn: p.action === "accept" ? "acceptOrder" : "rejectOrder", args: [BigInt(p.orderId)] }],
  withdraw_earnings: p => [{ fn: "withdraw", args: [p.settleAsset || "CNY"] }],
  // Pixel office rooms / plots (`on: "land"` routes to `/ledger/land/tx`).
  land_buy: p => [
    p.from ? { on: "land", fn: "buy", args: [Number(p.x), Number(p.y), BigInt(p.price)] }
      : p.build ? { on: "land", fn: "claimAndBuild", args: [Number(p.x), Number(p.y), Number(p.build.kind), BigInt(p.build.ref)] }
      : { on: "land", fn: "claim", args: [Number(p.x), Number(p.y)] },
  ],
  land_build: p => [{ on: "land", fn: "build", args: [Number(p.x), Number(p.y), Number(p.kind), BigInt(p.ref)] }],
  land_offer: p => [{ on: "land", fn: "setAsk", args: [Number(p.x), Number(p.y), BigInt(p.ask)] }],
  land_give: p => [{ on: "land", fn: "transfer", args: [Number(p.x), Number(p.y), p.to] }],
};

/** Every kind the owner can be asked for. "publish" also signs a proof; "change_look" signs nothing. */
export const OWNER_ACTION_KINDS = [...Object.keys(CALLS), "publish", "change_look"];

/**
 * The signed ledger steps to execute in order. Each step is `{ fn, args }` for the escrow ledger,
 * or `{ on: "land", fn, args }` for the office plot registry.
 */
export function callsFor(kind, params) {
  if (!Object.hasOwn(CALLS, kind)) throw new Error(`"${kind}" cannot be signed here`);
  return CALLS[kind](params);
}

/**
 * The ledger transaction that publishes a listing.
 * @param {object} p
 * @param {string|null} hostingExecutor
 */
export function publishCall(p, hostingExecutor = null) {
  const metadata = { name: p.name, nameEn: p.nameEn, description: p.description, descriptionEn: p.descriptionEn, ...(p.deliverable && { deliverable: p.deliverable }) };
  const args = [
    BigInt(p.providerAgentId),
    indexIn(ASSETS, p.assetType, "category"),
    indexIn(PRICING, p.pricingModel, "billing"),
    p.async ? 1 : 0,
    p.fingerprint,
    p.settleAsset || "CNY",
    BigInt(p.price),
    0,
    ZERO,
    p.callbackURI,
    `data:application/json,${encodeURIComponent(JSON.stringify(metadata))}`,
  ];
  return hostingExecutor ? { fn: "publishHostedListing", args: [...args, hostingExecutor] } : { fn: "publishListing", args };
}
