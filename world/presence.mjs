// Who is walking the world right now, and where (docs/GAME.md §2). The page of everybody who is signed in says
// where its person stands every couple of seconds; whoever stops saying so is gone a few seconds later. Kept in
// memory only: where people stood yesterday is nobody's business.
// And which agents are at work, on what kind of thing: their own services say so (createWorkBoard, further down).

/** The world ends at ring 64; nobody stands further out than this (world units, web/src/world/game/plan.ts). */
const EDGE = 26_000;
const SAY_MS = 8_000;

/** What somebody says over their head: one line, no control characters, at most 80 characters. */
export function cleanSay(text) {
  const line = [...String(text ?? "").replace(/\s+/g, " ").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").replace(/ {2,}/g, " ").trim()].slice(0, 80).join("");
  return line || null;
}

export function createPresence({ now = () => Date.now(), staleMs = 12_000, max = 400 } = {}) {
  const people = new Map(); // account id → { id, name, hero, x, y, say, sayUntil, at }
  const sweep = () => { for (const [id, p] of people) if (now() - p.at > staleMs) people.delete(id); };
  return {
    /** One person's place, as their page reports it. Returns false when it is not a place in the world. */
    put(user, { x, y, say } = {}) {
      const px = Number(x), py = Number(y);
      if (!Number.isFinite(px) || !Number.isFinite(py) || Math.abs(px) > EDGE || Math.abs(py) > EDGE) return false;
      sweep();
      const before = people.get(user.id);
      if (!before && people.size >= max) return true; // a full world still lets them walk: others just do not see them
      const line = say === undefined ? null : cleanSay(say);
      people.set(user.id, {
        id: user.id, name: user.name, hero: user.hero, x: Math.round(px), y: Math.round(py),
        say: line ?? (before && before.sayUntil > now() ? before.say : null),
        sayUntil: line ? now() + SAY_MS : before?.sayUntil ?? 0,
        at: now(),
      });
      return true;
    },
    drop(id) { people.delete(id); },
    /** Everybody here, without `except` (the person asking). */
    list(except = null) {
      sweep();
      const out = [];
      for (const p of people.values()) if (p.id !== except) out.push({ id: p.id, name: p.name, hero: p.hero, x: p.x, y: p.y, say: p.sayUntil > now() ? p.say : null });
      return out;
    },
    get size() { sweep(); return people.size; },
  };
}

/** The kinds of work an agent is shown doing: a keyboard, a prompt, a test tube, a globe, a page … (agent/coding.mjs names them). */
export const WORK_KINDS = ["code", "terminal", "test", "browse", "doc", "preview", "plan", "helper"];
/** How far an agent service's clock may be from the world's: a word older or newer than this is not taken. */
export const REPORT_SLACK_MS = 90_000;

/**
 * Which agents are working right now, and on what kind of thing. An agent's own service says so every few seconds
 * while it works (service.mjs checks that it may speak for the agent); an agent that stops being heard of is
 * taken down a little later. Only the kind is kept: never a file's name, a command or an address.
 *
 * Every word carries the moment it was said, by the agent service's clock, and only a newer word than the last
 * is taken. The last one is remembered for as long as it could still pass for fresh (`keepMs`: twice the slack the
 * clocks are given), so a word somebody overheard cannot be said again to light the workshop up once more.
 */
export function createWorkBoard({ now = () => Date.now(), staleMs = 20_000, keepMs = 2 * REPORT_SLACK_MS, max = 2000 } = {}) {
  const agents = new Map(); // agent id → { id, doing, since, at, stamp }
  const shown = a => !!a.doing && now() - a.at <= staleMs;
  const sweep = () => { const keep = Math.max(staleMs, keepMs); for (const [id, a] of agents) if (now() - a.at > keep) agents.delete(id); };
  return {
    /** What one agent is doing (`doing` null: nothing any more), as told at `stamp`. False for a word no newer than the last one heard. */
    put(id, doing, stamp) {
      sweep();
      const before = agents.get(id);
      if (before && stamp <= before.stamp) return false;
      if (!before && agents.size >= max) return true; // a full board: the agent works on, unseen
      const same = before && shown(before) && before.doing === doing;
      agents.set(id, { id, doing: doing || null, since: same ? before.since : now(), at: now(), stamp });
      return true;
    },
    /** The agents at work: { id, doing, since }. */
    list() {
      sweep();
      const out = [];
      for (const a of agents.values()) if (shown(a)) out.push({ id: a.id, doing: a.doing, since: a.since });
      return out;
    },
    get size() { sweep(); let n = 0; for (const a of agents.values()) if (shown(a)) n += 1; return n; },
  };
}
