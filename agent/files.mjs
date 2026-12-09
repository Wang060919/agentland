// One way to a conversation's files, whether or not its computer is running.
//
// The workspace is a folder on this machine (agent/workspace.mjs) and, while the conversation's computer runs, that
// computer's disk (agent/computer.mjs). A program running there can swap a folder for a symbolic link between any
// two steps of ours, and a link followed on this machine leads to this machine's files. So:
//
//   a file's content   is opened here in a way the system itself refuses links (workspace.mjs, openBeneath);
//                      a path that goes through a link is read inside the computer instead, where it can only
//                      lead to the computer's own files
//   the tree           (listing, making, moving, removing, writing a new file, searching) is done inside the
//                      computer while it runs, and here, by path, only while nothing runs in the workspace
import path from "node:path";
import { imageType } from "./attachments.mjs";

export const FILE_LIMITS = { read: 20_000_000, search: 2_000_000 };
const cleanRel = p => String(p ?? "").replace(/\\/g, "/").split("/").filter(s => s && s !== "." && s !== "..").join("/");
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A file pattern as a regular expression: ** any folders, * within one name, ? one character, {a,b} either. */
export function globToRegExp(glob) {
  const g = String(glob ?? "").replace(/^\.?\//, "");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*" && g[i + 1] === "*") { i++; if (g[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*"; }
    else if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else if (ch === "{" && g.indexOf("}", i) > i) { const end = g.indexOf("}", i); re += `(?:${g.slice(i + 1, end).split(",").map(escapeRe).join("|")})`; i = end; }
    else re += escapeRe(ch);
  }
  // a pattern with no folder in it matches the name wherever the file is (as ripgrep's -g does)
  return new RegExp(`^${g.includes("/") ? "" : "(?:.*/)?"}${re}$`);
}

/**
 * @param {object} p
 * @param {object} p.workspaces       agent/workspace.mjs
 * @param {object|null} [p.computers] agent/computer.mjs; null where the agent has no computer
 */
