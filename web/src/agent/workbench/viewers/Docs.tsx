// Office files and PDFs from the workspace, drawn in the page by open-source libraries, each fetched only when a
// file of its kind is first opened: PDF.js (Mozilla), docx-preview, pptx-preview and read-excel-file.
//
// A document can come from anywhere (the agent may have downloaded it). The libraries build page elements from the
// file's own content and run none of its code; on top of that, `guard` below takes away what could still reach
// outside: links are opened only on a click, in a new tab, and a picture kept on another site is not loaded.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { tr } from "../../../shell/lib/i18n";

const Note = ({ children, tone = "mute" }: { children: ReactNode; tone?: "mute" | "error" }) => <div className={`grid h-full place-items-center px-6 text-center text-[12.5px] leading-relaxed ${tone === "error" ? "text-seal-deep" : "text-mute"}`}><div>{children}</div></div>;
export const Busy = ({ what }: { what?: string }) => <Note>{what ?? tr("打开中…", "Opening…")}</Note>;
const failed = (e: unknown) => tr(`这个文件打不开：${(e as Error)?.message || e}`, `This file could not be opened: ${(e as Error)?.message || e}`);

/** Keep what a rendered document may do to this page: no scripts or frames, no remote pictures, links only by a click. */
function guard(root: HTMLElement) {
  const scrub = (el: Element) => {
    for (const bad of el.querySelectorAll("script, iframe, object, embed, link, meta, base, form")) bad.remove();
    for (const img of el.querySelectorAll<HTMLImageElement | SVGImageElement>("img, image")) {
      const src = img.getAttribute("src") ?? img.getAttribute("href") ?? img.getAttribute("xlink:href") ?? "";
      if (src && !/^(data:|blob:)/i.test(src)) { img.removeAttribute("src"); img.removeAttribute("href"); img.removeAttribute("xlink:href"); }
    }
  };
  scrub(root);
  const seen = new MutationObserver(list => { for (const m of list) for (const n of m.addedNodes) if (n instanceof Element) { if (/^(SCRIPT|IFRAME|OBJECT|EMBED|LINK|META|BASE|FORM)$/.test(n.tagName)) n.remove(); else scrub(n); } });
  seen.observe(root, { childList: true, subtree: true });
  const click = (e: MouseEvent) => {
    const a = (e.target as Element | null)?.closest?.("a");
    if (!a) return;
    e.preventDefault(); e.stopPropagation();
    const href = a.getAttribute("href") ?? "";
    if (/^https?:\/\//i.test(href) && window.confirm(tr(`打开这个链接？\n${href}`, `Open this link?\n${href}`))) window.open(href, "_blank", "noopener,noreferrer");
  };
  root.addEventListener("click", click, true);
  return () => { seen.disconnect(); root.removeEventListener("click", click, true); };
}

// ─────────────── PDF ───────────────

// Character maps and the standard fonts: a PDF that names a font without carrying it (common for Chinese ones made
// by a script) cannot be drawn without them. They are part of the site, fetched one by one as a document asks.
const cmaps = import.meta.glob("/node_modules/pdfjs-dist/cmaps/*.bcmap", { query: "?url", import: "default" }) as Record<string, () => Promise<string>>;
const fonts = import.meta.glob("/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}", { query: "?url", import: "default" }) as Record<string, () => Promise<string>>;
class BundledData {
  constructor(_: unknown) { /* the addresses pdf.js would use are not needed */ }
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const table = kind === "cMapUrl" ? cmaps : kind === "standardFontDataUrl" ? fonts : {};
    const key = Object.keys(table).find(k => k.endsWith(`/${filename}`));
    if (!key) throw new Error(`${filename} is not bundled`);
    return new Uint8Array(await (await fetch(await table[key]())).arrayBuffer());
  }
}
type PdfDoc = { numPages: number; getPage: (n: number) => Promise<any>; destroy: () => Promise<void> };
let pdfjs: Promise<typeof import("pdfjs-dist")> | null = null;
const loadPdfjs = () => (pdfjs ??= Promise.all([import("pdfjs-dist"), import("pdfjs-dist/build/pdf.worker.min.mjs?url")]).then(([lib, worker]) => { lib.GlobalWorkerOptions.workerSrc = worker.default; return lib; }));

