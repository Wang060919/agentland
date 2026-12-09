// Scorer: decides which seller gets the order, with a bilingual explanation a human can audit.
//   hard filters  → listing live · category allowed by the mandate · within per-order / daily / total
//                   budget · seller never lost a challenge (blacklist)
//   score (0–1)   → 0.35 price (cheapest = 1) + 0.35 reputation (new seller = 0.6) +
//                   0.20 guarantee deposit cover (deposit ≥ 2× order amount = 1) + 0.10 planner match order
import { ASSET_TYPES } from "../exchange/ledger/types.mjs";

const W = { price: 0.35, quality: 0.35, stake: 0.2, match: 0.1 };
const bi = (zh, en) => ({ zh, en });
const nameZh = l => l.name;
const nameEn = l => l.nameEn ?? l.name;
const NEW_SELLER_QUALITY = 0.6;

export const FEN_SCALE = 10_000n;
/** AgentLand settles natively in RMB (CNY ¥) via Alipay. */
export const isAlipayRail = () => true;

export function fmtUnits(value, decimals = 6) {
  const v = BigInt(value);
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${v / base}${frac ? `.${frac}` : ""}`;
}

export function fenToUnits(fen) {
  if (typeof fen === "bigint") return fen * FEN_SCALE;
  const n = Number(fen);
  if (!Number.isFinite(n)) throw new Error("fen must be a finite number");
  return BigInt(Math.round(n)) * FEN_SCALE;
}

export function unitsToFen(units) {
  const raw = BigInt(units ?? 0);
  if (raw <= 0n) return 0;
  return Number((raw + FEN_SCALE - 1n) / FEN_SCALE);
}

/** Format 6-decimal internal micro-yuan units as RMB (`¥1.00`, keeping sub-fen digits only when non-zero). */
export function fmtCny(value, { symbol = true, decimals = 6 } = {}) {
  const v = BigInt(value ?? 0);
  const sign = v < 0n ? "-" : "";
  const abs = v < 0n ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const rawFrac = (abs % base).toString().padStart(decimals, "0");
  const num = `${sign}${whole}.${rawFrac.slice(0, 2)}${rawFrac.slice(2).replace(/0+$/, "")}`;
  return symbol ? `¥${num}` : num;
}

export function fmtAmt(value, { decimals = 6 } = {}) {
  return fmtCny(value, { decimals });
}

export function fmtMoney(value, { decimals = 6, withCode = false } = {}) {
  return `${fmtCny(value, { decimals })}${withCode ? " CNY" : ""}`;
}

/** Structured currency helper exposing raw numeric fields (`priceUnits`, `amountFen`) alongside `displayPrice`. */
export function fmtPriceInfo(value, { decimals = 6, withCode = false } = {}) {
  const raw = BigInt(value ?? 0);
  return {
    priceUnits: Number(raw),
    amountFen: unitsToFen(raw),
    displayPrice: fmtMoney(raw, { decimals, withCode }),
    currency: "CNY",
  };
}

/**
 * @param {Array} candidates  catalog items (gateway /listings shape), in planner order
 * @param {object} ctx { units, budget: { total, today, perOrder, allowedAssetTypes } } (bigints)
 */
export function scoreCandidates(candidates, { units, budget }) {
  const fmt = v => fmtCny(v);
  const rows = candidates.map((l, index) => {
    const amount = BigInt(l.price ?? 0) * BigInt(units);
    const sold = Number(l.reputation?.totalSold ?? 0);
    const lost = Number(l.reputation?.challengesLost ?? 0);
    const typeBit = 1 << ASSET_TYPES.indexOf(l.assetType);
    const a = fmt(amount);
    const excluded =
      !l.ledgerListingId || l.active === false ? bi("未上架或已下架", "not active or unlisted")
      : (budget.allowedAssetTypes & typeBit) === 0 ? bi(`主人没授权买「${l.assetType}」类`, `owner did not authorize ${l.assetType}`)
      : lost > 0 ? bi(`被抓过作假 ${lost} 次，拉黑`, `caught cheating ${lost}×, blacklisted`)
      : amount > budget.perOrder ? bi(`本单 ${a} 超过单笔上限 ${fmt(budget.perOrder)}`, `order ${a} exceeds the per-order cap ${fmt(budget.perOrder)}`)
      : amount > budget.today ? bi(`本单 ${a} 超过今日剩余 ${fmt(budget.today)}`, `order ${a} exceeds today's remaining ${fmt(budget.today)}`)
      : amount > budget.total ? bi(`本单 ${a} 超过总预算剩余 ${fmt(budget.total)}`, `order ${a} exceeds the remaining total budget ${fmt(budget.total)}`)
      : null;
    return {
      listing: l,
      amount,
      priceUnits: Number(l.price ?? 0),
      amountUnits: Number(amount),
      amountFen: unitsToFen(amount),
      displayPrice: fmt(amount),
      sold,
      lost,
      quality: sold > 0 ? Number(l.reputation.qualityScoreBps) / 10_000 : NEW_SELLER_QUALITY,
      stake: BigInt(l.stake ?? 0),
      index,
      excluded,
    };
  });

  const viable = rows.filter(r => !r.excluded);
  const minAmount = viable.reduce((m, r) => (m === null || r.amount < m ? r.amount : m), null);
  for (const r of viable) {
    const price = minAmount && r.amount > 0n ? Number(minAmount * 10_000n / r.amount) / 10_000 : 1;
    const stake = r.amount > 0n ? Math.min(1, Number(r.stake * 10_000n / (r.amount * 2n)) / 10_000) : 1;
    const match = r.index === 0 ? 1 : 0.8;
    r.parts = { price, quality: r.quality, stake, match };
    r.score = W.price * price + W.quality * r.quality + W.stake * stake + W.match * match;
  }
  viable.sort((a, b) => b.score - a.score || (a.amount < b.amount ? -1 : 1));
  return { ranked: viable, excluded: rows.filter(r => r.excluded), chosen: viable[0] ?? null, reason: explain(viable, rows.filter(r => r.excluded)) };
}

