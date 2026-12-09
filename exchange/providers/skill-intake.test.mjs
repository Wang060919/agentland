import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import os from "node:os";
import { Readable } from "node:stream";
import path from "node:path";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { REPO_DIR } from "../ledger/env.mjs";
import { loadPackDir, packFingerprint, validatePack } from "./hosted-agent.mjs";
import { INTAKE_LIMITS, createSkillIntake, frontMatter, intakeTools, normalizeUpload, readZip, writeZip } from "./skill-intake.mjs";

const packDir = path.join(REPO_DIR, "exchange/packs/resume-check");
const file = rel => readFileSync(path.join(packDir, rel), "utf8");

test("zip: stored and deflated entries, UTF-8 names, directories skipped", () => {
  const zip = writeZip([{ path: "my-skill/SKILL.md", text: "# 技能\n步骤" }, { path: "my-skill/docs/指南.md", text: "参考" }, { path: "my-skill/logo.png", bytes: Buffer.from([0x89, 0x50, 0, 1, 2]) }]);
  const { files, skipped } = readZip(zip);
  assert.deepEqual(files.map(f => f.path), ["my-skill/SKILL.md", "my-skill/docs/指南.md", "my-skill/logo.png"]);
  assert.equal(files[0].bytes.toString("utf8"), "# 技能\n步骤");
  assert.equal(skipped.length, 0);

  // a deflated entry, built by hand the way real archivers write them
  const data = Buffer.from("hello ".repeat(200)), packed = deflateRawSync(data), name = Buffer.from("a.txt");
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(8, 8); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26);
  const head = Buffer.alloc(46); head.writeUInt32LE(0x02014b50, 0); head.writeUInt16LE(8, 10); head.writeUInt32LE(packed.length, 20); head.writeUInt32LE(data.length, 24); head.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(30 + name.length + packed.length, 16);
  assert.equal(readZip(Buffer.concat([local, name, packed, head, name, end])).files[0].bytes.toString(), data.toString());
});

