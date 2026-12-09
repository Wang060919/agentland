// Buyer files for a hosted agent or a compute job. The workspace only stores text the agent can read
// (about 200 KB for a hosted agent). A resume arrives as Word or PDF, often larger than that, so this
// turns .doc / .docx / .pdf into plain text and, when the text itself is still too long, squeezes
// whitespace and keeps the longest prefix that fits. The original bytes are not kept.
import path from "node:path";
import { inflateRawSync } from "node:zlib";

export const JOB_FILE_LIMITS = { maxFiles: 8, rawBytes: 8_000_000, textBytes: 200_000 };
const say = (zh, en) => `${zh} / ${en}`;
const fail = (zh, en) => { throw new Error(say(zh, en)); };

/** Cut a UTF-8 string so its bytes stay within `maxBytes` without splitting a character. */
function cutUtf8(text, maxBytes) {
  const buf = Buffer.from(text);
  if (buf.length <= maxBytes) return text;
  let n = maxBytes;
  while (n > 0 && (buf[n] & 0xc0) === 0x80) n--;
  return buf.subarray(0, n).toString("utf8");
}

/**
 * Make `text` fit in `maxBytes`. Redundant blank lines go first. What still does not fit is cut
 * on a line boundary, with a note that the rest was left out.
 */
export function compressText(text, maxBytes) {
  const raw = String(text ?? "").replace(/\u0000/g, "");
  if (Buffer.byteLength(raw) <= maxBytes) return raw;
  let t = raw.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (Buffer.byteLength(t) <= maxBytes) return t;
  const note = "\n\n[内容过长，压缩后仍超出 Agent 可读上限，后面的部分没有放入 / still over the limit after compression; the rest was left out]";
  const budget = maxBytes - Buffer.byteLength(note);
  if (budget <= 0) return cutUtf8(note, maxBytes);
  const lines = t.split("\n");
  let out = "";
  for (const line of lines) {
    const next = out ? `${out}\n${line}` : line;
    if (Buffer.byteLength(next) > budget) break;
    out = next;
  }
  if (!out) out = cutUtf8(t, budget);
  return `${out}${note}`;
}

