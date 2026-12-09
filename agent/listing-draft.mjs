// From "sell this" to a listing the owner can sign: the same eleven ways of selling as the seller's form,
// with the same rules (exchange/gateway/offers.mjs). Pure computation (no network or ledger writes).
import { CNY_ASSET, isAccountId, parseUnits, sha256Hex } from "../exchange/ledger/crypto.mjs";
import { OFFERS, weightsLicense } from "../exchange/gateway/offers.mjs";
import { canonicalPack, packFingerprint, validatePack } from "../exchange/providers/hosted-agent.mjs";
import { DESCRIPTION_LIMITS, listingDescriptions } from "../exchange/gateway/listing-text.mjs";

const DECIMALS = 6;
export const OFFER_IDS = OFFERS.map(o => o.id);
const isHttp = v => /^https?:\/\/\S+$/.test(String(v ?? "").trim()) && String(v).length <= 500;
const isBytes32 = v => /^0x[0-9a-fA-F]{64}$/.test(String(v ?? "").trim());
const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28);

function normalizeAmountInput(value) {
  if (typeof value !== "string") return value;
  const s = value.trim();
  const fen = /^([+-]?\d+(?:\.\d+)?)\s*(?:分|fen)$/i.exec(s);
  if (fen) return Number(fen[1]) / 100;
  const yuan = /^[¥￥]?\s*([+-]?\d+(?:\.\d+)?)\s*(?:元|块|cny|rmb)?$/i.exec(s);
  if (yuan && (/[¥￥元块]|\b(?:cny|rmb)\b/i.test(s))) return Number(yuan[1]);
  return value;
}

/** An amount as plain decimal text (accepts RMB yuan/fen strings too). */
export function amountText(value, what = "amount") {
  const n = Number(normalizeAmountInput(value));
  if (!Number.isFinite(n) || n < 0) throw new Error(`the ${what} is not a valid number`);
  const text = n.toFixed(DECIMALS).replace(/\.?0+$/, "");
  if (n > 0 && text === "0") throw new Error(`the ${what} is below the smallest unit, 0.000001 CNY (¥0.000001)`);
  return text;
}
export const toUnits = (value, what) => parseUnits(amountText(value, what), DECIMALS);
export const parseRmbUnits = (value, what = "amount") => toUnits(value, what);

/**
 * @param {object} a  publish_listing's arguments, with `pack` (skill) and `content` (data) already resolved
 * @param {{ providerAgentId: bigint|string, owner: string, settleAsset?: string, now?: number }} ctx
 */
