// ZIP for model packages: read the directory, pull out one small file, unpack the whole thing — and build
// one, for `npm run cloud:pack` and the tests. A package comes from a stranger, so nothing in it is trusted:
//   · names are plain relative paths: no absolute paths, no "..", no backslashes, no NUL, no drive letters
//   · no symlinks, no encryption; only stored (0) and deflate (8)
//   · sizes are counted while bytes are written (a declared size can lie) and the CRC is checked
//   · the number of entries, each entry and the total are capped
// ZIP64 is read, because weights are often larger than 4 GB. The writer only makes plain (non-ZIP64) archives.
import { closeSync, createReadStream, createWriteStream, fstatSync, mkdirSync, openSync, readSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createInflateRaw, inflateRawSync } from "node:zlib";

export const ZIP_LIMITS = { entries: 20_000, directoryBytes: 32_000_000, totalBytes: 64_000_000_000, smallFileBytes: 1_000_000 };

const readAt = (fd, pos, len) => { const b = Buffer.alloc(len); const n = readSync(fd, b, 0, len, pos); return b.subarray(0, n); };
const big = v => { if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("zip size out of range"); return Number(v); };

/** A safe relative name, or throws. Directories keep their trailing slash. */
export function safeEntryName(raw) {
  const name = String(raw);
  if (!name || name.length > 400 || name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name)) throw new Error(`unsafe file name in the archive: ${JSON.stringify(name.slice(0, 80))}`);
  const parts = name.replace(/\/$/, "").split("/");
  if (parts.some(p => p === ".." || p === "." || p === "")) throw new Error(`unsafe file name in the archive: ${JSON.stringify(name.slice(0, 80))}`);
  return name;
}

/**
 * The central directory.
 * @returns {Array<{ name, dir, method, size, compressed, crc, offset }>}
 */
export function listZip(file) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const tailLen = Math.min(size, 65_557);
    const tail = readAt(fd, size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error("not a zip archive");
    let count = tail.readUInt16LE(eocd + 10), dirSize = tail.readUInt32LE(eocd + 12), dirAt = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff) {
      const loc = eocd - 20; // the ZIP64 locator sits right before the classic record
      if (loc < 0 || tail.readUInt32LE(loc) !== 0x07064b50) throw new Error("corrupt zip64 locator");
      const record = readAt(fd, big(tail.readBigUInt64LE(loc + 8)), 56);
      if (record.length < 56 || record.readUInt32LE(0) !== 0x06064b50) throw new Error("corrupt zip64 directory record");
      count = big(record.readBigUInt64LE(32)); dirSize = big(record.readBigUInt64LE(40)); dirAt = big(record.readBigUInt64LE(48));
    }
    if (count > ZIP_LIMITS.entries) throw new Error(`more than ${ZIP_LIMITS.entries} files in the archive`);
    if (dirSize > ZIP_LIMITS.directoryBytes || dirAt + dirSize > size) throw new Error("corrupt zip directory");
    const dir = readAt(fd, dirAt, dirSize);
    const entries = [], seen = new Set();
    for (let at = 0, i = 0; i < count; i++) {
      if (at + 46 > dir.length || dir.readUInt32LE(at) !== 0x02014b50) throw new Error("corrupt zip directory");
      const madeBy = dir.readUInt16LE(at + 4) >> 8, flags = dir.readUInt16LE(at + 8), method = dir.readUInt16LE(at + 10), crc = dir.readUInt32LE(at + 16);
      let compressed = dir.readUInt32LE(at + 20), plain = dir.readUInt32LE(at + 24);
      const nameLen = dir.readUInt16LE(at + 28), extraLen = dir.readUInt16LE(at + 30), commentLen = dir.readUInt16LE(at + 32);
      const attrs = dir.readUInt32LE(at + 38);
      let offset = dir.readUInt32LE(at + 42);
      if (at + 46 + nameLen + extraLen > dir.length) throw new Error("corrupt zip directory");
      const rawName = dir.subarray(at + 46, at + 46 + nameLen);
      const extra = dir.subarray(at + 46 + nameLen, at + 46 + nameLen + extraLen);
      at += 46 + nameLen + extraLen + commentLen;
      // ZIP64 extra field: the fields that overflowed, in this order
      for (let e = 0; e + 4 <= extra.length;) {
        const id = extra.readUInt16LE(e), len = extra.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let p = e + 4;
          if (plain === 0xffffffff) { plain = big(extra.readBigUInt64LE(p)); p += 8; }
          if (compressed === 0xffffffff) { compressed = big(extra.readBigUInt64LE(p)); p += 8; }
          if (offset === 0xffffffff) { offset = big(extra.readBigUInt64LE(p)); p += 8; }
        }
        e += 4 + len;
      }
      const name = safeEntryName(rawName.toString("utf8")); // macOS and most tools write UTF-8, flagged or not
      if (/(^|\/)__MACOSX\//.test(name) || /(^|\/)\.DS_Store$/.test(name)) continue; // Finder's leftovers are not part of a package
      if (flags & 0x1) throw new Error(`${name}: encrypted archives are not supported`);
      if (madeBy === 3 && ((attrs >>> 16) & 0o170000) === 0o120000) throw new Error(`${name}: symbolic links are not allowed in a package`);
      const isDir = name.endsWith("/");
      if (!isDir && method !== 0 && method !== 8) throw new Error(`${name}: compression method ${method} is not supported (use stored or deflate)`);
      const key = name.replace(/\/$/, "").toLowerCase();
      if (seen.has(key)) throw new Error(`${name}: the archive names this file twice`);
      seen.add(key);
      entries.push({ name, dir: isDir, method, size: plain, compressed, crc, offset });
    }
    const total = entries.reduce((n, e) => n + e.size, 0);
    if (total > ZIP_LIMITS.totalBytes) throw new Error("the archive unpacks to more than the limit");
    return entries;
  } finally { closeSync(fd); }
}