function describe(r) {
  return bi(
    `${fmtCny(r.amount)}，${r.sold > 0 ? `信誉 ${Math.round(r.quality * 100)}%（成交 ${r.sold}）` : "新卖家，暂无成交"}，保证金 ${fmtCny(r.stake)}`,
    `${fmtCny(r.amount)}, ${r.sold > 0 ? `reputation ${Math.round(r.quality * 100)}% (${r.sold} sales)` : "new seller, no sales yet"}, deposit ${fmtCny(r.stake)}`,
  );
}

/** @returns {{zh: string, en: string}} */
function explain(ranked, excluded) {
  if (!ranked.length) {
    return excluded.length
      ? bi(`没有可以买的：${excluded.map(r => `${nameZh(r.listing)}（${r.excluded.zh}）`).join("；")}`, `Nothing I can buy: ${excluded.map(r => `${nameEn(r.listing)} (${r.excluded.en})`).join("; ")}`)
      : bi("目录里没有能满足这个需求的能力", "No listing in the catalog meets this need");
  }
  const [best, second] = ranked;
  const zh = [`选「${nameZh(best.listing)}」：${describe(best).zh}`];
  const en = [`Chose "${nameEn(best.listing)}": ${describe(best).en}`];
  if (second) {
    const pct = best.amount < second.amount ? Math.round(Number((second.amount - best.amount) * 100n / second.amount)) : null;
    const trusted = best.quality > second.quality;
    const zhWhy = [pct !== null && `比「${nameZh(second.listing)}」便宜 ${pct}%`, trusted && `信誉高于「${nameZh(second.listing)}」`].filter(Boolean).join("，");
    const enWhy = [pct !== null && `${pct}% cheaper than "${nameEn(second.listing)}"`, trusted && `better reputation than "${nameEn(second.listing)}"`].filter(Boolean).join(", ");
    zh.push(zhWhy || `综合分 ${best.score.toFixed(2)} 高于「${nameZh(second.listing)}」的 ${second.score.toFixed(2)}`);
    en.push(enWhy || `score ${best.score.toFixed(2)} beats "${nameEn(second.listing)}" at ${second.score.toFixed(2)}`);
  }
  for (const r of excluded) {
    zh.push(`排除「${nameZh(r.listing)}」：${r.excluded.zh}`);
    en.push(`excluded "${nameEn(r.listing)}": ${r.excluded.en}`);
  }
  return bi(zh.join("；"), en.join("; "));
}