export function buildListing(a, { providerAgentId, owner, settleAsset = CNY_ASSET, now = Date.now() }) {
  const offer = OFFERS.find(o => o.id === a.offer);
  if (!offer) throw new Error(`unknown offer "${a.offer}"; use one of ${OFFER_IDS.join(", ")}`);
  const billing = a.billing ? offer.billing.find(b => b.unit === a.billing) : offer.billing[0];
  if (!billing) throw new Error(`${offer.id} cannot be billed per ${a.billing}; allowed: ${offer.billing.map(b => b.unit).join(", ")}`);
  const name = String(a.name ?? "").trim().slice(0, 80), nameEn = String(a.name_en ?? "").trim().slice(0, 80);
  if (!name || !nameEn) throw new Error("both the Chinese and the English name are required, because buyers can switch language");
  for (const [field, text, lang] of [["description", a.description, "Chinese"], ["descriptionEn", a.description_en, "English"]]) {
    const n = String(text ?? "").trim().length, max = DESCRIPTION_LIMITS[field];
    if (n > max) throw new Error(`the ${lang} description has ${n} characters; keep it within ${max}: one or two sentences on what the buyer gets`);
  }
  const { description, descriptionEn } = listingDescriptions(a.description, a.description_en);
  const price = toUnits(a.price, "price"), stake = toUnits(a.stake ?? 1, "stake");
  if (price <= 0n) throw new Error("the price must be above 0");

  const weights = offer.weights ? String(offer.kind === "cloud" ? a.model_id ?? a.weights_sha256 ?? "" : a.weights_sha256 ?? "").trim().toLowerCase() : null;
  if (offer.kind === "cloud" && !isBytes32(weights)) throw new Error("model_id is required: the 0x id the model cloud gave the upload. The owner uploads the model file on the New listing page (open_page new_listing, Model → hosted by the platform); that page shows the id.");
  if (offer.weights && !isBytes32(weights)) throw new Error("weights_sha256 is required: the SHA-256 of the model's weights file, as 0x and 64 hex characters. The owner can compute it without uploading the file, with \"Hash a file\" on the New listing page (open_page new_listing).");

  let custom, fingerprint, preview = "", proof = null, deliverable = null, defaultUnits = 1, files = {};
  if (offer.kind === "agent") {
    const pack = canonicalPack(a.pack ?? {});
    const problems = validatePack(pack);
    if (problems.length) throw new Error(`the skill pack is not valid: ${problems.join("; ")}`);
    defaultUnits = a.step_budget ?? 8;
    if (!Number.isInteger(defaultUnits) || defaultUnits < 1 || defaultUnits > 40) throw new Error("the step budget must be between 1 and 40");
    custom = { kind: "agent", pack, defaultUnits };
    fingerprint = packFingerprint(pack);
    preview = pack.instructions;
    files = { references: pack.references.map(f => f.name), scripts: pack.scripts.map(f => f.name) };
  } else if (offer.kind === "text") {
    const content = String(a.content ?? "");
    if (!content.trim()) throw new Error("the data pack is empty: pass its text as content, or the name of an attached text file as content_file");
    if (content.length > 20_000) throw new Error(`a data pack is limited to 20,000 characters (this one has ${content.length})`);
    custom = { kind: "text", content };
    fingerprint = sha256Hex(content);
    preview = content;
  } else if (offer.kind === "weights") {
    if (!isHttp(a.download_url)) throw new Error("download_url is required: where a paying buyer downloads the weights, starting with http(s)://");
    const content = weightsLicense({ download: a.download_url, sha256: weights, terms: a.license_terms });
    custom = { kind: "weights", content };
    fingerprint = weights;
    deliverable = sha256Hex(content);
    preview = String(a.license_terms ?? "");
  } else if (offer.kind === "cloud") {
    if (billing.unit === "verified-rep") {
      defaultUnits = a.default_units ?? 20;
      if (!Number.isInteger(defaultUnits) || defaultUnits < 1 || defaultUnits > 500) throw new Error("the default number of actions a buyer escrows must be between 1 and 500");
    }
    custom = { kind: "cloud", modelId: weights, defaultUnits };
    fingerprint = weights;
  } else if (offer.kind === "node") {
    const nodeId = String(a.node_id ?? "").trim().toLowerCase();
    if (!isAccountId(nodeId)) throw new Error("node_id is required: the al_… node ID the owner's computer prints when the compute node starts (see compute_node)");
    if (!offer.weights) {
      defaultUnits = a.default_minutes ?? 2;
      if (!Number.isInteger(defaultUnits) || defaultUnits < 1 || defaultUnits > 120) throw new Error("the default minutes must be between 1 and 120");
    }
    custom = { kind: "node", nodeId, ...(offer.env && { env: offer.env }), defaultUnits };
    fingerprint = weights ?? sha256Hex(JSON.stringify({ node: nodeId, kind: "sandbox", ...(offer.env === "bare" && { env: "bare" }) }));
    proof = { kind: "node", nodeId };
  } else {
    if (!isHttp(a.endpoint_url)) throw new Error("endpoint_url is required: the owner's server, starting with http(s)://");
    const url = String(a.endpoint_url).trim();
    const spec = String(a.spec ?? "").trim();
    if (!weights && !spec) throw new Error("spec is required: one line saying exactly what is offered. Its SHA-256 becomes the listing fingerprint, so it cannot quietly change later.");
    custom = { kind: "endpoint", url, protocol: offer.protocol, ...(offer.protocol === "openai" && a.model_name && { model: String(a.model_name).trim().slice(0, 120) }) };
    fingerprint = weights ?? sha256Hex(spec);
    proof = { kind: "endpoint", url };
    preview = spec;
  }

  const prefix = offer.kind === "agent" ? "agent" : offer.asset.toLowerCase();
  const catalogId = `${prefix}-${slug(nameEn) || "listing"}-${sha256Hex(`${nameEn}:${now}`).slice(2, 8)}`;
  return {
    offer, billing, custom,
    params: {
      catalogId, offer: offer.id, kind: offer.kind, name, nameEn, description, descriptionEn,
      owner, providerAgentId: String(providerAgentId), assetType: offer.asset, pricingModel: billing.pricing, unit: billing.unit,
      async: offer.kind === "node" || offer.id === "compute-server" || offer.id === "physical-device",
      fingerprint, settleAsset: settleAsset || CNY_ASSET, price: price.toString(), stake: stake.toString(),
      priceText: amountText(a.price, "price"), stakeText: amountText(a.stake ?? 1, "stake"),
      callbackURI: `custom://${catalogId}`, contentPreview: preview.slice(0, 280), ...files,
      ...((offer.kind === "agent" || (offer.kind === "node" && !offer.weights) || (offer.kind === "cloud" && billing.unit === "verified-rep")) && { defaultUnits }),
      ...(offer.kind === "agent" && { stepBudget: defaultUnits }),
      ...(proof && { proof }), ...(deliverable && { deliverable }),
      ...(offer.kind === "endpoint" && { acceptsToken: true }),
    },
  };
}