function tidy(text) {
  return String(text ?? "").replace(/\u0000/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function decodeXml(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

/** Paragraphs and table cells of a WordprocessingML part, in reading order. */
function docxXmlText(xml) {
  const re = /<w:tab\/>|<w:br\/>|<w:cr\/>|<\/w:p>|<\/w:tr>|<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g;
  let out = "";
  for (const m of xml.matchAll(re)) {
    if (m[1] !== undefined) out += decodeXml(m[1]);
    else if (m[0] === "<w:tab/>") out += "\t";
    else out += "\n";
  }
  return tidy(out);
}

/** Stored and deflate entries whose names `accept` returns true. Images and the rest are never inflated. */
function readZipEntries(buf, accept) {
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) throw new Error("not a zip");
  const tailAt = Math.max(0, buf.length - 22 - 65_535);
  let eocd = -1;
  for (let i = buf.length - 22; i >= tailAt; i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not a zip");
  const count = buf.readUInt16LE(eocd + 10), dirSize = buf.readUInt32LE(eocd + 12), dirAt = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || dirAt === 0xffffffff || dirSize === 0xffffffff) throw new Error("zip64");
  if (dirAt + dirSize > buf.length) throw new Error("corrupt zip");
  const dir = buf.subarray(dirAt, dirAt + dirSize);
  const out = [];
  let at = 0;
  for (let n = 0; n < count && n < 4000; n++) {
    if (at + 46 > dir.length || dir.readUInt32LE(at) !== 0x02014b50) break;
    const flags = dir.readUInt16LE(at + 8), method = dir.readUInt16LE(at + 10), packed = dir.readUInt32LE(at + 20);
    const nameLen = dir.readUInt16LE(at + 28), extraLen = dir.readUInt16LE(at + 30), commentLen = dir.readUInt16LE(at + 32);
    const local = dir.readUInt32LE(at + 42);
    const name = dir.subarray(at + 46, at + 46 + nameLen).toString("utf8").replace(/\\/g, "/");
    at += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/") || !accept(name) || flags & 1 || (method !== 0 && method !== 8) || packed > 8_000_000) continue;
    if (local + 30 > buf.length) continue;
    const head = buf.subarray(local, local + 30);
    if (head.readUInt32LE(0) !== 0x04034b50) continue;
    const start = local + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    const raw = buf.subarray(start, start + packed);
    try {
      out.push({ name, bytes: method === 0 ? Buffer.from(raw) : inflateRawSync(raw, { maxOutputLength: 8_000_000 }) });
    } catch { /* a part that will not inflate is skipped; the document text may still be in another part */ }
  }
  return out;
}

const DOCX_PART = /^word\/(document|footnotes|endnotes|header\d+|footer\d+)\.xml$/i;

function extractDocx(buf) {
  const entries = readZipEntries(buf, n => DOCX_PART.test(n));
  entries.sort((a, b) => (a.name.toLowerCase().endsWith("document.xml") ? 0 : 1) - (b.name.toLowerCase().endsWith("document.xml") ? 0 : 1) || a.name.localeCompare(b.name));
  return tidy(entries.map(e => docxXmlText(e.bytes.toString("utf8"))).filter(Boolean).join("\n\n"));
}

/** Word 97-2003 keeps the body as UTF-16LE. Pull those runs out and drop font names and OLE labels. */
function extractDoc(buf) {
  if (buf.length < 8 || buf.readUInt32LE(0) !== 0xe011cfd0) return "";
  const ok = c => c === 0x09 || c === 0x20 || (c >= 0x21 && c <= 0x7e) || (c >= 0x00c0 && c <= 0x024f) || (c >= 0x3000 && c <= 0x303f) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xff00 && c <= 0xff60);
  const parts = [];
  let run = [];
  const flush = nl => {
    if (run.length >= 2) {
      let s = "";
      for (let i = 0; i < run.length; i += 8192) s += String.fromCharCode(...run.slice(i, i + 8192));
      parts.push(s);
    }
    run = [];
    if (nl) parts.push("\n");
  };
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const c = buf.readUInt16LE(i);
    if (c === 0x0d || c === 0x0a || c === 0x0b || c === 0x07) { flush(true); continue; }
    if (c === 0xa0) { run.push(0x20); continue; }
    if (ok(c)) run.push(c);
    else if (run.length) flush(false);
  }
  flush(false);
  const junk = /^(normal|default paragraph font|times new roman|calibri|cambria|calibri light|arial|宋体|黑体|微软雅黑|等线|heading \d|toc \d|hyperlink|root entry|worddocument|summaryinformation|documentsummaryinformation|compobj|\d+table)$/i;
  return tidy(parts.join("").split(/\n/).map(s => s.trim()).filter(s => s && !junk.test(s)).join("\n"));
}

function pdfLength(dict, latin) {
  const indirect = /\/Length\s+(\d+)\s+\d+\s+R/.exec(dict);
  if (indirect) {
    const hit = new RegExp(`(?:^|\\D)${indirect[1]}\\s+\\d+\\s+obj\\s+(\\d+)`).exec(latin);
    return hit ? Number(hit[1]) : null;
  }
  const direct = /\/Length\s+(\d+)/.exec(dict);
  return direct ? Number(direct[1]) : null;
}

function parsePdfObjects(buf) {
  const latin = buf.toString("latin1");
  const objs = new Map();
  const header = /(\d+)\s+\d+\s+obj/g;
  let m, guard = 0;
  while ((m = header.exec(latin)) && guard++ < 4000) {
    const id = Number(m[1]), p = m.index + m[0].length;
    const endobj = latin.indexOf("endobj", p);
    if (endobj < 0) break;
    const streamAt = latin.indexOf("stream", p);
    if (streamAt >= 0 && streamAt < endobj) {
      const dict = latin.slice(p, streamAt);
      let dataStart = streamAt + 6;
      if (latin[dataStart] === "\r") dataStart++;
      if (latin[dataStart] === "\n") dataStart++;
      const len = pdfLength(dict, latin);
      if (len != null && dataStart + len <= buf.length) {
        objs.set(id, { dict, data: buf.subarray(dataStart, dataStart + len) });
        header.lastIndex = dataStart + len;
        continue;
      }
    }
    objs.set(id, { dict: latin.slice(p, endobj), data: null });
    header.lastIndex = endobj + 6;
  }
  return objs;
}

function decodedStream(obj) {
  if (!obj?.data) return "";
  const filters = [...obj.dict.matchAll(/\/(FlateDecode|ASCIIHexDecode|ASCII85Decode|LZWDecode|RunLengthDecode)/g)].map(m => m[1]);
  if (filters.length === 1 && filters[0] === "FlateDecode") {
    try { return inflateRawSync(obj.data, { maxOutputLength: 8_000_000 }).toString("latin1"); }
    catch { return ""; }
  }
  if (filters.length > 0) return "";
  return obj.data.toString("latin1");
}