function PdfPage({ doc, n, width }: { doc: PdfDoc; n: number; width: number }) {
  const box = useRef<HTMLDivElement>(null), canvas = useRef<HTMLCanvasElement>(null);
  const [ratio, setRatio] = useState(1.414);
  const [near, setNear] = useState(n <= 2);
  useEffect(() => {
    const el = box.current;
    if (!el || near) return;
    const io = new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) setNear(true); }, { rootMargin: "600px" });
    io.observe(el);
    return () => io.disconnect();
  }, [near]);
  useEffect(() => {
    if (!near || width < 40) return;
    let task: { cancel: () => void; promise: Promise<void> } | null = null, alive = true;
    (async () => {
      const page = await doc.getPage(n);
      if (!alive || !canvas.current) return;
      const base = page.getViewport({ scale: 1 }), dpr = Math.min(window.devicePixelRatio || 1, 2);
      setRatio(base.height / base.width);
      const viewport = page.getViewport({ scale: (width / base.width) * dpr });
      const c = canvas.current;
      c.width = Math.floor(viewport.width); c.height = Math.floor(viewport.height);
      task = page.render({ canvas: c, viewport });
      await task!.promise.catch(() => {});
    })().catch(() => {});
    return () => { alive = false; task?.cancel(); };
  }, [doc, n, near, width]);
  return <div ref={box} className="mx-auto overflow-hidden rounded-sm bg-white shadow-[0_1px_6px_rgba(28,25,17,0.18)]" style={{ width, height: Math.round(width * ratio) }}><canvas ref={canvas} className="block h-full w-full" /></div>;
}
export function PdfView({ bytes }: { bytes: Uint8Array }) {
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const frame = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  useEffect(() => {
    // the document is closed through the task that loaded it (pdf.js 6 has no destroy() on the document itself)
    let alive = true, task: { promise: Promise<unknown>; destroy(): Promise<void> } | null = null;
    setDoc(null); setError(null);
    loadPdfjs().then(lib => { if (!alive) return null; task = lib.getDocument({ data: bytes.slice(), cMapUrl: "cmaps/", cMapPacked: true, standardFontDataUrl: "fonts/", useWorkerFetch: false, BinaryDataFactory: BundledData, isEvalSupported: false } as any); return task!.promise; })
      .then(d => { if (alive && d) setDoc(d as unknown as PdfDoc); }, e => { if (alive) setError(failed(e)); });
    return () => { alive = false; task?.destroy().catch(() => {}); };
  }, [bytes]);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRoom(el.clientWidth));
    ro.observe(el); setRoom(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const width = Math.max(120, Math.round((room - 32) * zoom));
  return (
    <div className="relative flex h-full min-h-0 flex-col bg-rule/60">
      <div ref={frame} className="min-h-0 flex-1 overflow-auto p-4">
        {error ? <Note tone="error">{error}</Note> : !doc ? <Busy /> : <div className="space-y-3">{Array.from({ length: doc.numPages }, (_, i) => <PdfPage key={i} doc={doc} n={i + 1} width={width} />)}</div>}
      </div>
      {doc && <Zoom value={zoom} onChange={setZoom} extra={tr(`${doc.numPages} 页`, `${doc.numPages} pages`)} />}
    </div>
  );
}
function Zoom({ value, onChange, extra }: { value: number; onChange: (v: number) => void; extra?: string }) {
  const step = (d: number) => onChange(Math.min(3, Math.max(0.4, Math.round((value + d) * 10) / 10)));
  const b = "grid size-6 place-items-center rounded text-[14px] font-bold text-ink-2 hover:bg-rule";
  return (
    <div className="absolute bottom-3 right-4 flex items-center gap-0.5 rounded-lg border border-line bg-card/95 px-1 py-0.5 text-[11.5px] shadow-sm">
      {extra && <span className="px-1.5 text-mute">{extra}</span>}
      <button type="button" className={b} onClick={() => step(-0.2)} aria-label={tr("缩小", "Zoom out")}>−</button>
      <button type="button" className="num min-w-[42px] rounded px-1 py-0.5 text-ink-2 hover:bg-rule" onClick={() => onChange(1)} title={tr("适合宽度", "Fit the width")}>{Math.round(value * 100)}%</button>
      <button type="button" className={b} onClick={() => step(0.2)} aria-label={tr("放大", "Zoom in")}>+</button>
    </div>
  );
}

