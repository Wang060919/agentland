// The cloud's model store: uploads come in as one stream of bytes, are hashed on the way to disk, checked
// (cloud/inspect.mjs), and kept under their own SHA-256. That hash is the model's id here and its fingerprint
// in the escrow ledger, so a listing that says "these weights" can be checked against the file the platform runs.
//
//   <dir>/blobs/<sha>.gguf | <sha>.zip     the upload, exactly as received
//   <dir>/packages/<sha>/                  a package, unpacked (read-only)
//   <dir>/models.json                      records: what each upload is, who uses it
//
// Uploads nobody has put on sale are removed after `ttlMs`; a model a listing uses ("pinned") is kept.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspectUpload } from "./inspect.mjs";
import { extractZip } from "./zip.mjs";

export const STORE_LIMITS = { maxBytes: 20_000_000_000, spareBytes: 2_000_000_000, uploads: 2, trialCalls: 20, ttlMs: 24 * 3600_000 };
const SCHEMA = "agentland-cloud-models/v1";
export const isModelId = v => /^0x[0-9a-f]{64}$/.test(String(v ?? ""));

const freeBytes = dir => { try { const s = statfsSync(dir); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; } };
const fail = (code, message) => Object.assign(new Error(message), { code });

/** Make a tree read-only (files 0444, folders 0555): a package never changes after it is unpacked. */
function freeze(dir) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name), s = statSync(p);
    if (s.isDirectory()) freeze(p); else chmodSync(p, 0o444);
  }
  chmodSync(dir, 0o555);
}
function thaw(dir) { // undo freeze() so the folder can be deleted
  if (!existsSync(dir)) return;
  chmodSync(dir, 0o755);
  for (const name of readdirSync(dir)) { const p = path.join(dir, name); if (statSync(p).isDirectory()) thaw(p); }
}

