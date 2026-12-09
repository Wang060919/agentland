// Make a model package (a zip the model cloud accepts) and print the fingerprint it will have in the escrow ledger.
//
//   npm run cloud:pack -- <folder> [--out model.zip]
//       a folder that already has agentland-model.json, its entry file and its weights
//   npm run cloud:pack -- --example pose-coach --source <checkout of github.com/leafjava/enterprise-pose-coach> [--out pose-coach.zip]
//       one of cloud/examples/: the adapter from here, the model's code and weights from its own repository
//
// The file can then be uploaded on the seller page (Model → hosted by the platform) or with
//   curl -X POST --data-binary @model.zip -H 'x-file-name: model.zip' http://127.0.0.1:8790/models
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectUpload } from "./inspect.mjs";
import { writeZip } from "./zip.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKIP = /(^|\/)(\.git|\.DS_Store|__pycache__|node_modules|\.venv|venv|\.ipynb_checkpoints)(\/|$)/;

/** Every file under `dir` as { name, file }, names relative to it. */
export function folderEntries(dir, prefix = "") {
  const out = [];
  for (const name of readdirSync(path.join(dir, prefix)).sort()) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (SKIP.test(rel)) continue;
    const full = path.join(dir, rel), s = statSync(full);
    if (s.isDirectory()) out.push(...folderEntries(dir, rel));
    else if (s.isFile()) out.push({ name: rel, file: full });
  }
  return out;
}

/** An example's adapter plus the files its recipe copies from the model's own repository. */
export function exampleEntries(example, source) {
  const dir = path.join(HERE, "examples", example);
  if (!existsSync(path.join(dir, "files.json"))) throw new Error(`there is no example "${example}" in cloud/examples`);
  const recipe = JSON.parse(readFileSync(path.join(dir, "files.json"), "utf8"));
  if (!source || !existsSync(source)) throw new Error(`--source must point at a checkout of the model's repository (${recipe.note ?? ""})`);
  const own = folderEntries(dir).filter(e => e.name !== "files.json");
  const copied = Object.entries(recipe.copy).map(([from, to]) => {
    const file = path.join(source, from);
    if (!existsSync(file)) throw new Error(`${from} is not in ${source}`);
    return { name: to, file };
  });
  return [...own, ...copied];
}

export async function sha256File(file) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return `0x${h.digest("hex")}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const flag = name => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; };
  const example = flag("example");
  const folder = example ? null : args.find(a => !a.startsWith("--"));
  if (!example && !folder) {
    console.error("Usage:\n  npm run cloud:pack -- <folder> [--out model.zip]\n  npm run cloud:pack -- --example pose-coach --source <checkout> [--out pose-coach.zip]");
    process.exit(1);
  }
  const out = path.resolve(flag("out") ?? `${example ?? path.basename(path.resolve(folder))}.zip`);
  if (existsSync(out)) { console.error(`${out} already exists`); process.exit(1); }
  try {
    const entries = example ? exampleEntries(example, flag("source")) : folderEntries(path.resolve(folder));
    await writeZip(out, entries);
    const what = inspectUpload(out); // the same check the cloud makes
    const bytes = statSync(out).size;
    const shown = path.relative(process.cwd(), out).startsWith("..") ? out : path.relative(process.cwd(), out);
    console.log(`${shown}  ·  ${what.kind === "package" ? `${what.manifest.name} · ${what.files} files` : "GGUF"}  ·  ${(bytes / 1e6).toFixed(1)} MB
fingerprint (SHA-256)  ${await sha256File(out)}
Upload it on the seller page (Model → hosted by the platform), or:
  curl -X POST --data-binary @'${shown}' -H 'x-file-name: ${path.basename(out)}' http://127.0.0.1:8790/models`);
  } catch (error) {
    rmSync(out, { force: true });
    console.error(`not packed: ${error.message}`);
    process.exit(1);
  }
}