// ─────────────── Word ───────────────

/** A length as Word's pages are sized ("595.3pt", "21cm", "794px") in CSS pixels. */
const cssPx = (v: string) => { const m = /^([\d.]+)(pt|px|cm|mm|in)?$/.exec(v.trim()); const n = m ? Number(m[1]) : 0; return n * ({ pt: 96 / 72, px: 1, cm: 96 / 2.54, mm: 96 / 25.4, in: 96 } as Record<string, number>)[m?.[2] ?? "px"]; };
export function DocxView({ bytes }: { bytes: Uint8Array }) {
  const frame = useRef<HTMLDivElement>(null), host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"busy" | "ready" | string>("busy");
  const [room, setRoom] = useState(0);
  const [page, setPage] = useState(0); // the page's width as the document sets it
  const [zoom, setZoom] = useState(1);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let alive = true;
    setState("busy"); setPage(0); el.replaceChildren();
    const off = guard(el);
    import("docx-preview").then(lib => lib.renderAsync(new Blob([bytes]), el, el, { className: "docx", inWrapper: true, breakPages: true, useBase64URL: true, renderAltChunks: false, renderComments: false, experimental: true, ignoreLastRenderedPageBreak: false }))
      .then(() => { if (!alive) return; setPage(cssPx(el.querySelector<HTMLElement>("section.docx")?.style.width ?? "") || 794); setState("ready"); }, e => { if (alive) setState(failed(e)); });
    return () => { alive = false; off(); };
  }, [bytes]);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRoom(el.clientWidth));
    ro.observe(el); setRoom(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  // a page is shown whole: as wide as the pane allows, never larger than it is on paper unless asked
  const fit = page && room ? Math.min(1, (room - 32) / page) : 1;
  return (
    <div className="relative flex h-full min-h-0 flex-col bg-rule/60">
      <div ref={frame} className="min-h-0 flex-1 overflow-auto">
        {state === "busy" && <div className="absolute inset-0"><Busy /></div>}
        {state !== "busy" && state !== "ready" && <Note tone="error">{state}</Note>}
        <div ref={host} style={{ zoom: fit * zoom }} className={`docx-host ${state === "ready" ? "" : "invisible"}`} />
      </div>
      {state === "ready" && <Zoom value={zoom} onChange={setZoom} />}
    </div>
  );
}

// ─────────────── slides ───────────────

export function PptxView({ bytes }: { bytes: Uint8Array }) {
  const frame = useRef<HTMLDivElement>(null), host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"busy" | "ready" | string>("busy");
  const [room, setRoom] = useState(0);
  useEffect(() => {
    const el = frame.current;
    if (!el) return;
    let timer: number | undefined;
    const ro = new ResizeObserver(() => { window.clearTimeout(timer); timer = window.setTimeout(() => setRoom(Math.round(el.clientWidth / 40) * 40), 150); });
    ro.observe(el); setRoom(Math.round(el.clientWidth / 40) * 40);
    return () => { ro.disconnect(); window.clearTimeout(timer); };
  }, []);
  useEffect(() => {
    const el = host.current;
    if (!el || room < 160) return;
    let alive = true, shown: { destroy: () => void } | null = null;
    setState("busy"); el.replaceChildren();
    const off = guard(el), width = Math.min(room - 32, 1100);
    import("pptx-preview").then(lib => {
      if (!alive) return;
      // no height: the slides are listed one under another at their own proportions, and the pane scrolls
      const p = lib.init(el, { width, mode: "list" });
      shown = p;
      return p.preview(bytes.slice().buffer);
    }).then(() => { if (alive) setState("ready"); }, e => { if (alive) setState(failed(e)); });
    return () => { alive = false; off(); try { shown?.destroy(); } catch { /* already gone */ } };
  }, [bytes, room]);
  return (
    <div ref={frame} className="relative h-full min-h-0 overflow-auto bg-stage-2 p-4">
      {state === "busy" && <div className="absolute inset-0"><Note><span className="text-cream-dim">{tr("打开中…", "Opening…")}</span></Note></div>}
      {state !== "busy" && state !== "ready" && <Note tone="error">{state}</Note>}
      <div ref={host} className={`pptx-host mx-auto w-fit ${state === "ready" ? "" : "invisible"}`} />
    </div>
  );
}

