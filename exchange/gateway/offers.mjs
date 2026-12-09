// What can be sold, how it is delivered, and how it may be billed.
//
// One table, read by everyone who creates or accepts a listing: the seller's form (web), the gateway
// (register) and the owner's agent (publish_listing). The category is always one of the contract's five
// asset types, because the rest of the system keys on it: the market filter, the districts of the town,
// and — with money at stake — the categories an owner allows in a budget mandate. A compute listing
// filed as physical AI cannot be bought by an agent that is only allowed to buy compute.
//
//   kind      how the gateway serves it (custom.kind of a registered listing)
//   protocol  for kind "endpoint": the API the seller's own server speaks
//   weights   the ledger fingerprint is the SHA-256 of the model's weights file, however the model is
//             sold — so inference, a node's API and the download of one model can be recognised as the same
//   jobs      for kind "node": the jobs a buyer may send. Without this, a cheap per-call model listing
//             would also sell minutes of compute on the same machine.
//   env       for a computer sold by the minute, what the buyer gets in it: "bare" — a clean, isolated
//             environment that runs the buyer's own code — or "agent" — the same environment with coding
//             agents in it (Codex, Claude Code, opencode, the built-in loop) that the buyer hands a task to.
//   cloud     kind "cloud": the seller uploaded the model and the platform's model cloud (cloud/) runs it.
//             Its fingerprint is the SHA-256 the cloud computed from the upload, not the seller's word.
//   billing   the only sensible ways to charge, default first. `pricing` is the ledger pricing model.
//
// No imports: this file is bundled into the web app as is.

const STEP = { unit: "step", pricing: "PerCall" };
const CALL = { unit: "call", pricing: "PerCall" };
const MINUTE = { unit: "minute", pricing: "PerMinute" };
const ONCE = { unit: "license", pricing: "License" };
const QUERY = { unit: "query", pricing: "PerCall" };
const ACTION = { unit: "verified-rep", pricing: "PerCall" };

export const OFFERS = [
  { id: "skill-hosted", asset: "Skill", kind: "agent", billing: [STEP] },
  { id: "model-cloud", asset: "Model", kind: "cloud", weights: true, billing: [CALL, ACTION] },
  { id: "model-server", asset: "Model", kind: "endpoint", protocol: "openai", weights: true, billing: [CALL] },
  { id: "model-node", asset: "Model", kind: "node", weights: true, jobs: ["chat"], billing: [CALL] },
  { id: "model-weights", asset: "Model", kind: "weights", weights: true, billing: [ONCE] },
  { id: "compute-bare", asset: "Compute", kind: "node", env: "bare", jobs: ["run"], billing: [MINUTE] },
  { id: "compute-node", asset: "Compute", kind: "node", env: "agent", jobs: ["run", "agent"], billing: [MINUTE] },
  { id: "compute-server", asset: "Compute", kind: "endpoint", protocol: "json", billing: [MINUTE, CALL] },
  { id: "data-pack", asset: "Data", kind: "text", billing: [ONCE] },
  { id: "data-api", asset: "Data", kind: "endpoint", protocol: "json", billing: [QUERY] },
  { id: "physical-device", asset: "Physical", kind: "endpoint", protocol: "json", billing: [ACTION, MINUTE, CALL] },
];

export const offersFor = asset => OFFERS.filter(o => o.asset === asset);

/**
 * The offer a listing is, or null when its category, delivery and billing do not belong together.
 * `unit` may be omitted: the offer's first billing option with that ledger pricing model is used.
 * @returns {{ offer: object, billing: { unit: string, pricing: string } } | null}
 */
export function findOffer({ asset, pricing, kind, protocol = null, unit = null, env = null }) {
  for (const offer of OFFERS) {
    if (offer.asset !== asset || offer.kind !== kind || (offer.protocol && offer.protocol !== protocol)) continue;
    // a computer registered before environments existed took both kinds of job: that is the "agent" one
    if (offer.env && offer.env !== (env ?? "agent")) continue;
    const billing = offer.billing.find(b => b.pricing === pricing && (!unit || b.unit === unit));
    if (billing) return { offer, billing };
  }
  return null;
}

/** The jobs a buyer may send to a node-backed listing of this category (and, for a computer, this environment). */
export const nodeJobsFor = (asset, env = null) => OFFERS.find(o => o.kind === "node" && o.asset === asset && (!o.env || o.env === (env ?? "agent")))?.jobs ?? [];

/** The jobs a registered listing takes: from the offer it was registered as. */
export const listingJobs = (listing, asset) => OFFERS.find(o => o.id === listing?.offer)?.jobs ?? nodeJobsFor(asset, listing?.custom?.env);

/** The environments a computer can be sold as. */
export const ENVIRONMENTS = ["bare", "agent"];

/**
 * The deliverable of a weights licence: exactly this text goes to a paid order. Its hash is committed in the
 * listing's ledger metadata (`deliverable`), while the fingerprint is the hash of the weights themselves.
 */
export const weightsLicense = ({ download, sha256, terms = "" }) =>
  JSON.stringify({ kind: "model-weights-license", download: String(download).trim(), sha256: String(sha256).trim().toLowerCase(), terms: String(terms).trim() }, null, 2);

/** Parse and check a weights licence; null when it is not one. */
export function parseWeightsLicense(content) {
  try {
    const l = JSON.parse(content);
    if (l?.kind !== "model-weights-license" || !/^0x[0-9a-fA-F]{64}$/.test(String(l.sha256))) return null;
    const url = new URL(String(l.download));
    if (!/^https?:$/.test(url.protocol) || String(l.download).length > 500) return null;
    return { download: String(l.download), sha256: String(l.sha256).toLowerCase(), terms: String(l.terms ?? "") };
  } catch { return null; }
}
