// What every agent of one service shares when it hosts many (agent/tenants.mjs): the model processes and the
// cloud computers. Each costs the platform memory and money while it runs, so there are only so many on the
// whole site at once, however many agents there are.
//
//   models     AGENT_LIVE_MAX (default 6) conversations hold a model process at the same time. Starting one
//              more first lets the idle ones used longest ago go (their logs stay: the next message starts a
//              new process, agent/brain.mjs); when every one is in the middle of a turn, the new message waits
//              for nothing and is answered "busy" (models_busy)
//   computers  AGENT_COMPUTERS_MAX (default 3) computers run at the same time, and each owner has one at a time.
//              Starting one more first puts to sleep the owner's other computer, then the one unused longest
//              anywhere; one that somebody is using (a command running, a terminal or the browser's picture
//              open) is never put to sleep for it, and when all are in use the start is refused (computers_busy)
//
// A refusal says so in both languages and how long to wait, and changes nothing.

const word = v => String(v ?? "").trim().split(/\s/)[0];
/** A whole number setting from .env, or `fallback` when it is not one in [min, max]. */
export function wholeSetting(env, name, fallback, { min = 1, max = 1000, log = console.warn } = {}) {
  const raw = word(env?.[name]);
  if (!raw) return fallback;
  const n = Number(raw);
  if (Number.isInteger(n) && n >= min && n <= max) return n;
  log(`[agents] ${name}="${raw}" is not a whole number from ${min} to ${max}, so ${fallback} is used`);
  return fallback;
}

/** What is said when there is no room: an Error with `code`, `status`, both languages and how long to wait. */
export function busyError(code, zh, en, retryAfter) {
  return Object.assign(new Error(en), { code, status: 503, zh, en, retryAfter });
}
export const BUSY_TEXT = {
  models: n => ({
    zh: `Agent 们现在都在忙（全站同时最多 ${n} 个对话在想事情），过半分钟再发一次`,
    en: `The agents are all busy right now (at most ${n} conversations thinking at once on this site). Send it again in half a minute.`,
  }),
  computers: n => ({
    zh: `云端电脑都在用（全站同时最多 ${n} 台），过一会儿再试`,
    en: `All cloud computers are in use (at most ${n} at a time on this site). Try again in a little while.`,
  }),
  yours: () => ({
    zh: "你已经有一台云端电脑在用（每人同时一台）：等那边的命令跑完，或者关掉那边的终端和浏览器画面再试",
    en: "You already have a cloud computer in use (one at a time per person). Wait for its command to finish, or close its terminal and browser view, and try again.",
  }),
};

/**
 * Model processes across every agent's brain.
 * A member is { live(): [{ usedAt, idle, pause() }] }: the conversations that hold a process now.
 */
export function createModelPool({ max = 6 } = {}) {
  const members = new Set();
  const all = () => [...members].flatMap(m => m.live());
  return {
    max,
    join(member) { members.add(member); return () => members.delete(member); },
    /** Room for one more process, made by letting idle ones go. False when there is none. */
    room() {
      let live = all();
      if (live.length < max) return true;
      for (const s of live.filter(s => s.idle).sort((a, b) => a.usedAt - b.usedAt)) {
        s.pause();
        live = all();
        if (live.length < max) return true;
      }
      return false;
    },
    count: () => all().length,
    busy: () => { const t = BUSY_TEXT.models(max); return busyError("models_busy", t.zh, t.en, 30); },
  };
}

/**
 * Cloud computers across every agent.
 * A member is { owner(): string, running(): [{ id, usedAt, inUse, starting }], stop(id): Promise }.
 */
export function createComputerPool({ max = 3, perOwner = 1, log = () => {} } = {}) {
  const members = new Set();
  const others = (member, keep) => [...members].flatMap(m => m.running().filter(c => !(m === member && c.id === keep)).map(c => ({ ...c, member: m, owner: m.owner() })));
  const free = c => !c.inUse && !c.starting;
  return {
    max, perOwner,
    join(member) { members.add(member); return () => members.delete(member); },
    /**
     * Make room for `member`'s computer `id`, which is about to start. Throws a busy error (and stops nothing)
     * when there is no room to make.
     */
    async admit(member, id) {
      let running = others(member, id);
      const owner = member.owner();
      const mine = running.filter(c => c.owner === owner);
      const sleep = [];
      // the owner's own first: one computer at a time each
      const mineToGo = mine.length - (perOwner - 1);
      if (mineToGo > 0) {
        const can = mine.filter(free).sort((a, b) => a.usedAt - b.usedAt);
        if (can.length < mineToGo) { const t = BUSY_TEXT.yours(); throw busyError("computer_in_use", t.zh, t.en, 60); }
        sleep.push(...can.slice(0, mineToGo));
      }
      running = running.filter(c => !sleep.includes(c));
      const anyToGo = running.length - (max - 1);
      if (anyToGo > 0) {
        const can = running.filter(free).sort((a, b) => a.usedAt - b.usedAt);
        if (can.length < anyToGo) { const t = BUSY_TEXT.computers(max); throw busyError("computers_busy", t.zh, t.en, 60); }
        sleep.push(...can.slice(0, anyToGo));
      }
      // each stop lets go of its computer at once, before it waits for Docker: an admission that comes next counts it gone
      await Promise.all(sleep.map(c => { log(`[computers] ${c.id} goes to sleep to make room`); return c.member.stop(c.id).catch(() => {}); }));
    },
    count: () => [...members].reduce((n, m) => n + m.running().length, 0),
  };
}
