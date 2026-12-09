// What an upload is, decided from its bytes, never from its file name:
//   a GGUF file   → a chat model, served by llama.cpp                       (engine "llama")
//   a zip         → a model package: agentland-model.json + its code + its weights, run by the
//                   Python engine (engine "python"). Any model whose inference is a Python function:
//                   pose estimation, vision, audio, classic ML — see docs/MODEL-CLOUD.md for the format.
import { readGguf } from "./gguf.mjs";
import { listZip, readZipFile } from "./zip.mjs";

export const MANIFEST = "agentland-model.json";
export const MANIFEST_SCHEMA = "agentland-model/v1";
/** How a call to a package is billed: one unit per call, or one per verified action the model counts (a rep, a step…). */
export const METERING = ["call", "verified-rep"];
const LIMITS = { name: 80, description: 400, task: 32, example: 20_000, memoryMb: [128, 32_768], timeoutSeconds: [5, 300] };

const isText = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max;

/**
 * Check a package manifest. Returns the normalised manifest, or throws with what to fix.
 * @param {string} text   the file's contents
 * @param {Set<string>} files  every file in the package, relative to the manifest
 */
export function readManifest(text, files) {
  let m;
  try { m = JSON.parse(text); } catch { throw new Error(`${MANIFEST} is not valid JSON`); }
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error(`${MANIFEST} must be a JSON object`);
  if (m.schema !== MANIFEST_SCHEMA) throw new Error(`${MANIFEST}: "schema" must be "${MANIFEST_SCHEMA}"`);
  if (m.engine !== "python") throw new Error(`${MANIFEST}: "engine" must be "python" (a GGUF chat model is uploaded as the .gguf file itself)`);
  if (!isText(m.name, LIMITS.name)) throw new Error(`${MANIFEST}: "name" is required (up to ${LIMITS.name} characters)`);
  const entry = String(m.entry ?? "predict.py");
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./-]*\.py$/.test(entry) || entry.split("/").includes("..")) throw new Error(`${MANIFEST}: "entry" must be a .py file inside the package`);
  if (!files.has(entry)) throw new Error(`${MANIFEST}: the entry file ${entry} is not in the package`);
  const metering = String(m.metering ?? "call");
  if (!METERING.includes(metering)) throw new Error(`${MANIFEST}: "metering" must be one of ${METERING.join(", ")}`);
  const task = m.task === undefined ? "custom" : String(m.task);
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(task)) throw new Error(`${MANIFEST}: "task" is a short lowercase label such as "pose" or "vision"`);
  const r = m.resources ?? {};
  const bound = (v, [lo, hi], fallback, what) => {
    if (v === undefined) return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw new Error(`${MANIFEST}: resources.${what} must be a whole number from ${lo} to ${hi}`);
    return n;
  };
  const example = m.example === undefined ? null : m.example;
  if (example !== null && JSON.stringify(example).length > LIMITS.example) throw new Error(`${MANIFEST}: "example" is larger than ${LIMITS.example} characters`);
  const opt = (v, max) => (v === undefined || v === null ? null : isText(v, max) ? v.trim() : (() => { throw new Error(`${MANIFEST}: a text field is empty or longer than ${max} characters`); })());
  return {
    schema: MANIFEST_SCHEMA, engine: "python", entry, task, metering,
    name: m.name.trim(), nameEn: opt(m.nameEn, LIMITS.name) ?? m.name.trim(),
    description: opt(m.description, LIMITS.description), descriptionEn: opt(m.descriptionEn, LIMITS.description),
    license: opt(m.license, 120), unit: opt(m.unit, 40), unitEn: opt(m.unitEn, 40),
    example,
    resources: { memoryMb: bound(r.memoryMb, LIMITS.memoryMb, 2048, "memoryMb"), timeoutSeconds: bound(r.timeoutSeconds, LIMITS.timeoutSeconds, 60, "timeoutSeconds") },
  };
}

/**
 * @param {string} file  the uploaded bytes on disk
 * @returns {{ kind: "gguf", engine: "llama", info: object } | { kind: "package", engine: "python", manifest: object, root: string, entries: object[], files: number, bytes: number }}
 */
export function inspectUpload(file) {
  let gguf = null, ggufError = null;
  try { gguf = readGguf(file); } catch (error) { ggufError = error; }
  if (gguf) {
    if (!gguf.chat) throw new Error(`this GGUF is a "${gguf.architecture}" model, not a chat model; upload the language model itself`);
    return { kind: "gguf", engine: "llama", info: gguf };
  }
  if (ggufError && !/not a GGUF file/.test(ggufError.message)) throw new Error(`not a usable GGUF model: ${ggufError.message}`);
  let entries;
  try { entries = listZip(file); } catch (error) {
    if (/not a zip archive/.test(error.message)) throw new Error("upload a GGUF model file (.gguf), or a model package (.zip with agentland-model.json)");
    throw error;
  }
  // zipping a folder puts everything under one top folder: the manifest may sit there instead of at the root
  const manifestEntry = entries.find(e => e.name === MANIFEST) ?? entries.find(e => /^[^/]+\/agentland-model\.json$/.test(e.name));
  if (!manifestEntry) throw new Error(`the zip has no ${MANIFEST} at its top level`);
  const root = manifestEntry.name.slice(0, -MANIFEST.length);
  const inside = entries.filter(e => e.name.startsWith(root) && e.name.length > root.length);
  if (root && inside.length !== entries.filter(e => !e.dir || e.name !== root).length) throw new Error(`everything in the package must be inside ${root}`);
  const files = new Set(inside.filter(e => !e.dir).map(e => e.name.slice(root.length)));
  const manifest = readManifest(readZipFile(file, manifestEntry).toString("utf8"), files);
  return { kind: "package", engine: "python", manifest, root, entries: inside, files: files.size, bytes: inside.reduce((n, e) => n + e.size, 0) };
}