function decodeDest(hex) {
  const h = hex.length % 2 ? `0${hex}` : hex;
  if (h.length <= 4) {
    const cp = parseInt(h, 16);
    return Number.isFinite(cp) ? String.fromCodePoint(cp) : "";
  }
  let s = "";
  for (let i = 0; i < h.length; i += 4) {
    const cp = parseInt(h.slice(i, i + 4), 16);
    if (Number.isFinite(cp)) s += String.fromCharCode(cp);
  }
  return s;
}

function parseCMap(text) {
  const map = new Map();
  const put = (src, dest) => map.set(src.toUpperCase(), decodeDest(dest));
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) put(m[1], m[2]);
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const start = parseInt(m[1], 16), end = parseInt(m[2], 16), width = m[1].length, destWidth = m[3].length;
      let dest = parseInt(m[3], 16);
      for (let n = start; n <= end && n - start < 8000; n++, dest++) put(n.toString(16).padStart(width, "0"), dest.toString(16).padStart(destWidth, "0"));
    }
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([\s\S]*?)\]/g)) {
      const dests = [...m[3].matchAll(/<([0-9A-Fa-f]+)>/g)].map(x => x[1]);
      const start = parseInt(m[1], 16), width = m[1].length;
      dests.forEach((d, i) => put((start + i).toString(16).padStart(width, "0"), d));
    }
  }
  return map;
}

function fontMaps(objs) {
  const cmapOf = new Map();
  for (const [id, obj] of objs) {
    const ref = /\/ToUnicode\s+(\d+)\s+\d+\s+R/.exec(obj.dict);
    if (!ref) continue;
    const cmap = parseCMap(decodedStream(objs.get(Number(ref[1]))));
    if (cmap.size) cmapOf.set(id, cmap);
  }
  const byContent = new Map();
  for (const obj of objs.values()) {
    const contents = /\/Contents\s+(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(obj.dict);
    const fontBlock = /\/Font\s*<<([\s\S]*?)>>/.exec(obj.dict);
    if (!contents || !fontBlock) continue;
    const fonts = {};
    for (const m of fontBlock[1].matchAll(/\/([^\s/[\]<>]+)\s+(\d+)\s+\d+\s+R/g)) {
      const cmap = cmapOf.get(Number(m[2]));
      if (cmap) fonts[m[1]] = cmap;
    }
    for (const m of contents[1].matchAll(/(\d+)\s+\d+\s+R/g)) byContent.set(Number(m[1]), fonts);
  }
  return byContent;
}

function* pdfTokens(s) {
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\n" || c === "\r" || c === "\t" || c === "\f" || c === "\0") { i++; continue; }
    if (c === "%") { while (i < s.length && s[i] !== "\n") i++; continue; }
    if (c === "{" || c === "}" || c === ">") { i++; continue; }
    if (c === "(") {
      i++;
      const bytes = [];
      let depth = 1;
      while (i < s.length && depth > 0) {
        const ch = s.charCodeAt(i);
        if (ch === 0x5c) {
          const n = s[i + 1];
          if (n === "n") { bytes.push(0x0a); i += 2; continue; }
          if (n === "r") { bytes.push(0x0d); i += 2; continue; }
          if (n === "t") { bytes.push(0x09); i += 2; continue; }
          if (n === "(" || n === ")" || n === "\\") { bytes.push(n.charCodeAt(0)); i += 2; continue; }
          if (n === "\n" || n === "\r") { i += 2; if (n === "\r" && s[i] === "\n") i++; continue; }
          if (n && /[0-7]/.test(n)) {
            let o = n, k = i + 2;
            while (o.length < 3 && k < s.length && /[0-7]/.test(s[k])) o += s[k++];
            bytes.push(parseInt(o, 8) & 0xff);
            i = k;
            continue;
          }
          if (n) bytes.push(n.charCodeAt(0));
          i += n ? 2 : 1;
          continue;
        }
        if (ch === 0x28) { depth++; bytes.push(ch); i++; continue; }
        if (ch === 0x29) { depth--; if (depth === 0) { i++; break; } bytes.push(ch); i++; continue; }
        bytes.push(ch);
        i++;
      }
      yield { t: "str", bytes: Buffer.from(bytes) };
      continue;
    }
    if (c === "<") {
      if (s[i + 1] === "<") { i += 2; yield { t: "op", v: "<<" }; continue; }
      i++;
      let h = "";
      while (i < s.length && s[i] !== ">") { if (!/\s/.test(s[i])) h += s[i]; i++; }
      i++;
      const clean = h.replace(/[^0-9A-Fa-f]/g, "");
      yield { t: "str", bytes: Buffer.from(clean.length % 2 ? `0${clean}` : clean, "hex") };
      continue;
    }
    if (c === ">" && s[i + 1] === ">") { i += 2; yield { t: "op", v: ">>" }; continue; }
    if (c === "[") { i++; yield { t: "op", v: "[" }; continue; }
    if (c === "]") { i++; yield { t: "op", v: "]" }; continue; }
    if (c === "/") {
      i++;
      let n = "";
      while (i < s.length && !/[\s<>[\](){}/%]/.test(s[i])) n += s[i++];
      yield { t: "name", v: n };
      continue;
    }
    let n = "";
    while (i < s.length && !/[\s<>[\](){}/%]/.test(s[i])) n += s[i++];
    if (/^-?\d/.test(n)) yield { t: "num", v: Number(n) };
    else if (n) yield { t: "op", v: n };
  }
}

