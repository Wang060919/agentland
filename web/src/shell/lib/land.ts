// The open world's office plots, as a page reads and writes them in the Alipay Escrow & Office Ledger
// (`exchange/ledger/engine.mjs`, `docs/GAME.md` §6).
// Which registry this environment has comes from the world's service (GET /config); without one, no plots can be
// claimed and everything here says so cleanly. Land is paid directly in RMB from the buyer's ledger balance.
import { CNY_ASSET, balanceOf, formatAmount, getEvents, landRead, type Address, type LedgerEvent } from "./ledger";
import { tr } from "./i18n";
import { ensureDemoFunds, worldConfig, type LandRules } from "./user";
import { knowErrors, writeLand, type SignerClient } from "./identity";

/** What stands on a plot. */
export const PLOT_KIND = { empty: 0, home: 1, shop: 2 } as const;
export type PlotKind = 0 | 1 | 2;

knowErrors({
  NotClaimable: ["这间房间不能买：它在公共的大厅里，或者在办公室的边界之外", "This room cannot be claimed: it is in the public hall, or beyond the office's edge"],
  AlreadyClaimed: ["这间房间已经有主人了", "This room already has an owner"],
  NotPlotOwner: ["这间房间不在你现在用的账户名下", "This room does not belong to the account you are using"],
  NotYours: ["只能放自己的：工位要用你名下的 Agent，店要用你自己上架的商品", "You can only put in your own: a desk for an agent you own, a shop for a listing you published"],
  NotForSale: ["这间房间没有挂牌出售，或者它本来就是你的", "This room is not for sale, or it is yours already"],
  PriceTooHigh: ["卖家刚刚涨价了，先看一眼新价格", "The seller has just raised the price. Look at the new price first"],
  InvalidKind: ["房间里只能放工位或者开店", "A room takes only a desk or a shop"],
  InvalidAddress: ["这个账户编号收不了房间", "A room cannot go to that account"],
});

export type LandConfig = { id: string; address: Address; fromBlock: bigint; rules: LandRules; settleAsset: Address };

/** This environment's office plot registry, or null when it has none. Throws while the world's service does not answer. */
export async function landConfig(): Promise<LandConfig | null> {
  const cfg = await worldConfig();
  if (!cfg.land) return null;
  const id = cfg.land.id || cfg.land.address;
  if (!id) return null;
  return {
    id,
    address: id,
    fromBlock: BigInt(cfg.land.fromBlock || 0),
    rules: cfg.land.rules,
    settleAsset: cfg.settleAsset || CNY_ASSET,
  };
}

async function needLand(): Promise<LandConfig> {
  const cfg = await landConfig();
  if (!cfg) throw new Error(tr("当前环境还没有房间登记台账，暂时不能买房间", "This environment has no room registry yet, so rooms cannot be bought here for now"));
  return cfg;
}

// ─────────────── reading ───────────────

/** Every event of the office plot registry, oldest first; null when this environment has no registry. */
export async function getLandEvents(): Promise<LedgerEvent[] | null> {
  const cfg = await landConfig();
  if (!cfg) return null;
  return getEvents(0n, "land");
}

export type PlotRecord = { owner: Address; kind: PlotKind; claimedAt: bigint; paid: bigint; ask: bigint; ref: bigint };

/** A plot as the ledger has it right now. */
export async function readPlot(x: number, y: number): Promise<PlotRecord> {
  await needLand();
  return landRead<PlotRecord>("getPlot", [x, y]);
}

// ─────────────── writing ───────────────

async function ensureBalance(wallet: SignerClient, cfg: LandConfig, amount: bigint) {
  if (amount <= 0n) return;
  const owner = wallet.account.accountId;
  await ensureDemoFunds(owner);
  const held = await balanceOf(owner);
  const show = (v: bigint) => formatAmount(v, cfg.settleAsset);
  if (held < amount) {
    throw new Error(tr(
      `钱不够：要付 ${show(amount)}，这个账户里只有 ${show(held)}`,
      `Not enough money: this costs ${show(amount)} and the account holds ${show(held)}`,
    ));
  }
}

/**
 * One step of a card the owner's agent prepared (agent/owner-actions.mjs marks these `on: "land"`):
 * checks the card matches this environment's land registry and submits the signed write.
 */
export async function landStep(
  wallet: SignerClient,
  card: { registry: string; settleAsset: string },
  step: { fn?: string; args?: unknown[] },
) {
  const cfg = await needLand();
  const same = (a: string, b: string) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
  if (!same(card.registry, cfg.address) || !same(card.settleAsset, cfg.settleAsset)) {
    throw new Error(tr(
      "这张卡不是为当前环境的房间登记台账准备的，不能在这里确认",
      "This card was not prepared for this environment's room registry, so it cannot be signed here",
    ));
  }
  if (!step.fn) throw new Error(tr("缺少房间登记指令", "Missing land registry operation"));
  return writeLand(wallet, step.fn, step.args ?? []);
}

/** Buy an unclaimed plot from the world at its ring's price, and (optionally) build on it in the same transaction. */
export async function claimPlot(wallet: SignerClient, x: number, y: number, build?: { kind: 1 | 2; ref: bigint }) {
  const cfg = await needLand();
  const price = await landRead<bigint>("priceOf", [x, y]);
  await ensureBalance(wallet, cfg, price);
  const done = await writeLand(wallet, build ? "claimAndBuild" : "claim", build ? [x, y, build.kind, build.ref] : [x, y]);
  return { ...done, price };
}

/** Put a home (an agent you own) or a shop (a listing you published) on your plot, or clear it (kind 0). */
export async function buildOnPlot(wallet: SignerClient, x: number, y: number, kind: PlotKind, ref: bigint = 0n) {
  await needLand();
  return writeLand(wallet, "build", [x, y, kind, ref]);
}

/** Offer your plot for sale at `ask` (in 6-decimal micro-yuan); 0 takes the offer back. */
export async function setPlotAsk(wallet: SignerClient, x: number, y: number, ask: bigint) {
  await needLand();
  return writeLand(wallet, "setAsk", [x, y, ask]);
}

/** Buy a plot its owner offers, at no more than `price` (what the buyer saw). */
export async function buyPlot(wallet: SignerClient, x: number, y: number, price: bigint) {
  const cfg = await needLand();
  await ensureBalance(wallet, cfg, price);
  return writeLand(wallet, "buy", [x, y, price]);
}

/** Give your plot to another account. What stood on it is cleared. */
export async function transferPlot(wallet: SignerClient, x: number, y: number, to: Address) {
  await needLand();
  return writeLand(wallet, "transfer", [x, y, to]);
}
