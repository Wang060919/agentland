// CNY fen currency math and 6-decimal internal unit conversion for the Alipay rail.
// ¥1.00 = 100 fen = 1_000_000n internal 6-decimal units (1 fen = 10_000n).

export const FEN_SCALE = 10_000n;

function toBigIntStrict(value, label = "value") {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw new RangeError(`${label} 必须是整数 / ${label} must be a finite integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) {
      throw new RangeError(`${label} 格式无效 / Invalid integer ${label}: ${value}`);
    }
    return BigInt(trimmed);
  }
  throw new TypeError(`${label} 类型无效 / Unsupported ${label} type`);
}

/**
 * Convert internal 6-decimal units (1_000_000n = ¥1.00) to integer CNY fen.
 * Any strictly positive sub-fen amount rounds up to at least 1 fen (¥0.01).
 * @param {bigint|number|string} units
 * @returns {number}
 */
export function unitsToFen(units) {
  const raw = toBigIntStrict(units, "units");
  if (raw < 0n) throw new RangeError("金额单位不能为负数 / units cannot be negative");
  if (raw === 0n) return 0;
  const fen = (raw + FEN_SCALE - 1n) / FEN_SCALE;
  return Number(fen);
}

/**
 * Convert integer CNY fen to internal 6-decimal BigInt units.
 * @param {number|bigint|string} fen
 * @returns {bigint}
 */
export function fenToUnits(fen) {
  const n = toBigIntStrict(fen, "fen");
  if (n < 0n) throw new RangeError("人民币分不能为负数 / fen cannot be negative");
  return n * FEN_SCALE;
}

/**
 * Parse a CNY yuan string/number (e.g. "1.50", "¥0.05", 0.1) into integer fen without float drift.
 * @param {string|number|bigint} yuan
 * @returns {number}
 */
export function yuanToFen(yuan) {
  if (typeof yuan === "bigint") return Number(yuan * 100n);
  const text = String(yuan ?? "").trim().replace(/^¥/, "").trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(text)) {
    throw new RangeError(`人民币金额格式无效 / Invalid CNY yuan amount: ${yuan}`);
  }
  const neg = text.startsWith("-");
  const unsigned = neg ? text.slice(1) : text;
  const [whole, frac = ""] = unsigned.split(".");
  if (frac.length > 2 && !/^0+$/.test(frac.slice(2))) {
    throw new RangeError(`支付宝金额最多两位小数 / Alipay amount supports at most 2 decimals: ${yuan}`);
  }
  const fen = BigInt(whole) * 100n + BigInt(frac.slice(0, 2).padEnd(2, "0"));
  return Number(neg ? -fen : fen);
}

/**
 * Format integer fen as Alipay total_amount yuan string ("1.50").
 * @param {number|bigint|string} fen
 * @returns {string}
 */
export function formatYuan(fen) {
  const n = toBigIntStrict(fen, "fen");
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const yuan = abs / 100n;
  const cents = abs % 100n;
  return `${neg ? "-" : ""}${yuan}.${cents.toString().padStart(2, "0")}`;
}

/**
 * Format integer fen as display CNY string ("¥1.50").
 * @param {number|bigint|string} fen
 * @returns {string}
 */
export function formatCny(fen) {
  const n = toBigIntStrict(fen, "fen");
  const neg = n < 0n;
  const abs = neg ? -n : n;
  return `${neg ? "-" : ""}¥${formatYuan(abs)}`;
}

/**
 * Split charged CNY fen into 90% provider / 5% collaborator / 5% platform.
 * Any rounding remainder goes strictly to providerFen so the sum equals chargedFen.
 * @param {number|bigint|string} chargedFen
 * @returns {{ providerFen: number, collaboratorFen: number, platformFen: number }}
 */
export function splitCny90_5_5(chargedFen) {
  const total = toBigIntStrict(chargedFen, "chargedFen");
  if (total < 0n) throw new RangeError("结算金额不能为负数 / chargedFen cannot be negative");
  const collaborator = (total * 5n) / 100n;
  const platform = (total * 5n) / 100n;
  const provider = total - collaborator - platform;
  return {
    providerFen: Number(provider),
    collaboratorFen: Number(collaborator),
    platformFen: Number(platform),
  };
}

/**
 * Assert and normalize a strictly positive integer fen value.
 * @param {number|bigint|string} value
 * @param {string} [label]
 * @returns {number}
 */
export function requirePositiveFen(value, label = "amountFen") {
  const n = toBigIntStrict(value, label);
  if (n <= 0n) throw new RangeError(`${label} 必须大于 0 分 / ${label} must be greater than 0 fen`);
  return Number(n);
}

/**
 * Assert and normalize a non-negative integer fen value.
 * @param {number|bigint|string} value
 * @param {string} [label]
 * @returns {number}
 */
export function requireNonNegativeFen(value, label = "amountFen") {
  const n = toBigIntStrict(value, label);
  if (n < 0n) throw new RangeError(`${label} 不能为负数 / ${label} cannot be negative`);
  return Number(n);
}
