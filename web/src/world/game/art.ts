// Which picture stands for what (web/public/art, made by web/art/): in one place, so the map and the HUD agree.
// Pure: no Phaser, no DOM.

import { SKILL_ART, artUrl, botArt, pickBy } from "../../shell/lib/faces";
export { artUrl, botArt };

const FAMILY = ["skill", "model", "compute", "data", "physical"] as const;

/** A shop in a room of its own is drawn larger the more it has sold: three sizes. */
export const shopTier = (settled: number) => (settled >= 5 ? 3 : settled >= 1 ? 2 : 1);
/** A shop's counter: one look per kind of capability, in a room of its own and at a booth in the hall alike. */
export const shopArt = (assetType: number) => `o_booth_${FAMILY[assetType] ?? FAMILY[0]}`;
/** An agent's desk, in the office its owner gave it. */
export const deskArt = (agentId: string) => `o_desk_${(pickBy(agentId) % 3) + 1}`;
export const HEROES = 8;
export const heroArt = (hero: number) => `hero_${Math.min(HEROES, Math.max(1, Math.round(hero) || 1))}`;
/** How an agent looks: the hosted one, the platform's auditor, anybody else by number. */
export const agentArt = (id: string, hosted: string, auditor: string) => (id === hosted ? "dotti" : id === auditor ? "auditor" : botArt(id));

/** One carpet per kind of capability: the floor of its area in the hall, of a shop's own room, and the dot before the area's name beside the floor. */
export const CARPET = [0xbfe0d2, 0xdacef2, 0xf6d9b8, 0xc6d9f3, 0xf4cbc5];
/** The floors of the hall's other corners, and of the rug in its middle. */
export const AREA_TINT: Record<string, number> = { lounge: 0xcde5e2, leasing: 0xeadfc4, meeting: 0xe2ded3, hall: 0xf4e8d2 };
/** The dot before an agent's name, on the floor and in the list beside it: free, at work, at a shop. */
export const STATUS_DOT = [0x5fcf8e, 0xf2b24c, 0x74a9ff];
/** A colour as a page writes it. */
export const css = (n: number) => `#${n.toString(16).padStart(6, "0")}`;

/** How large a counter or a desk is drawn at most (world units). `tier` 0 is a booth in the hall; 1–3 a room of its own. */
export function fitOf(art: string, tier = 0): { w: number; h: number } {
  if (art.startsWith("o_desk")) return { w: 136, h: 112 };
  return tier === 0 ? { w: 104, h: 96 } : { w: 128 + tier * 14, h: 106 + tier * 8 };
}

/** What land costs, as a colour: from the floor price (cool, 0) to next to the centre (hot, 1). The map and the HUD tint with it. */
export function heatColor(t: number) {
  const stops = [[0x4b, 0x8f, 0xa8], [0xd1, 0xa5, 0x3d], [0xc2, 0x41, 0x2d]], k = Math.min(1, Math.max(0, t)) * 2, i = Math.min(1, Math.floor(k)), f = k - i;
  const [a, b] = [stops[i], stops[i + 1]];
  return (Math.round(a[0] + (b[0] - a[0]) * f) << 16) | (Math.round(a[1] + (b[1] - a[1]) * f) << 8) | Math.round(a[2] + (b[2] - a[2]) * f);
}
export const cssColor = (n: number) => `#${n.toString(16).padStart(6, "0")}`;

const each = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`);
/** Every picture the scene loads. */
export const SCENE_ART = [
  ...FAMILY.map(f => `o_booth_${f}`), "o_booth_skill_2", "o_booth_skill_3", ...SKILL_ART.map(id => `o_skill_${id}`), ...each("o_desk_", 3),
  "o_vault", "o_board", "o_audit", "o_lounge", "o_leasing", ...each("o_plant_", 2), "o_sofa", "o_bookshelf", "o_cooler", "o_meeting",
  "flag", "sign_sale", "crate", "signpost",
  "tree_oak", "tree_pine", "tree_cherry", "tree_autumn", "tree_birch", ...each("bush_", 2), ...each("flowers_", 2), ...each("rock_", 2), "stump", "mushrooms", "pond", "haystack",
  "windmill", "lighthouse", "ruins", "giant_tree", "camp", "obelisk",
  ...each("bot_", 8), "auditor", "dotti", ...each("hero_", HEROES),
  "grass", "forest", "meadow", "paving", "dirt", "water", "sand",
];
