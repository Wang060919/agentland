// How long the description buyers see on a listing may be, and how it is shortened when it has to be. The gateway,
// the skill intake and the agent's listing draft all use this, and the seller's form has the same numbers as its input
// limits (web/src/market/components/SellForm.tsx), so a description is never cut in one place and not in another.
//
// Chinese says in about half the characters what English needs, so the English description gets twice the room: a
// seller (or their agent) who fills the Chinese one to the limit can still say the same thing in English.

export const DESCRIPTION_LIMITS = { description: 400, descriptionEn: 800 };

/**
 * `text` trimmed, and if it is longer than `max` characters, cut back to whole sentences when that keeps at least half
 * of it, else at the last space or comma with "…" after it: never in the middle of a word.
 */
export function clipText(text, max) {
  const s = String(text ?? "").trim();
  if (s.length <= max) return s;
  let sentence = 0, pause = 0;
  for (const m of s.matchAll(/[。！？!?]|\.(?=\s)/g)) { if (m.index >= max) break; sentence = m.index + 1; }
  if (sentence >= max / 2) return s.slice(0, sentence);
  for (const m of s.matchAll(/[\s，、；：,;:]/g)) { if (m.index >= max) break; pause = m.index; }
  let head = s.slice(0, pause >= max / 2 ? pause : max - 1).replace(/[\s，、；：,;:]+$/, "");
  if (/[\ud800-\udbff]$/.test(head)) head = head.slice(0, -1); // half of an emoji
  return `${head}…`;
}

/** The two descriptions a listing keeps, each within its limit; when only one language is given it stands for both. */
export function listingDescriptions(description, descriptionEn) {
  const zh = String(description ?? "").trim(), en = String(descriptionEn ?? "").trim();
  return { description: clipText(zh || en, DESCRIPTION_LIMITS.description), descriptionEn: clipText(en || zh, DESCRIPTION_LIMITS.descriptionEn) };
}
