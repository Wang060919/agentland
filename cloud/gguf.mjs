// What a GGUF file says about itself: architecture, name, size, quantisation, context length, parameter count.
// Only the header is read (metadata and the tensor index), never the weights. The file comes from a stranger,
// so every count and length is checked before it is used: a header that claims more than the file holds, or
// more than the limits below, makes it "not a GGUF model". (llama.cpp has had bugs in exactly this parsing,
// which is one reason the model itself only ever runs inside the sandbox.)
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const LIMITS = { kv: 20_000, keyChars: 256, string: 64_000_000, keptString: 4096, array: 50_000_000, tensors: 200_000, dims: 8, header: 1_000_000_000 };
const T = { UINT8: 0, INT8: 1, UINT16: 2, INT16: 3, UINT32: 4, INT32: 5, FLOAT32: 6, BOOL: 7, STRING: 8, ARRAY: 9, UINT64: 10, INT64: 11, FLOAT64: 12 };
const SIZE = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

/** llama.cpp's llama_ftype: how the weights are quantised. */
export const FILE_TYPES = { 0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 19: "IQ2_XXS", 20: "IQ2_XS", 21: "Q2_K_S", 22: "IQ3_XS", 23: "IQ3_XXS", 24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M", 28: "IQ2_S", 29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16", 36: "TQ1_0", 37: "TQ2_0", 38: "MXFP4_MOE" };
/** Architectures that are not a chat model on their own (a vision projector, an embedding-only encoder…). */
const NOT_CHAT = new Set(["clip", "bert", "nomic-bert", "jina-bert-v2", "t5encoder", "wavtokenizer-dec"]);

class Reader {
  constructor(fd, size) { this.fd = fd; this.size = size; this.pos = 0; this.buf = Buffer.alloc(0); this.at = 0; }
  need(n) {
    if (this.pos + n > this.size) throw new Error("the header runs past the end of the file");
    if (this.pos + n > LIMITS.header) throw new Error("the header is implausibly large");
    if (this.pos >= this.at && this.pos + n <= this.at + this.buf.length) return;
    const b = Buffer.alloc(Math.min(Math.max(n, 1 << 20), this.size - this.pos));
    readSync(this.fd, b, 0, b.length, this.pos);
    this.buf = b; this.at = this.pos;
  }
  take(n) { this.need(n); const o = this.pos - this.at; this.pos += n; return this.buf.subarray(o, o + n); }
  skip(n) { if (this.pos + n > this.size) throw new Error("the header runs past the end of the file"); this.pos += n; }
  u32() { return this.take(4).readUInt32LE(0); }
  u64() { const v = this.take(8).readBigUInt64LE(0); if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("a count in the header is out of range"); return Number(v); }
  len() { const n = this.u64(); if (n > LIMITS.string) throw new Error("a string in the header is too long"); return n; }
}

function scalar(r, type) {
  const size = SIZE[type];
  if (!size) throw new Error(`unknown value type ${type}`);
  const b = r.take(size);
  switch (type) {
    case T.UINT8: return b.readUInt8(0);
    case T.INT8: return b.readInt8(0);
    case T.UINT16: return b.readUInt16LE(0);
    case T.INT16: return b.readInt16LE(0);
    case T.UINT32: return b.readUInt32LE(0);
    case T.INT32: return b.readInt32LE(0);
    case T.FLOAT32: return b.readFloatLE(0);
    case T.BOOL: return b[0] !== 0;
    case T.UINT64: return Number(b.readBigUInt64LE(0));
    case T.INT64: return Number(b.readBigInt64LE(0));
    default: return b.readDoubleLE(0);
  }
}

/** Read (or skip) one metadata value. Strings are kept only when asked for and short; arrays are always skipped. */
function value(r, type, keep) {
  if (type === T.STRING) {
    const n = r.len();
    if (keep && n <= LIMITS.keptString) return r.take(n).toString("utf8");
    r.skip(n);
    return keep ? null : undefined;
  }
  if (type === T.ARRAY) {
    const inner = r.u32(), n = r.u64();
    if (n > LIMITS.array) throw new Error("an array in the header is too long");
    if (inner === T.ARRAY) throw new Error("nested arrays are not supported");
    if (inner === T.STRING) for (let i = 0; i < n; i++) r.skip(r.len());
    else { if (!SIZE[inner]) throw new Error(`unknown array type ${inner}`); r.skip(SIZE[inner] * n); }
    return undefined;
  }
  return scalar(r, type);
}

