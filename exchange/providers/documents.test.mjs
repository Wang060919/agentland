// Word and PDF attached to an order become plain text the agent can read, and text past the
// workspace cap is compressed instead of being refused.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { createWorkspace, workspaceTools } from "./hosted-agent.mjs";
import { writeZip } from "./skill-intake.mjs";
import { prepareJobFiles } from "./documents.mjs";

const root = mkdtempSync(path.join(os.tmpdir(), "al-docs-"));
after(() => rmSync(root, { recursive: true, force: true }));

const RESUME_XML = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:r><w:t>王小明 电话 13800001111</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">教育：某大学 &amp; 本科</w:t></w:r></w:p>
</w:body></w:document>`;

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/** One deflated entry, the way Word actually writes a .docx. */
function deflatedDocx(name, text) {
  const data = Buffer.from(text);
  const packed = deflateRawSync(data);
  const crc = crc32(data);
  const fileName = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x800, 6); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(fileName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x800, 8); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(crc, 16); central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(fileName.length, 28); central.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + fileName.length, 12); eocd.writeUInt32LE(30 + fileName.length + packed.length, 16);
  return Buffer.concat([local, fileName, packed, central, fileName, eocd]);
}

function pdf(objects) {
  return Buffer.concat([Buffer.from("%PDF-1.4\n"), ...objects]);
}
function obj(id, body) { return Buffer.from(`${id} 0 obj\n${body}\nendobj\n`); }
function streamObj(id, dict, data) {
  const head = Buffer.from(`${id} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`);
  return Buffer.concat([head, Buffer.isBuffer(data) ? data : Buffer.from(data), Buffer.from("\nendstream\nendobj\n")]);
}

const CMAP = `begincmap
beginbfchar
3
<0001> <738B>
<0002> <5C0F>
<0003> <660E>
endbfchar
beginbfrange
<0004> <0006> <0041>
endbfrange
endcmap`;

function resumePdf(compress) {
  const content = "BT /F1 12 Tf 72 700 Td <000100020003> Tj T* (phone 13800001111) Tj ET";
  const data = compress ? deflateRawSync(Buffer.from(content)) : Buffer.from(content);
  const filter = compress ? "/Filter /FlateDecode " : "";
  return pdf([
    obj(1, "<< /Type /Catalog /Pages 2 0 R >>"),
    obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>"),
    streamObj(4, filter, data),
    obj(5, "<< /Type /Font /Subtype /Type0 /BaseFont /STSong /ToUnicode 6 0 R >>"),
    streamObj(6, "", CMAP),
  ]);
}

test("docx, old .doc and pdf become the resume text, and the workspace can read it", () => {
  const docx = writeZip([{ path: "word/document.xml", text: RESUME_XML }, { path: "word/media/photo.png", text: "not text" }]);
  const deflated = deflatedDocx("word/document.xml", RESUME_XML);
  const doc = Buffer.concat([
    Buffer.from("d0cf11e0a1b11ae1", "hex"),
    Buffer.from("Times New Roman", "utf16le"),
    Buffer.from([0, 0]),
    Buffer.from("王小明 电话 13800001111\n教育：某大学", "utf16le"),
  ]);
  for (const [name, buf] of [["程双全简历-最新 (1).docx", docx], ["简历.docx", deflated], ["简历.doc", doc], ["简历.pdf", resumePdf(false)], ["简历-压缩.pdf", resumePdf(true)]]) {
    const [file] = prepareJobFiles([{ name, base64: buf.toString("base64") }]);
    assert.match(file.text, /王小明/, name);
    assert.match(file.text, /13800001111/, name);
    assert.match(file.name, /\.txt$/, name);
    assert.equal(file.from, name);
  }
  const ws = createWorkspace(root, "doc-1", { instructions: "x", references: [], scripts: [] }, [{ name: "程双全简历-最新 (1).docx", base64: docx.toString("base64") }]);
  try {
    const text = workspaceTools({ workspace: ws.dir, pack: { instructions: "x", references: [], scripts: [] } }).read_file({ path: `in/${ws.inputs[0]}` });
    assert.match(text, /某大学 & 本科/);
    assert.match(ws.notes.map(n => n.from).join(" "), /程双全简历/);
  } finally { ws.remove(); }
});

test("text past the cap is compressed to fit; a picture is refused; dot-files stay dropped", () => {
  const bulky = `王小明\n\n\n${" \n".repeat(120_000)}电话 13800001111\n`;
  assert.ok(Buffer.byteLength(bulky) > 200_000);
  const [squeezed] = prepareJobFiles([{ name: "notes.txt", text: bulky }]);
  assert.match(squeezed.text, /王小明/);
  assert.match(squeezed.text, /13800001111/);
  assert.ok(Buffer.byteLength(squeezed.text) < 1000);
  assert.equal(squeezed.from, undefined);

  const long = Array.from({ length: 8000 }, (_, i) => `第 ${i} 行 保持原文不要折掉后面`).join("\n");
  const [cut] = prepareJobFiles([{ name: "long.txt", text: long }], { textBytes: 200_000 });
  assert.ok(Buffer.byteLength(cut.text) <= 200_000);
  assert.match(cut.text, /^第 0 行/);
  assert.match(cut.text, /left out/);

  assert.throws(() => prepareJobFiles([{ name: "a.png", base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]).toString("base64") }]), /Word|PDF/);
  const kept = prepareJobFiles([{ name: "../../evil.txt", text: "x" }, { name: ".hidden", text: "no" }, { name: "数据.csv", text: "a,b" }]);
  assert.deepEqual(kept.map(f => f.name).sort(), ["evil.txt", "数据.csv"].sort());
});