function decodeShow(bytes, cmap) {
  if (cmap && cmap.size) {
    let width = 4;
    for (const key of cmap.keys()) { width = key.length; break; }
    const hex = bytes.toString("hex").toUpperCase();
    let out = "";
    for (let i = 0; i + width <= hex.length; i += width) {
      const hit = cmap.get(hex.slice(i, i + width));
      if (hit) out += hit;
    }
    if (out) return out;
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let s = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) s += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    return s;
  }
  const utf8 = bytes.toString("utf8");
  return Buffer.from(utf8, "utf8").equals(bytes) ? utf8 : bytes.toString("latin1");
}

function showText(content, fonts) {
  let font = null, lastName = "", out = "", array = false;
  const nums = [];
  let pending = [];
  const emit = () => {
    if (!pending.length) return;
    out += pending.map(b => (typeof b === "string" ? b : decodeShow(b, fonts?.[font]))).join("");
    pending = [];
  };
  for (const tok of pdfTokens(content)) {
    if (tok.t === "op" && tok.v === "[") { array = true; pending = []; continue; }
    if (tok.t === "op" && tok.v === "]") { array = false; continue; }
    if (tok.t === "str") { pending.push(tok.bytes); continue; }
    if (tok.t === "num") {
      if (array && tok.v < -80) pending.push(" ");
      else if (!array) { nums.push(tok.v); if (nums.length > 4) nums.shift(); }
      continue;
    }
    if (tok.t === "name") { lastName = tok.v; if (!array) pending = []; continue; }
    if (tok.t === "op" && tok.v === "Tf") { font = lastName; nums.length = 0; pending = []; continue; }
    if (tok.t === "op" && (tok.v === "Tj" || tok.v === "TJ" || tok.v === "'" || tok.v === '"')) {
      if (tok.v === "'") out += "\n";
      emit();
      continue;
    }
    if (tok.t === "op" && tok.v === "T*") { emit(); out += "\n"; continue; }
    if (tok.t === "op" && (tok.v === "Td" || tok.v === "TD")) {
      emit();
      if ((nums.at(-1) ?? 0) < 0) out += "\n";
      nums.length = 0;
      continue;
    }
    if (tok.t === "op" && !array) pending = [];
  }
  return out;
}

function extractPdf(buf) {
  if (!buf.subarray(0, Math.min(buf.length, 1024)).includes("%PDF-")) return "";
  const objs = parsePdfObjects(buf);
  const fontsByContent = fontMaps(objs);
  let text = "";
  const seen = new Set();
  for (const [id, fonts] of fontsByContent) {
    const body = decodedStream(objs.get(id));
    if (!body) continue;
    seen.add(id);
    text += `${showText(body, fonts)}\n`;
  }
  if (!tidy(text)) {
    for (const [id, obj] of objs) {
      if (seen.has(id)) continue;
      const body = decodedStream(obj);
      if (!body || /beginbfchar|beginbfrange/.test(body) || !/\bTj\b|\bTJ\b/.test(body)) continue;
      text += `${showText(body, {})}\n`;
    }
  }
  return tidy(text);
}

function looksUtf8(buf) {
  const text = buf.toString("utf8");
  return !text.includes("\0") && Buffer.from(text, "utf8").equals(buf);
}