export function createFiles({ workspaces, computers = null }) {
  /** Do `inComputer` while code can be running in the workspace; else `onHost`, which must not wait for anything. */
  async function tree(id, inComputer, onHost) {
    if (computers) await computers.settled;
    for (;;) {
      if (computers?.live(id)) return inComputer();
      if (workspaces.busy(id)) { await workspaces.quiet(id); continue; }
      return onHost();
    }
  }
  const box = (id, request, input) => computers.files(id, request, input);
  const canWake = async () => !!computers && (await computers.available()).ok;
  const inside = async id => { if (!computers) return false; await computers.settled; return computers.live(id); };

  async function read(id, rel, { max = FILE_LIMITS.read } = {}) {
    try { return workspaces.read(id, rel, max); }
    catch (error) {
      if (!error.link || !(await inside(id))) throw error;
      const r = await box(id, { op: "read", path: rel, length: max + 1 });
      if (r.size > max) throw Object.assign(new Error(`${cleanRel(rel)} is larger than ${Math.round(max / 1e6)} MB`), { code: "EFBIG" });
      return Buffer.from(r.d, "base64");
    }
  }

  /** Searching without the computer: every text file of the workspace, read here. Enough for a small project. */
  function searchHere(id, { pattern, dir = "", glob = "", ignoreCase = false, fixed = false, limit = 100 }) {
    let re;
    try { re = new RegExp(fixed ? escapeRe(pattern) : pattern, ignoreCase ? "i" : ""); } catch (error) { throw new Error(`that is not a regular expression: ${error.message}`); }
    const under = cleanRel(dir), only = glob ? globToRegExp(glob) : null;
    const matches = [], files = new Set();
    let total = 0;
    for (const f of workspaces.list(id)) {
      if (under && f.path !== under && !f.path.startsWith(`${under}/`)) continue;
      if (only && !only.test(f.path)) continue;
      if (f.bytes > FILE_LIMITS.search) continue;
      let buf;
      try { buf = workspaces.read(id, f.path, FILE_LIMITS.search); } catch { continue; }
      if (buf.includes(0)) continue;
      buf.toString("utf8").split(/\r?\n/).forEach((text, i) => {
        if (!re.test(text)) return;
        total++; files.add(f.path);
        if (total <= limit) matches.push({ path: f.path, line: i + 1, text: text.length > 300 ? `${text.slice(0, 300)}…` : text });
      });
    }
    return { matches, total, files: files.size, ...(total > limit && { more: total - limit }) };
  }

  return {
    /** One folder: [{ name, type: "dir"|"file"|"link"|"other", bytes, mtime }], folders first. */
    list: (id, dir = "") => tree(id, async () => (await box(id, { op: "list", dir })).entries, () => workspaces.entries(id, dir)),
    /** { path, type, bytes, mtime } or null. */
    async stat(id, rel) {
      try { return workspaces.stat(id, rel); }
      catch (error) { if (error.link && await inside(id)) return (await box(id, { op: "stat", path: rel })).stat; throw error; }
    },
    /** A whole file. Throws EFBIG beyond `max`, ENOENT, EISDIR. */
    read,
    /** Part of a file: { buf, size, mtime }. */
    async readPart(id, rel, { offset = 0, length = 1_000_000 } = {}) {
      try { return workspaces.readPart(id, rel, { offset, length }); }
      catch (error) {
        if (!error.link || !(await inside(id))) throw error;
        const r = await box(id, { op: "read", path: rel, offset, length });
        return { buf: Buffer.from(r.d, "base64"), size: r.size, mtime: r.mtime };
      }
    },
    /** Write a file, making its folders: { path, bytes, created }. */
    write: (id, rel, data) => tree(id, () => box(id, { op: "write", path: rel }, Buffer.isBuffer(data) ? data : Buffer.from(String(data))), () => workspaces.write(id, rel, data)),
    mkdir: (id, rel) => tree(id, () => box(id, { op: "mkdir", path: rel }), () => workspaces.makeDirs(id, rel)),
    /** Remove a file or a folder with what is in it: { path, type }. */
    remove: (id, rel) => tree(id, () => box(id, { op: "remove", path: rel }), () => workspaces.removePath(id, rel)),
    /** Rename or move; nothing is overwritten: { from, path }. */
    move: (id, from, to) => tree(id, () => box(id, { op: "move", from, to }), () => workspaces.movePath(id, from, to)),
    /** Files written since a command's mark (computer.exec's result) or a time: { files: [{ path, bytes, image? }], more }. */
    changed: (id, { mark = null, since = 0, limit = 60 } = {}) => tree(id,
      () => box(id, { op: "changed", mark, since, limit }),
      () => {
        // the computer went to sleep since the command: its mark is still in the workspace, and says since when
        let from = since;
        if (mark) { const st = workspaces.stat(id, mark); if (!st) return { files: [], more: 0 }; from = st.mtime; try { workspaces.removePath(id, mark); } catch { /* left */ } }
        const all = workspaces.changedSince(id, from, limit + 1);
        return { files: all.slice(0, limit), more: Math.max(0, all.length - limit) };
      }),
    /** Files by a pattern such as src/**\/*.ts, changed last first: { files: string[], more }. */
    async glob(id, { pattern = "", dir = "", limit = 200 } = {}) {
      if (await canWake()) return box(id, { op: "glob", pattern, dir, limit });
      await workspaces.quiet(id);
      const under = cleanRel(dir), re = pattern ? globToRegExp(pattern) : null;
      const all = workspaces.list(id).map(f => f.path).filter(p => (!under || p.startsWith(`${under}/`)) && (!re || re.test(under ? p.slice(under.length + 1) : p)));
      return { files: all.slice(0, limit), more: Math.max(0, all.length - limit) };
    },
    /** Lines matching a regular expression: { matches: [{ path, line, text, context? }], total, files, more? }. */
    async search(id, options) {
      if (await canWake()) return box(id, { op: "search", ...options });
      await workspaces.quiet(id);
      return searchHere(id, options);
    },
    /** Keep what the owner attached (workspace.saveUploads), also while the computer runs. */
    saveUploads: (id, list) => tree(id, async () => {
      const out = [];
      for (const f of list) {
        if (typeof f.text !== "string" && typeof f.base64 !== "string") { out.push(f); continue; }
        const r = await box(id, { op: "write", path: `uploads/${cleanRel(f.path)}` }, typeof f.text === "string" ? Buffer.from(f.text) : Buffer.from(f.base64, "base64"));
        out.push({ ...f, disk: r.path });
      }
      return out;
    }, () => workspaces.saveUploads(id, list)),
    /** The flat list of the workspace's files, newest first (for the chat's file strip). */
    recent: (id, limit = 200) => tree(id, async () => (await box(id, { op: "changed", since: 0, limit })).files, () => workspaces.list(id).slice(0, limit).map(({ mtime, ...f }) => f)),
    isImage: rel => !!imageType(rel),
    base: rel => path.posix.basename(cleanRel(rel)),
  };
}