export function createModelStore({ dir, maxBytes = STORE_LIMITS.maxBytes, spareBytes = STORE_LIMITS.spareBytes, ttlMs = STORE_LIMITS.ttlMs, trialCalls = STORE_LIMITS.trialCalls, now = () => Date.now(), log = () => {} }) {
  for (const sub of ["blobs", "packages", "incoming"]) mkdirSync(path.join(dir, sub), { recursive: true });
  const recordsFile = path.join(dir, "models.json");
  const records = new Map();
  try {
    const saved = JSON.parse(readFileSync(recordsFile, "utf8"));
    if (saved?.schema === SCHEMA) for (const r of saved.models ?? []) if (isModelId(r.id) && existsSync(path.join(dir, "blobs", r.blob))) records.set(r.id, r);
  } catch { /* first start, or an unreadable file: start empty */ }
  // half-written uploads from a previous run are useless
  for (const name of readdirSync(path.join(dir, "incoming"))) rmSync(path.join(dir, "incoming", name), { recursive: true, force: true });
  const save = () => {
    const tmp = `${recordsFile}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ schema: SCHEMA, models: [...records.values()] }, null, 1)}\n`);
    renameSync(tmp, recordsFile);
  };
  let receiving = 0;

  /** What anybody may know about a model: never a path on this machine. */
  const describe = r => r && ({
    id: r.id, kind: r.kind, engine: r.engine, fileName: r.fileName, bytes: r.bytes, uploadedAt: r.uploadedAt,
    ...(r.kind === "gguf" ? { model: r.info } : { package: { ...r.manifest, files: r.files } }),
    pinned: r.claims.length > 0, listings: r.claims.map(c => ({ catalogId: c.catalogId, ledgerListingId: c.ledgerListingId, exchange: c.exchange })),
    trialCallsLeft: Math.max(0, trialCalls - (r.trialCalls ?? 0)),
  });

  /**
   * Take an upload from a stream. Resolves to { created, model } — `created: false` when the same bytes were
   * already here. Throws with `code` 413 (too large), 507 (no disk space), 422 (not a model), 429 (busy).
   */
  async function receive(stream, { fileName = "model", declaredBytes = null } = {}) {
    if (declaredBytes !== null && declaredBytes > maxBytes) throw fail(413, `uploads are limited to ${(maxBytes / 1e9).toFixed(0)} GB`);
    if (declaredBytes !== null && freeBytes(dir) < declaredBytes + spareBytes) throw fail(507, "not enough disk space for this upload right now");
    if (receiving >= STORE_LIMITS.uploads) throw fail(429, "other uploads are in progress; try again in a moment");
    receiving += 1;
    const tmp = path.join(dir, "incoming", randomBytes(12).toString("hex"));
    try {
      const hash = createHash("sha256");
      let bytes = 0;
      await new Promise((resolve, reject) => {
        const out = createWriteStream(tmp, { flags: "wx", mode: 0o600 });
        const stop = error => { stream.unpipe?.(out); stream.resume?.(); out.destroy(); reject(error); };
        stream.on("data", chunk => {
          bytes += chunk.length;
          if (bytes > maxBytes) return stop(fail(413, `uploads are limited to ${(maxBytes / 1e9).toFixed(0)} GB`));
          if (bytes % 268_435_456 < chunk.length && freeBytes(dir) < spareBytes) return stop(fail(507, "the disk filled up during the upload"));
          hash.update(chunk);
        });
        stream.on("error", stop);
        stream.on("aborted", () => stop(fail(400, "the upload was interrupted")));
        out.on("error", stop);
        out.on("finish", resolve);
        stream.pipe(out);
      });
      if (!bytes) throw fail(422, "the upload is empty");
      if (declaredBytes !== null && bytes !== declaredBytes) throw fail(400, "the upload was interrupted");
      const id = `0x${hash.digest("hex")}`;
      const existing = records.get(id);
      if (existing) { rmSync(tmp, { force: true }); return { created: false, model: describe(existing) }; }
      let what;
      try { what = inspectUpload(tmp); } catch (error) { throw fail(422, error.message); }
      const blob = `${id.slice(2)}.${what.kind === "gguf" ? "gguf" : "zip"}`;
      let packageDir = null;
      if (what.kind === "package") {
        if (freeBytes(dir) < what.bytes + spareBytes) throw fail(507, "not enough disk space to unpack this package");
        const staging = path.join(dir, "incoming", `${id.slice(2)}.unpack`);
        try { await extractZip(tmp, staging, what.entries); } catch (error) { thaw(staging); rmSync(staging, { recursive: true, force: true }); throw fail(422, error.message); }
        const target = path.join(dir, "packages", id.slice(2));
        thaw(target); rmSync(target, { recursive: true, force: true });
        renameSync(staging, target);
        freeze(target);
        packageDir = path.join(id.slice(2), what.root);
      }
      renameSync(tmp, path.join(dir, "blobs", blob));
      const record = {
        id, sha256: id, kind: what.kind, engine: what.engine, blob, packageDir, bytes, uploadedAt: now(),
        fileName: String(fileName).replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 120) || "model",
        ...(what.kind === "gguf" ? { info: what.info } : { manifest: what.manifest, files: what.files }),
        claims: [], trialCalls: 0,
      };
      records.set(id, record);
      save();
      log(`model ${id.slice(0, 10)}… stored (${what.kind}, ${(bytes / 1e6).toFixed(1)} MB)`);
      return { created: true, model: describe(record) };
    } finally {
      receiving -= 1;
      rmSync(tmp, { force: true });
    }
  }

  /** A listing now uses this model: keep it, and remember which one (several listings may share one model). */
  function claim(id, { catalogId, ledgerListingId, exchange, owner }) {
    const r = records.get(id);
    if (!r) return null;
    const key = `${String(exchange).toLowerCase()}:${catalogId}`;
    if (!r.claims.some(c => `${c.exchange}:${c.catalogId}` === key)) {
      r.claims.push({ catalogId: String(catalogId), ledgerListingId: String(ledgerListingId), exchange: String(exchange).toLowerCase(), owner: String(owner ?? "").toLowerCase(), at: now() });
      save();
    }
    return describe(r);
  }

  /** Spend one of the free trial calls a seller gets before listing; false when none are left. */
  function spendTrial(id) {
    const r = records.get(id);
    if (!r || (r.trialCalls ?? 0) >= trialCalls) return false;
    r.trialCalls = (r.trialCalls ?? 0) + 1;
    save();
    return true;
  }

  function remove(id) {
    const r = records.get(id);
    if (!r) return false;
    records.delete(id);
    save();
    rmSync(path.join(dir, "blobs", r.blob), { force: true });
    if (r.packageDir) { const p = path.join(dir, "packages", id.slice(2)); thaw(p); rmSync(p, { recursive: true, force: true }); }
    log(`model ${id.slice(0, 10)}… removed`);
    return true;
  }

  /** Remove uploads that nobody put on sale within `ttlMs`. Returns the ids removed. */
  function sweep() {
    const gone = [];
    for (const r of [...records.values()]) if (!r.claims.length && now() - r.uploadedAt > ttlMs && remove(r.id)) gone.push(r.id);
    return gone;
  }

  return {
    receive, claim, spendTrial, remove, sweep,
    get: id => describe(records.get(String(id).toLowerCase())),
    record: id => records.get(String(id).toLowerCase()) ?? null,
    list: () => [...records.values()].map(describe),
    /** Where the engines find the bytes: the GGUF file, or the unpacked package folder. */
    fileOf: id => { const r = records.get(id); return r ? path.join(dir, "blobs", r.blob) : null; },
    packageDirOf: id => { const r = records.get(id); return r?.packageDir ? path.join(dir, "packages", r.packageDir) : null; },
    dir,
  };
}