const wanted = key => (key.startsWith("general.") && !key.startsWith("general.tags") && !key.startsWith("general.languages")) || key.endsWith(".context_length") || key.endsWith(".block_count");

/** "3.1B", "494M": what people call a model's size. */
export const sizeLabel = params => (params >= 1e9 ? `${(params / 1e9).toFixed(params >= 1e10 ? 0 : 1)}B` : `${Math.round(params / 1e6)}M`);

/**
 * @returns {{ format: "gguf", version, architecture, name, sizeLabel, parameters, quantization, contextLength, license, chatTemplate: boolean, chat: boolean, tensors, bytes }}
 */
export function readGguf(file) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const r = new Reader(fd, size);
    if (size < 24 || r.take(4).toString("latin1") !== "GGUF") throw new Error("not a GGUF file");
    const version = r.u32();
    if (version < 2 || version > 3) throw new Error(`GGUF version ${version} is not supported (2 or 3)`);
    const tensors = r.u64(), kvs = r.u64();
    if (tensors > LIMITS.tensors || kvs > LIMITS.kv) throw new Error("the header's counts are out of range");
    const meta = {};
    let chatTemplate = false;
    for (let i = 0; i < kvs; i++) {
      const keyLen = r.len();
      if (keyLen > LIMITS.keyChars) throw new Error("a metadata key is too long");
      const key = r.take(keyLen).toString("utf8"), type = r.u32();
      if (key === "tokenizer.chat_template") chatTemplate = true;
      const v = value(r, type, wanted(key));
      if (wanted(key) && v !== undefined && v !== null) meta[key] = v;
    }
    let parameters = 0;
    for (let i = 0; i < tensors; i++) {
      r.skip(r.len()); // name
      const dims = r.u32();
      if (dims < 1 || dims > LIMITS.dims) throw new Error("a tensor has an implausible number of dimensions");
      let count = 1;
      for (let d = 0; d < dims; d++) count *= r.u64();
      r.u32(); r.u64(); // type, offset
      parameters += count;
    }
    const architecture = String(meta["general.architecture"] ?? "");
    if (!architecture) throw new Error("the file does not say which architecture it is (general.architecture)");
    const text = v => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : null);
    return {
      format: "gguf", version, architecture,
      name: text(meta["general.name"]) ?? text(meta["general.basename"]),
      sizeLabel: text(meta["general.size_label"]) ?? (parameters ? sizeLabel(parameters) : null),
      parameters,
      quantization: FILE_TYPES[meta["general.file_type"]] ?? null,
      contextLength: Number(meta[`${architecture}.context_length`]) || null,
      license: text(meta["general.license"]),
      chatTemplate,
      chat: !NOT_CHAT.has(architecture),
      tensors, bytes: size,
    };
  } finally { closeSync(fd); }
}

/**
 * A minimal GGUF file (header only, no tensor data) for tests: `kv` maps keys to strings, numbers (uint32) or
 * booleans; `tensors` are { name, dims }.
 */
export function buildGguf({ kv = {}, tensors = [], version = 3 } = {}) {
  const parts = [];
  const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n); parts.push(b); };
  const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); parts.push(b); };
  const str = s => { const b = Buffer.from(s, "utf8"); u64(b.length); parts.push(b); };
  parts.push(Buffer.from("GGUF", "latin1")); u32(version); u64(tensors.length); u64(Object.keys(kv).length);
  for (const [key, v] of Object.entries(kv)) {
    str(key);
    if (typeof v === "string") { u32(T.STRING); str(v); }
    else if (typeof v === "boolean") { u32(T.BOOL); parts.push(Buffer.from([v ? 1 : 0])); }
    else if (Array.isArray(v)) { u32(T.ARRAY); u32(T.STRING); u64(v.length); for (const s of v) str(String(s)); }
    else { u32(T.UINT32); u32(v); }
  }
  for (const t of tensors) { str(t.name); u32(t.dims.length); for (const d of t.dims) u64(d); u32(0); u64(0); }
  return Buffer.concat(parts);
}