function classify(name, buf) {
  const ext = path.extname(name).toLowerCase();
  const zip = buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50;
  const ole = buf.length >= 8 && buf.readUInt32LE(0) === 0xe011cfd0;
  const pdf = buf.subarray(0, Math.min(buf.length, 1024)).includes("%PDF-");
  if (pdf) return "pdf";
  if (ole && ext !== ".docx") return "doc";
  if (zip && (ext === ".docx" || ext === ".doc")) return "docx";
  if (zip) {
    try { if (readZipEntries(buf, n => n.toLowerCase() === "word/document.xml").length) return "docx"; } catch { /* not a document */ }
  }
  if (ext === ".doc" || ext === ".docx" || ext === ".pdf") return "bad";
  if (looksUtf8(buf)) return "text";
  return "bad";
}

function safeName(name) {
  const base = path.basename(String(name ?? "").replace(/\\/g, "/")).replace(/[^A-Za-z0-9._一-鿿-]/g, "_").replace(/^\.+/, "");
  return (base || "file").slice(0, 80);
}

function uniqueName(name, taken) {
  if (!taken.has(name)) { taken.add(name); return name; }
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length).slice(0, 64) || "file";
  for (let i = 2; i < 100; i++) {
    const n = `${stem}_${i}${ext}`;
    if (!taken.has(n)) { taken.add(n); return n; }
  }
  fail("文件重名太多", "too many files with the same name");
}

function asTextName(name, extracted) {
  const safe = safeName(name);
  if (!extracted) return safe;
  const ext = path.extname(safe);
  const stem = (ext ? safe.slice(0, -ext.length) : safe).slice(0, 70) || "file";
  return `${stem}.txt`;
}

/**
 * Files the buyer attached, as text the workspace can store.
 * @returns {{ name: string, text: string, from?: string }[]}
 * `from` is the original file name when this text was extracted from Word or PDF.
 */
export function prepareJobFiles(files, opts = {}) {
  if (files == null) return [];
  if (!Array.isArray(files)) fail("files 必须是列表", "files must be a list");
  const limits = { ...JOB_FILE_LIMITS, ...opts };
  if (files.length > limits.maxFiles) fail(`最多 ${limits.maxFiles} 个文件`, `at most ${limits.maxFiles} files`);
  const taken = new Set();
  const out = [];
  let total = 0;
  for (const f of files) {
    const original = path.basename(String(f?.name ?? "").replace(/\\/g, "/")).replace(/[\u0000-\u001f]/g, "").slice(0, 180);
    if (!original || original.startsWith(".")) continue;
    let buf;
    if (typeof f?.text === "string" && typeof f?.base64 !== "string") buf = Buffer.from(f.text);
    else if (typeof f?.base64 === "string") {
      const b64 = f.base64.replace(/\s/g, "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) fail(`「${original}」不是合法的文件内容`, `"${original}" is not valid file content`);
      if (Buffer.byteLength(b64, "base64") > limits.rawBytes) fail(`「${original}」超过 8 MB`, `"${original}" is over 8 MB`);
      buf = Buffer.from(b64, "base64");
    } else fail(`「${original}」没有内容`, `"${original}" has no content`);
    if (buf.length > limits.rawBytes) fail(`「${original}」超过 8 MB`, `"${original}" is over 8 MB`);
    total += buf.length;
    if (total > limits.rawBytes) fail("文件合计超过 8 MB", "the files are over 8 MB in total");
    const kind = typeof f?.text === "string" && typeof f?.base64 !== "string" && !/^\.(doc|docx|pdf)$/i.test(path.extname(original)) ? "text" : classify(original, buf);
    if (kind === "bad") fail(`无法读取「${original}」：只支持文本、Word（.doc、.docx）和 PDF`, `cannot read "${original}": only text, Word (.doc, .docx) and PDF`);
    const extracted = kind === "doc" || kind === "docx" || kind === "pdf";
    const body = kind === "docx" ? extractDocx(buf) : kind === "doc" ? extractDoc(buf) : kind === "pdf" ? extractPdf(buf) : buf.toString("utf8");
    if (extracted && !tidy(body)) fail(`没有从「${original}」里抽出正文。扫描件图片没有文字层，需要换成可选中文字的 Word 或 PDF`, `no text found in "${original}". A scanned image has no text layer; export a Word or PDF whose text can be selected`);
    const name = uniqueName(asTextName(original, extracted), taken);
    const from = extracted ? original : (typeof f?.from === "string" ? f.from.replace(/[\u0000-\u001f]/g, "").slice(0, 180) : "");
    out.push({ name, text: compressText(body, limits.textBytes), ...(from && { from }) });
  }
  return out;
}