test("zip: refuses what is not an archive and archives over 3 GB; past the file limit entries are skipped, not fatal", () => {
  assert.throws(() => readZip(Buffer.from("definitely not a zip")), /not a zip/);
  const dir = mkdtempSync(path.join(os.tmpdir(), "intake-test-"));
  try {
    const big = path.join(dir, "big.zip");
    writeFileSync(big, ""); truncateSync(big, INTAKE_LIMITS.zipBytes + 1); // sparse: nothing is written
    assert.throws(() => readZip(big), /larger than 3 GB/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const { files, skipped } = readZip(writeZip(Array.from({ length: INTAKE_LIMITS.uploadFiles + 2 }, (_, i) => ({ path: `f${i}.txt`, text: "x" }))));
  assert.equal(files.length, INTAKE_LIMITS.uploadFiles);
  assert.deepEqual(skipped.map(s => s.reason), ["too many files", "too many files"]);
});

test("zip: read in place from disk; dependency folders come back once, unread", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "intake-test-"));
  try {
    const file = path.join(dir, "skill.zip");
    writeFileSync(file, writeZip([
      { path: "s/SKILL.md", text: "# s" },
      ...Array.from({ length: 500 }, (_, i) => ({ path: `s/node_modules/pkg${i}/index.js`, text: "x" })),
      { path: "s/.git/HEAD", text: "ref" },
      { path: "s/model.bin", bytes: Buffer.alloc(INTAKE_LIMITS.entryBytes + 1) },
    ]));
    const { files, skipped } = readZip(file);
    assert.deepEqual(files.map(f => f.path), ["s/SKILL.md", "s/node_modules", "s/.git"]);
    assert.deepEqual(skipped, [{ path: "s/model.bin", reason: "too large", bytes: INTAKE_LIMITS.entryBytes + 1 }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("rule pass: a well-formed pack inside a wrapper folder comes out unchanged, with no noise", () => {
  const upload = [
    { path: "resume-check/SKILL.md", text: file("SKILL.md") },
    { path: "resume-check/references/rubric.md", text: file("references/rubric.md") },
    { path: "resume-check/scripts/score.mjs", text: file("scripts/score.mjs") },
    { path: "resume-check/.DS_Store", bytes: Buffer.from([0, 1, 2]) },
    { path: "__MACOSX/resume-check/._SKILL.md", bytes: Buffer.from([0, 5]) },
  ];
  const r = normalizeUpload(upload);
  assert.equal(packFingerprint(r.pack), packFingerprint(loadPackDir(packDir)), "the fingerprint a seller would get by hand");
  assert.deepEqual(r.problems, []);
  assert.deepEqual(validatePack(r.pack), []);
  assert.ok(!r.notes.some(n => /改了名|renamed|rewritten/i.test(`${n.zh}${n.en}`)), "standard layout is not reported as a rename");
  assert.equal(r.files.filter(f => f.role === "dropped").length, 2);
});

test("rule pass: messy upload — no SKILL.md, binaries, nested folders, non-ASCII names", () => {
  const r = normalizeUpload([
    { path: "stuff/README.md", text: "# Contract checker\nHow I review contracts…" },
    { path: "stuff/docs/条款清单.md", text: "一、付款条款" },
    { path: "stuff/tools/find clauses.py", text: "print('x')" },
    { path: "stuff/run.sh", text: "#!/bin/sh\necho hi" },
    { path: "stuff/logo.png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]) },
    { path: "stuff/huge.txt", text: "x".repeat(250_000) },
    { path: "../escape.md", text: "nope" },
  ]);
  assert.deepEqual(r.problems.map(p => p.code), ["no_instructions"]);
  assert.equal(r.pack.instructions, "");
  assert.deepEqual(r.pack.scripts.map(f => f.name), ["tools-find-clauses.py"]);
  const refs = r.pack.references.map(f => f.name);
  assert.ok(refs.includes("README.md") && refs.includes("run.sh"));
  assert.ok(refs.some(n => /^file-[0-9a-f]{6}\.md$/.test(n)), `a Chinese file name gets a stable ASCII name: ${refs}`);
  for (const f of [...r.pack.references, ...r.pack.scripts]) assert.match(f.name, /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
  assert.deepEqual(r.files.filter(f => f.role === "dropped").map(f => f.path).sort(), ["stuff/huge.txt", "stuff/logo.png"]);
  assert.ok(!r.files.some(f => f.path.includes("escape")), "paths that climb out are ignored");
  assert.ok(r.notes.some(n => n.en.includes("run.sh")), "a script the host cannot run is called out");
});

test("rule pass: paths in the instructions follow the files; front matter feeds the listing draft", () => {
  const skill = "---\nname: contract-review\ndescription: Reviews a contract clause by clause\n---\n# Contract review\n1. Read references/guide/checklist.md\n2. Run `python scripts/extract.py in/contract.txt`\n3. See ./notes.md";
  const r = normalizeUpload([
    { path: "SKILL.md", text: skill },
    { path: "references/guide/checklist.md", text: "checklist" },
    { path: "scripts/extract.py", text: "print(1)" },
    { path: "notes.md", text: "notes" },
  ]);
  assert.deepEqual(r.problems, []);
  assert.match(r.pack.instructions, /Read skill\/references\/guide-checklist\.md/);
  assert.match(r.pack.instructions, /python extract\.py in\/contract\.txt/);
  assert.match(r.pack.instructions, /See skill\/references\/notes\.md/);
  assert.deepEqual(r.meta, { name: "contract-review", description: "Reviews a contract clause by clause" });
  assert.deepEqual(frontMatter("no front matter"), {});
  assert.ok(r.notes.some(n => n.en.startsWith("Paths in the instructions rewritten")));
});

test("rule pass: too many files is a problem for the agent, not a silent cut", () => {
  const r = normalizeUpload([{ path: "SKILL.md", text: "# s\ndo it" }, ...Array.from({ length: 14 }, (_, i) => ({ path: `references/r${i}.md`, text: `ref ${i}` }))]);
  assert.deepEqual(r.problems.map(p => p.code), ["too_many_files"]);
});

test("agent tools: assemble the pack from the upload, verbatim copies preferred, bad input refused", () => {
  const n = normalizeUpload([{ path: "README.md", text: "method" }, { path: "calc.py", text: "print(2)" }, { path: "pic.png", bytes: Buffer.from([0, 1]) }]);
  const state = { ...n, pack: { ...n.pack }, touched: [], listing: {}, listingByAgent: false };
  const t = intakeTools(state);
  assert.equal(t.list_upload().length, 3);
  assert.equal(t.read_upload({ path: "README.md" }).content, "method");
  assert.throws(() => t.read_upload({ path: "pic.png" }), /not a text file/);
  assert.throws(() => t.read_upload({ path: "nope.md" }), /no uploaded file/);
  t.write_instructions({ content: "# Skill\n1. Read skill/references/README.md\n2. run_script calc.py\n3. Also references/missing.md" });
  t.put_reference({ name: "method.md", from: "README.md" });
  assert.throws(() => t.put_script({ name: "x.sh", content: "echo" }), /must be \.py/);
  assert.throws(() => t.put_reference({ name: "bad name.md", content: "x" }), /bad file name/);
  assert.throws(() => t.write_instructions({ content: "  " }), /cannot be empty/);
  const check = t.check_pack();
  assert.deepEqual(check.problems, []);
  assert.deepEqual(check.pathsInInstructionsNotInPack, ["references/missing.md"]);
  t.remove_file({ kind: "reference", name: "method.md" });
  assert.throws(() => t.set_listing({ name: "只有中文" }), /both name/);
  const listing = t.set_listing({ name: "计算器", nameEn: "Calculator", description: "算", descriptionEn: "Computes", defaultSteps: 99, pricePerStep: 9 }).listing;
  assert.equal(listing.defaultSteps, 40, "step budget is clamped");
  assert.equal(listing.pricePerStep, "0.5", "price is clamped");
});

test("intake job: the agent writes the missing instructions; the report says exactly what the AI did", async () => {
  const intake = createSkillIntake({
    config: null,
    runAgent: async (state, onStep) => {
      const t = intakeTools(state);
      onStep({ at: 1, tool: "read_upload", label: { zh: "读取 README.md", en: "Reading README.md" } });
      t.write_instructions({ content: "# 合同审查\n1. 读 in/ 里的合同\n2. run_script tools-find-clauses.py\n3. 写 out/report.md" });
      t.set_listing({ name: "合同审查", nameEn: "Contract review", description: "逐条审查合同", descriptionEn: "Reviews a contract clause by clause", defaultSteps: 6, pricePerStep: 0.01 });
      return "写了技能说明。 Wrote the instructions.";
    },
  });
  const zip = writeZip([{ path: "stuff/README.md", text: "# Contract checker" }, { path: "stuff/tools/find clauses.py", text: "print('x')" }, { path: "stuff/logo.png", bytes: Buffer.from([0x89, 0, 1]) }]);
  const started = intake.start({ zipBase64: zip.toString("base64") });
  assert.equal(started.status, "running");
  const job = await intake.wait(started.id);
  assert.equal(job.status, "done");
  const r = job.result;
  assert.equal(r.ok, true);
  assert.equal(r.fingerprint, packFingerprint(r.pack));
  assert.equal(r.changedByAI, true);
  assert.deepEqual(r.listing, { name: "合同审查", nameEn: "Contract review", description: "逐条审查合同", descriptionEn: "Reviews a contract clause by clause", defaultSteps: 6, pricePerStep: "0.01" });
  assert.ok(r.notes.some(n => n.en.includes("The AI wrote the skill instructions")));
  assert.ok(r.notes.some(n => n.en.includes("logo.png")));
  assert.ok(job.steps.some(s => s.tool === "read_upload") && job.steps.at(-1).tool === "done");
  assert.equal(intake.get("nope"), null);
});

test("intake job: a valid pack is not touched; without a model the rule result is returned and labelled", async () => {
  const upload = { files: [{ path: "SKILL.md", text: file("SKILL.md") }, { path: "references/rubric.md", text: file("references/rubric.md") }, { path: "scripts/score.mjs", text: file("scripts/score.mjs") }] };
  // an agent that only drafts the listing: the pack keeps the seller's fingerprint
  const withAgent = createSkillIntake({ config: null, runAgent: async state => { intakeTools(state).set_listing({ name: "简历体检", nameEn: "Resume check-up", description: "给简历打分并给出修改建议", descriptionEn: "Scores a resume and suggests rewrites", defaultSteps: 8, pricePerStep: 0.005 }); return "ok"; } });
  const a = (await withAgent.wait(withAgent.start(upload).id)).result;
  assert.equal(a.fingerprint, packFingerprint(loadPackDir(packDir)));
  assert.equal(a.changedByAI, false);

  const rulesOnly = createSkillIntake({ config: null });
  const b = (await rulesOnly.wait(rulesOnly.start(upload).id)).result;
  assert.equal(b.engine, "rules");
  assert.equal(b.fingerprint, a.fingerprint);
  assert.equal(b.listing.name, "简历体检", "the name falls back to the SKILL.md heading");
  assert.ok(b.notes.some(n => n.en.includes("No model is configured")));
  assert.ok(b.notes.some(n => n.en.includes("Chinese only")), "a one-language draft is flagged, not faked");

  // an agent that crashes half-way: the seller still gets the rule result, and is told
  const crashing = createSkillIntake({ config: null, runAgent: async state => { intakeTools(state).write_instructions({ content: "garbage" }); throw new Error("model unavailable"); } });
  const c = (await crashing.wait(crashing.start(upload).id)).result;
  assert.equal(c.fingerprint, a.fingerprint, "a half-finished AI edit is discarded");
  assert.ok(c.notes.some(n => n.en.includes("did not finish (model unavailable)")));
});

test("intake: an archive streamed to disk is unpacked by name and deleted; oversized ones are refused up front", async () => {
  const uploadDir = mkdtempSync(path.join(os.tmpdir(), "intake-test-"));
  try {
    const intake = createSkillIntake({ config: null, uploadDir });
    const zip = writeZip([{ path: "pack/SKILL.md", text: "# Pack\nDo the thing." }, { path: "pack/weights.bin", bytes: Buffer.from([0, 1, 2]) }]);
    const { archive, bytes } = await intake.receiveArchive(Readable.from([zip.subarray(0, 10), zip.subarray(10)]));
    assert.equal(bytes, zip.length);
    assert.equal(readdirSync(uploadDir).length, 1);
    const started = intake.start({ files: [{ path: "pack.zip", archive }, { path: "notes/huge.csv", large: true, bytes: 2_000_000_000 }] });
    const job = await intake.wait(started.id);
    assert.equal(job.status, "done");
    assert.equal(job.result.pack.instructions, "# Pack\nDo the thing.");
    assert.equal(readdirSync(uploadDir).length, 0, "the archive is deleted once read");
    assert.ok(job.result.notes.some(n => /huge\.csv/.test(n.en) && /too large to read \(2 GB/.test(n.en)));
    assert.throws(() => intake.start({ files: [{ path: "pack.zip", archive }] }), /unknown or has expired/);
    await assert.rejects(intake.receiveArchive(Readable.from([]), { declaredBytes: INTAKE_LIMITS.zipBytes + 1 }), e => e.code === 413);
  } finally { rmSync(uploadDir, { recursive: true, force: true }); }
});
