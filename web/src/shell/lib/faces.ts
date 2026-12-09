// The pictures that stand for agents (web/public/art, made by web/art/): shared, so the chat, the exchange and the
// world show an agent the same way.

/** A number from an id of any length: the same picture for the same id, everywhere. */
export function pickBy(id: string) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h;
}
/** One of the eight robots: the look of an agent whose owner has not given it one. */
export const botArt = (agentId: string) => `bot_${(pickBy(agentId) % 8) + 1}`;
export const artUrl = (key: string) => `/art/${key}.webp`;

const FAMILY = ["skill", "model", "compute", "data", "physical"] as const;
/** Skills that have a booth of their own, drawn to say what they do (web/art/manifest.mjs, o_skill_<catalog id>). */
export const SKILL_ART = ["skill-forge", "heytea-poster", "mood-poem", "inkwork-drawing", "fitness-supervision-v1", "english-learning-v1", "resume-checkup", "echo", "agent-meeting-notes-to-action-list-f7a9c2"] as const;
const SKILL_BOOTHS = ["o_booth_skill", "o_booth_skill_2", "o_booth_skill_3"] as const;
const SKILL_SET = new Set<string>(SKILL_ART);
/** The family of a kind of capability: the chain's number (0–4) or the catalog's name ("Skill" …). */
const familyOf = (assetType: number | string | undefined) =>
  typeof assetType === "number" ? FAMILY[assetType] ?? FAMILY[0] : (assetType?.toLowerCase() as (typeof FAMILY)[number]) ?? FAMILY[0];
/** The booth that stands for a listing, in the office and on the exchange alike: a skill drawn for it if there is one;
 *  any other skill one of three skill booths (the same one for the same listing); everything else its kind's booth. */
export function listingArt(catalogId: string | undefined, assetType: number | string | undefined) {
  const family = FAMILY.includes(familyOf(assetType)) ? familyOf(assetType) : FAMILY[0];
  if (family !== "skill") return `o_booth_${family}`;
  if (catalogId && SKILL_SET.has(catalogId)) return `o_skill_${catalogId}`;
  return catalogId ? SKILL_BOOTHS[pickBy(catalogId) % SKILL_BOOTHS.length] : SKILL_BOOTHS[0];
}