/** Where an entry's bytes start: after its local header, whose name and extra lengths may differ from the directory's. */
function dataStart(fd, entry) {
  const head = readAt(fd, entry.offset, 30);
  if (head.length < 30 || head.readUInt32LE(0) !== 0x04034b50) throw new Error(`${entry.name}: corrupt zip entry`);
  return entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
}

/** One small file (a manifest), read into memory. */
export function readZipFile(file, entry, limit = ZIP_LIMITS.smallFileBytes) {
  if (entry.size > limit) throw new Error(`${entry.name} is larger than ${limit} bytes`);
  const fd = openSync(file, "r");
  try {
    const raw = readAt(fd, dataStart(fd, entry), entry.compressed);
    const bytes = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: limit });
    if (bytes.length !== entry.size || crc32(bytes) !== entry.crc) throw new Error(`${entry.name}: damaged (size or checksum does not match)`);
    return bytes;
  } finally { closeSync(fd); }
}

/** Counts bytes and the CRC on the way through, and stops at the declared size. */
function checked(entry) {
  let seen = 0, crc = 0;
  return new Transform({
    transform(chunk, _enc, done) {
      seen += chunk.length;
      if (seen > entry.size) return done(new Error(`${entry.name}: more data than declared`));
      crc = crc32(chunk, crc);
      done(null, chunk);
    },
    flush(done) { done(seen !== entry.size || crc !== entry.crc ? new Error(`${entry.name}: damaged (size or checksum does not match)`) : null); },
  });
}

/**
 * Unpack every entry under `dest` (which must not exist yet). Files are created exclusively, so nothing that
 * was already there is overwritten. Returns the list of files written.
 */
export async function extractZip(file, dest, entries = listZip(file)) {
  mkdirSync(dest, { recursive: false });
  const root = path.resolve(dest);
  const fd = openSync(file, "r");
  let starts;
  try { starts = entries.filter(e => !e.dir).map(e => dataStart(fd, e)); } finally { closeSync(fd); }
  const written = [];
  let i = 0;
  for (const entry of entries) {
    const target = path.resolve(root, entry.name);
    if (target !== root && !target.startsWith(root + path.sep)) throw new Error(`unsafe file name in the archive: ${entry.name}`);
    if (entry.dir) { mkdirSync(target, { recursive: true }); continue; }
    mkdirSync(path.dirname(target), { recursive: true });
    const start = starts[i++];
    const source = entry.compressed > 0 ? createReadStream(file, { start, end: start + entry.compressed - 1 }) : null;
    const out = createWriteStream(target, { flags: "wx", mode: 0o644 });
    if (!source) { // an empty file
      if (entry.size !== 0) throw new Error(`${entry.name}: damaged (size does not match)`);
      await new Promise((resolve, reject) => out.end(error => (error ? reject(error) : resolve())));
    } else {
      await pipeline(source, ...(entry.method === 8 ? [createInflateRaw()] : []), checked(entry), out);
    }
    written.push({ name: entry.name, bytes: entry.size });
  }
  return written;
}

// ─────────────────────────────── writer ───────────────────────────────

/**
 * Write a plain zip (stored entries, UTF-8 names). `entries` are { name, file } (a path on disk, streamed) or
 * { name, data } (a Buffer or string). Each file must be under 4 GB.
 */
export async function writeZip(target, entries) {
  const fd = openSync(target, "wx");
  try {
    let offset = 0;
    const central = [];
    const put = buf => { writeSync(fd, buf); offset += buf.length; };
    for (const entry of entries) {
      const name = Buffer.from(safeEntryName(entry.name), "utf8");
      let size, crc = 0;
      if (entry.file) {
        size = statSync(entry.file).size;
        for await (const chunk of createReadStream(entry.file)) crc = crc32(chunk, crc);
      } else {
        entry.data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data ?? ""), "utf8");
        size = entry.data.length; crc = crc32(entry.data);
      }
      if (size >= 0xffffffff || offset >= 0xffffffff) throw new Error("writeZip makes plain zips only (each file and the archive under 4 GB)");
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt16LE(0, 8);
      local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(size, 18); local.writeUInt32LE(size, 22);
      local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
      const at = offset;
      put(local); put(name);
      if (entry.file) { for await (const chunk of createReadStream(entry.file)) put(chunk); } else put(entry.data);
      const head = Buffer.alloc(46);
      head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE((3 << 8) | 20, 4); head.writeUInt16LE(20, 6); head.writeUInt16LE(0x800, 8);
      head.writeUInt16LE(0, 10); head.writeUInt32LE(0, 12); head.writeUInt32LE(crc, 16); head.writeUInt32LE(size, 20); head.writeUInt32LE(size, 24);
      head.writeUInt16LE(name.length, 28); head.writeUInt32LE((0o100644 << 16) >>> 0, 38); head.writeUInt32LE(at, 42);
      central.push(head, name);
    }
    const dir = Buffer.concat(central), dirAt = offset;
    put(dir);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(dirAt, 16);
    put(end);
  } finally { closeSync(fd); }
}
