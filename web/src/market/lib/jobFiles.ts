// Files a buyer attaches to an order. Text goes through as text. Word and PDF go through as the
// original bytes; the gateway extracts the text and compresses it when it is over the workspace cap.
import { tr } from "../../shell/lib/i18n";

export const JOB_UPLOAD = { count: 8, totalBytes: 8_000_000 };

export type JobFile = { name: string; bytes: number; text?: string; base64?: string };

export function jobFilePayload(f: JobFile): { name: string; text: string } | { name: string; base64: string } {
  return f.text !== undefined ? { name: f.name, text: f.text } : { name: f.name, base64: f.base64 ?? "" };
}

/** What to show next to a chosen file: the gateway still has to extract or compress it. */
export function fileNote(f: JobFile): "extract" | "compress" | null {
  if (f.base64 !== undefined) return "extract";
  if (f.bytes > 200_000) return "compress";
  return null;
}

function base64(bytes: Uint8Array) {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function looksLikeDocument(name: string, buf: Uint8Array) {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const pdf = buf.length >= 5 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46;
  const ole = buf.length >= 4 && buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
  const zip = buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b;
  if (pdf || ole) return true;
  return zip && (ext === "doc" || ext === "docx");
}

/**
 * Add files from a picker. Text is kept as text. Word and PDF are kept as base64 so the gateway
 * can extract them. Anything else, and anything that would push the upload past 8 MB, is named in `skipped`.
 */
export async function takeJobFiles(current: JobFile[], list: FileList | null): Promise<{ files: JobFile[]; skipped: string[] }> {
  const skipped: string[] = [];
  let next = [...current];
  for (const f of [...(list ?? [])]) {
    const replacing = next.find(x => x.name === f.name);
    const others = next.reduce((n, file) => n + (file.name === f.name ? 0 : file.bytes), 0);
    if (!replacing && next.length >= JOB_UPLOAD.count) { skipped.push(tr(`${f.name}：最多 ${JOB_UPLOAD.count} 个文件`, `${f.name}: ${JOB_UPLOAD.count} files at most`)); continue; }
    if (f.size > JOB_UPLOAD.totalBytes || others + f.size > JOB_UPLOAD.totalBytes) { skipped.push(tr(`${f.name}：文件合计不能超过 8 MB`, `${f.name}: files may total 8 MB at most`)); continue; }
    const buf = new Uint8Array(await f.arrayBuffer());
    const ext = f.name.toLowerCase().split(".").pop() ?? "";
    const office = ext === "doc" || ext === "docx" || ext === "pdf";
    if (office || looksLikeDocument(f.name, buf)) {
      if (!looksLikeDocument(f.name, buf)) { skipped.push(tr(`${f.name}：不是有效的 Word 或 PDF`, `${f.name}: not a valid Word or PDF file`)); continue; }
      next = [...next.filter(x => x.name !== f.name), { name: f.name, bytes: buf.length, base64: base64(buf) }];
      continue;
    }
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf); }
    catch { skipped.push(tr(`${f.name}：只支持文本、Word（.doc / .docx）和 PDF`, `${f.name}: only text, Word (.doc / .docx) and PDF`)); continue; }
    if (text.includes("\u0000")) { skipped.push(tr(`${f.name}：只支持文本、Word（.doc / .docx）和 PDF`, `${f.name}: only text, Word (.doc / .docx) and PDF`)); continue; }
    next = [...next.filter(x => x.name !== f.name), { name: f.name, bytes: buf.length, text }];
  }
  return { files: next, skipped };
}
