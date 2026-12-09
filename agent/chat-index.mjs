// The owner's conversations, like the list down the side of any chat app: which there are, what each is called and
// when it was last used. Kept in chat/index.json next to the conversations themselves (chat/<id>.json). A
// conversation saved before there was a list (the single "owner" one) is found and named after its first message.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

export const TITLE_MAX = 60;
const SCHEMA = "agentland-chat-index/v1";

/** A title from what the owner first said: its first line, trimmed. */
export function titleFrom(text) {
  const line = String(text ?? "").split("\n").map(s => s.trim()).find(Boolean) ?? "";
  return line.length > 30 ? `${line.slice(0, 30)}…` : line;
}
const cleanTitle = t => String(t ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);

/** A new conversation id: time first, so they sort, then a random part. */
export const newConversationId = () => `c-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

/**
 * @param {string|null} chatDir   null keeps the list in memory only (tests)
 */
export function createChatIndex(chatDir, { now = () => Date.now() } = {}) {
  const file = chatDir ? path.join(chatDir, "index.json") : null;
  const entries = new Map(); // id → { id, title, named, createdAt, updatedAt }

  if (file && existsSync(file)) {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8"));
      if (saved?.schema === SCHEMA) for (const e of saved.conversations ?? []) if (e?.id) entries.set(e.id, { id: e.id, title: cleanTitle(e.title), named: !!e.named, createdAt: Number(e.createdAt) || 0, updatedAt: Number(e.updatedAt) || 0 });
    } catch { /* rebuilt from the conversations below */ }
  }
  // conversations that are on disk but not listed: the one from before there was a list, or a list that was lost
  if (chatDir && existsSync(chatDir)) {
    let added = false;
    for (const name of readdirSync(chatDir)) {
      const m = name.match(/^([A-Za-z0-9_-]{1,64})\.json$/);
      if (!m || name === "index.json" || entries.has(m[1])) continue;
      let title = "", at = 0;
      try {
        const saved = JSON.parse(readFileSync(path.join(chatDir, name), "utf8"));
        title = titleFrom(saved?.events?.find(e => e.type === "user")?.text);
        at = statSync(path.join(chatDir, name)).mtimeMs;
      } catch { continue; }
      entries.set(m[1], { id: m[1], title, named: false, createdAt: at, updatedAt: at });
      added = true;
    }
    if (added) save();
  }

  function save() {
    if (!file) return;
    try {
      mkdirSync(chatDir, { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ schema: SCHEMA, conversations: [...entries.values()] })}\n`);
      renameSync(tmp, file);
    } catch { /* the list still works in memory */ }
  }

  return {
    /** Newest first. */
    list: () => [...entries.values()].sort((a, b) => b.updatedAt - a.updatedAt),
    get: id => entries.get(id) ?? null,
    has: id => entries.has(id),
    /** Start an empty conversation. */
    create(id) {
      const at = now();
      entries.set(id, { id, title: "", named: false, createdAt: at, updatedAt: at });
      save();
      return entries.get(id);
    },
    /** The owner said something: the conversation moves to the top, and takes its first words as its title. */
    touch(id, text) {
      const at = now();
      const e = entries.get(id) ?? { id, title: "", named: false, createdAt: at, updatedAt: at };
      e.updatedAt = at;
      if (!e.title && !e.named) e.title = titleFrom(text);
      entries.set(id, e);
      save();
      return e;
    },
    rename(id, title) {
      const e = entries.get(id);
      if (!e) return null;
      e.title = cleanTitle(title);
      e.named = !!e.title; // an empty name goes back to the first words
      save();
      return e;
    },
    remove(id) { const had = entries.delete(id); if (had) save(); return had; },
  };
}
