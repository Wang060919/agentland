// The recorded market (shell/lib/demo.ts plays it when the gateway or ledger is down): plain data, so the
// pictures can be tested against it (world/lib/world.test.mjs). Each event has the fields the ledger emits, so
// playing it takes the same code path as a live ledger.
import type { LedgerEvent, Hex } from "./ledger";

export const DEMO_ASSET = "CNY";
const ZERO_ACCOUNT = "al_0000000000000000000000000000000000000000";
const SELLER = "60";
const FAKE = "62";
const DOTTI = "61";
const AUDITOR = "63";

export const DEMO_LISTINGS: Record<string, { name: string; nameEn: string; assetType: "Skill" | "Model" | "Physical" }> = {
  "1": { name: "技能锻造", nameEn: "Skill forge", assetType: "Skill" },
  "2": { name: "WordLink 推理", nameEn: "WordLink inference", assetType: "Model" },
  "3": { name: "姿态识别", nameEn: "Pose recognition", assetType: "Physical" },
  "4": { name: "冒充的模型", nameEn: "Impostor model", assetType: "Model" },
};

/** The agents in the recording. Their numbers are the local demo's; while playing the recording, the town names them from here. */
export const DEMO_AGENTS = { seller: SELLER, impostor: FAKE, hosted: DOTTI, auditor: AUDITOR } as const;

const tx = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
function ev(i: number, name: string, args: Record<string, unknown>): LedgerEvent {
  return { name, args, recordSeq: 1000n + BigInt(i), txHash: tx(i + 1), logIndex: 0, timestamp: 1_767_225_600 + i * 20 };
}

const ASSET = DEMO_ASSET;
/** What each of the recording's listings costs (in 6-decimal internal units; 10_000n = ¥0.01 RMB). */
export const DEMO_PRICE = { "1": 200_000n, "2": 500_000n, "3": 100_000n, "4": 120_000n };
const price = DEMO_PRICE;
/** The hosted agent's session account in the recording: it signs the hosted agent's orders within the pre-auth limit. */
const SESSION = "al_000000000000000000000000000000000000d077";
/** An order the buyer's owner paid directly, as the platform's auditor does. */
const OWNER_PAYS = ZERO_ACCOUNT;
const split = (amount: bigint) => ({ providerAmount: amount * 90n / 100n, collaboratorAmount: amount * 5n / 100n, platformAmount: amount * 5n / 100n });

/** One pass of the demo: pre-auth budget, four shops, a clean purchase, a caught impostor, a pose session. */
export const DEMO_EVENTS: LedgerEvent[] = [
  ev(0, "MandateSet", { buyerAgentId: DOTTI, operator: SESSION, settleAsset: ASSET, totalLimit: 50_000_000n, perOrderLimit: 5_000_000n, dailyLimit: 20_000_000n, validUntil: 1_893_456_000n, allowedAssetTypes: 31 }),
  ev(1, "ListingPublished", { listingId: "1", providerAgentId: SELLER, assetType: 0, price: price["1"], settleAsset: ASSET }),
  ev(2, "ListingPublished", { listingId: "2", providerAgentId: SELLER, assetType: 1, price: price["2"], settleAsset: ASSET }),
  ev(3, "ListingPublished", { listingId: "3", providerAgentId: SELLER, assetType: 4, price: price["3"], settleAsset: ASSET }),
  ev(4, "ListingPublished", { listingId: "4", providerAgentId: FAKE, assetType: 1, price: price["4"], settleAsset: ASSET }),
  ev(5, "StakeChanged", { listingId: "1", stake: 10_000_000n }),
  ev(6, "StakeChanged", { listingId: "2", stake: 10_000_000n }),
  ev(7, "StakeChanged", { listingId: "3", stake: 10_000_000n }),
  ev(8, "StakeChanged", { listingId: "4", stake: 100_000_000n }),
  ev(9, "CanarySetCommitted", { listingId: "2" }),
  ev(10, "CanarySetCommitted", { listingId: "4" }),
  ev(11, "OrderCreated", { orderId: "1", listingId: "2", buyerAgentId: DOTTI, operator: SESSION, amount: price["2"], units: 1 }),
  ev(12, "OrderDelivered", { orderId: "1" }),
  ev(13, "OrderSettled", { orderId: "1", ...split(price["2"]) }),
  ev(14, "ReputationUpdated", { providerAgentId: SELLER, totalSold: 1, challengesLost: 0, qualityScoreBps: 10000 }),
  ev(15, "OrderCreated", { orderId: "2", listingId: "4", buyerAgentId: AUDITOR, operator: OWNER_PAYS, amount: price["4"], units: 1 }),
  ev(16, "OrderDelivered", { orderId: "2" }),
  ev(17, "OrderChallenged", { orderId: "2" }),
  ev(18, "ChallengeResolved", { orderId: "2", upheld: true, slashedStake: price["4"] * 2n }),
  ev(19, "ReputationUpdated", { providerAgentId: FAKE, totalSold: 0, challengesLost: 1, qualityScoreBps: 0 }),
  ev(20, "OrderCreated", { orderId: "3", listingId: "3", buyerAgentId: DOTTI, operator: SESSION, amount: price["3"] * 5n, units: 5 }),
  ev(21, "OrderDelivered", { orderId: "3" }),
  ev(22, "OrderSettled", { orderId: "3", ...split(price["3"] * 5n) }),
];
