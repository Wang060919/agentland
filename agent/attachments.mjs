// Files the owner attaches to a message. The model sees their names and reads or uses them through tools
// (read_attachment, look_at_image, run_code, organize_skill, buy, publish_listing), so a large file never has to
// fit in the prompt. The chat log keeps only names and sizes. The content is kept with the conversation: in memory,
// and in the conversation's own workspace on this machine when there is one (agent/workspace.mjs), so it is still
// there after a restart and goes when the conversation is deleted.
import path from "node:path";

export const ATTACH_LIMITS = { files: 300, messageBytes: 12_000_000, fileBytes: 12_000_000, keptBytes: 9_000_000, readChars: 8_000 };

/** A relative path with nothing in it that could climb out of a folder or confuse a listing. */
const cleanPath = p => String(p ?? "").replace(/\\/g, "/").replace(/[\u0000-\u001f\u007f]/g, "").split("/").filter(s => s && s !== "." && s !== "..").join("/").slice(0, 200);
const tooLarge = message => Object.assign(new Error(message), { code: 413 });

export const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
/** The image type of a file by its name, or null: only the formats every vision model and browser takes. */
export const imageType = name => IMAGE_TYPES[String(name).split(".").pop().toLowerCase()] ?? null;
/** A real picture of that type, by its first bytes: a renamed file is not shown or sent as an image. */
function looksLike(mime, buf) {
  if (mime === "image/png") return buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === "image/jpeg") return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === "image/gif") return buf.subarray(0, 4).toString("latin1") === "GIF8";
  if (mime === "image/webp") return buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP";
  return false;
}

/**
 * Check what the browser sent: [{ path, text } | { path, base64 } | { path, binary: true, bytes }].
 *   text      a file that is valid UTF-8
 *   zip       an archive (organize_skill can unpack it)
 *   image     PNG / JPEG / GIF / WebP whose bytes say so
 *   document  any other file with its content (a PDF, a spreadsheet, …): run_code can open it
 *   binary    a name and a size only (older pages); nothing can use its content
 * @returns {{ path: string, kind: "text"|"zip"|"image"|"document"|"binary", bytes: number, text?: string, base64?: string, mime?: string }[]}
 */
export function parseAttachments(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("files must be a list");
  if (raw.length > ATTACH_LIMITS.files) throw tooLarge(`at most ${ATTACH_LIMITS.files} files at a time`);
  const out = new Map();
  let total = 0;
  for (const f of raw) {
    const p = cleanPath(f?.path);
    if (!p) throw new Error("a file has no name");
    let file;
    if (typeof f.text === "string") file = { path: p, kind: "text", text: f.text, bytes: Buffer.byteLength(f.text) };
    else if (typeof f.base64 === "string") {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(f.base64)) throw new Error(`${p} is not valid base64`);
      const bytes = Buffer.byteLength(f.base64, "base64");
      if (bytes > ATTACH_LIMITS.fileBytes) throw tooLarge(`${p} is larger than ${ATTACH_LIMITS.fileBytes / 1e6} MB`);
      const mime = imageType(p);
      const kind = /\.zip$/i.test(p) ? "zip" : mime && looksLike(mime, Buffer.from(f.base64.slice(0, 24), "base64")) ? "image" : "document";
      file = { path: p, kind, base64: f.base64, bytes, ...(kind === "image" && { mime }) };
    } else file = { path: p, kind: "binary", bytes: Math.max(0, Math.min(1e12, Number(f.bytes) || 0)) };
    if (file.kind !== "binary") total += file.bytes;
    if (total > ATTACH_LIMITS.messageBytes) throw tooLarge(`attachments are limited to about ${ATTACH_LIMITS.messageBytes / 1e6} MB per message`);
    out.set(p, file);
  }
  return [...out.values()];
}

/**
 * Add to a conversation's files. Sending a file again replaces it. Past the memory limit the oldest content goes
 * first: a file that is also on disk (`disk`, in the conversation's workspace) keeps its entry and is read from
 * there when needed; one that is not is dropped.
 */
export function keepAttachments(store, files) {
  for (const f of files) { store.delete(f.path); store.set(f.path, f); }
  const held = f => (typeof f.text === "string" || typeof f.base64 === "string" ? f.bytes : 0);
  const size = () => [...store.values()].reduce((n, f) => n + held(f), 0);
  while (store.size > ATTACH_LIMITS.files) store.delete(store.keys().next().value);
  for (const f of [...store.values()]) {
    if (size() <= ATTACH_LIMITS.keptBytes || store.size <= 1) break;
    if (!held(f) || f === [...store.values()].at(-1)) continue; // the newest stays as it is
    if (f.disk) { delete f.text; delete f.base64; } else store.delete(f.path);
  }
}

/** The file with its content: from memory, or read back from the workspace. */
export function withContent(f, readDisk = null) {
  if (typeof f.text === "string" || typeof f.base64 === "string" || !f.disk || !readDisk) return f;
  const buf = readDisk(f.disk);
  return f.kind === "text" ? { ...f, text: buf.toString("utf8") } : { ...f, base64: buf.toString("base64") };
}

/** Find one by its path, or by its file name when that is unambiguous. */
export function findAttachment(store, name) {
  const wanted = cleanPath(name);
  if (store.has(wanted)) return store.get(wanted);
  const same = [...store.values()].filter(f => path.posix.basename(f.path) === path.posix.basename(wanted));
  if (same.length === 1) return same[0];
  if (same.length > 1) throw new Error(`several attached files are called "${wanted}": ${same.map(f => f.path).join(", ")}`);
  throw new Error(store.size ? `no attached file "${wanted}"; attached: ${[...store.keys()].slice(0, 20).join(", ")}` : "nothing is attached in this conversation; ask the owner to attach the file (the paperclip next to the message box, or drop it on the chat)");
}

/** A text file's content, or an error that says why there is none. `readDisk` reads a file kept on disk (a Buffer). */
export function attachmentText(store, name, readDisk = null) {
  const f = withContent(findAttachment(store, name), readDisk);
  if (f.kind === "zip") throw new Error(`${f.path} is an archive: use organize_skill on it, or run_code to unpack it in the workspace (uploads/${f.path})`);
  if (f.kind === "image") throw new Error(`${f.path} is an image: use look_at_image to see what it shows`);
  if (f.kind === "document") throw new Error(`${f.path} is not a text file. It is in the workspace as uploads/${f.path}: use run_code to open it (pypdf for a PDF, openpyxl or pandas for a spreadsheet, python-docx for Word)`);
  if (f.kind === "binary") throw new Error(`${f.path} is not a text file, and only its name reached the agent, so its content cannot be read`);
  if (typeof f.text !== "string") throw new Error(`${f.path} is no longer available; ask the owner to attach it again`);
  return f;
}

const size = n => (n < 1024 ? `${n} B` : n < 1e6 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1e6).toFixed(1)} MB`);
/** One line for the model about what just arrived. */
export const describeAttachments = files => files.slice(0, 30).map(f => `${f.path} (${f.kind}, ${size(f.bytes)})`).join("; ") + (files.length > 30 ? `; and ${files.length - 30} more` : "");
/** The shape the gateway's skill intake takes: it reads text and zips; anything else by name and size. */
export const toUpload = f => (f.kind === "text" ? { path: f.path, text: f.text } : f.kind === "zip" ? { path: f.path, base64: f.base64 } : { path: f.path, binary: true, bytes: f.bytes });