// ─────────────── spreadsheets ───────────────

type Cell = string | number | boolean | Date | null;
type Sheet = { name: string; rows: Cell[][] };
const MAX_ROWS = 2000, MAX_COLS = 80;
/** Comma-, tab- or semicolon-separated text into rows; quotes may hold the separator and line breaks. */
export function parseDelimited(text: string, name = ""): Cell[][] {
  const first = text.slice(0, 4000).split(/\r?\n/)[0] ?? "";
  const sep = /\.tsv$/i.test(name) ? "\t" : [",", "\t", ";"].map(s => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += ch; }
    else if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; if (rows.length > MAX_ROWS) break; }
    else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
const letters = (i: number) => { let s = ""; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const show = (v: Cell) => (v == null ? "" : v instanceof Date ? (v.getHours() || v.getMinutes() ? v.toLocaleString() : v.toLocaleDateString()) : typeof v === "boolean" ? (v ? "TRUE" : "FALSE") : String(v));

export function SheetView({ bytes, text, name }: { bytes?: Uint8Array; text?: string; name: string }) {
  const [sheets, setSheets] = useState<Sheet[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [at, setAt] = useState(0);
  useEffect(() => {
    let alive = true;
    setSheets(null); setError(null); setAt(0);
    if (text !== undefined) { setSheets([{ name: "", rows: parseDelimited(text, name) }]); return; }
    import("read-excel-file/browser").then(lib => lib.default(new Blob([bytes!])))
      .then(all => { if (alive) setSheets(all.map(s => ({ name: s.sheet, rows: s.data as Cell[][] }))); }, e => { if (alive) setError(failed(e)); });
    return () => { alive = false; };
  }, [bytes, text, name]);
  const sheet = sheets?.[at];
  const { rows, cols, more } = useMemo(() => {
    const all = sheet?.rows ?? [];
    const rows = all.slice(0, MAX_ROWS), cols = Math.min(MAX_COLS, rows.reduce((n, r) => Math.max(n, r.length), 0));
    return { rows, cols, more: all.length > MAX_ROWS ? all.length - MAX_ROWS : 0 };
  }, [sheet]);
  if (error) return <Note tone="error">{error}</Note>;
  if (!sheets) return <Busy />;
  if (!sheet || !rows.length) return <Note>{tr("这张表是空的", "This sheet is empty")}</Note>;
  return (
    <div className="flex h-full min-h-0 flex-col bg-card">
      <div className="min-h-0 flex-1 overflow-auto">
        <table className="num border-separate border-spacing-0 text-[12px]">
          <thead><tr><th className="sticky left-0 top-0 z-20 w-10 border-b border-r border-line bg-rule" />{Array.from({ length: cols }, (_, c) => <th key={c} className="sticky top-0 z-10 min-w-[72px] border-b border-r border-line bg-rule px-2 py-1 text-center font-semibold text-mute">{letters(c)}</th>)}</tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td className="sticky left-0 z-10 border-b border-r border-line bg-rule px-1.5 py-1 text-center text-[11px] text-mute">{i + 1}</td>
                {Array.from({ length: cols }, (_, c) => { const v = r[c] ?? null; return <td key={c} className={`max-w-[320px] truncate border-b border-r border-line px-2 py-1 ${typeof v === "number" ? "text-right" : ""} ${i === 0 ? "font-semibold text-ink" : "text-ink-2"}`} title={show(v).length > 40 ? show(v) : undefined}>{show(v)}</td>; })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-line bg-paper px-2 py-1 text-[11.5px]">
        {sheets.length > 1 || sheets[0].name ? sheets.map((s, i) => <button key={i} type="button" onClick={() => setAt(i)} className={`shrink-0 rounded px-2 py-0.5 ${i === at ? "bg-card font-semibold text-ink shadow-sm" : "text-mute hover:text-ink"}`}>{s.name || tr("表", "Sheet")}</button>) : null}
        <span className="ml-auto shrink-0 px-1 text-mute">{tr(`${sheet.rows.length} 行`, `${sheet.rows.length} rows`)}{more ? tr(`，只显示前 ${MAX_ROWS} 行`, `, the first ${MAX_ROWS} shown`) : ""}</span>
      </div>
    </div>
  );
}
