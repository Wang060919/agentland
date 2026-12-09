// One file of the workspace, shown the way its kind is best looked at: code in an editor, a document as its pages,
// a table as a grid, a picture to zoom into, a web page as a page. Text files can be edited and saved, and a file
// the agent changed can be compared with what it was.
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { tr } from "../../shell/lib/i18n";
import { download, fileName, fileSize, LIMITS, parentOf, useBlobUrl, work } from "./api";
import { filesChanged, setBench, useBench, type FileMode } from "./store";
import { Busy, DocxView, PdfView, PptxView, SheetView } from "./viewers/Docs";
import { Guard } from "./Guard";
import { imageTypeOf } from "./viewers/ImageView";
import { Md } from "./Md";

const CodeView = lazy(() => import("./viewers/CodeView"));
const ImageView = lazy(() => import("./viewers/ImageView"));

type Kind = "image" | "pdf" | "docx" | "pptx" | "xlsx" | "csv" | "markdown" | "html" | "mermaid" | "audio" | "video" | "code" | "office" | "archive";
const MEDIA: Record<string, string> = { mp3: "audio/mpeg", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg", flac: "audio/flac", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime" };
export function kindOf(path: string): Kind {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (imageTypeOf(path)) return "image";
  if (ext === "pdf") return "pdf";
  if (ext === "docx") return "docx";
  if (ext === "pptx") return "pptx";
  if (ext === "xlsx") return "xlsx";
  if (ext === "csv" || ext === "tsv") return "csv";
  if (ext === "md" || ext === "markdown" || ext === "mdx") return "markdown";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "mmd" || ext === "mermaid") return "mermaid";
  if (MEDIA[ext]) return MEDIA[ext].startsWith("audio") ? "audio" : "video";
  if (/^(doc|ppt|xls|key|pages|numbers|odt|ods|odp)$/.test(ext)) return "office";
  if (/^(zip|gz|tgz|tar|7z|rar|bz2|xz|dmg|exe|bin|so|dylib|wasm|sqlite|db|parquet|onnx|pt|pkl|npy|npz|woff2?|ttf|otf|class|jar|pyc)$/.test(ext)) return "archive";
  return "code";
}
/** Kinds that are text underneath: they have a source that can be edited, and a comparison. */
const TEXT = new Set<Kind>(["code", "markdown", "html", "mermaid", "csv"]);
/** Kinds drawn from their source: "view" shows the drawing, "edit" the source. */
const DRAWN = new Set<Kind>(["markdown", "html", "mermaid", "csv"]);

function decode(bytes: Uint8Array): string | null {
  if (bytes.subarray(0, 8000).includes(0)) return null;
  for (const enc of ["utf-8", "gb18030"]) { try { return new TextDecoder(enc, { fatal: true }).decode(bytes); } catch { /* the next one */ } }
  return new TextDecoder("utf-8").decode(bytes);
}

const Center = ({ children }: { children: ReactNode }) => <div className="grid h-full place-items-center px-6 text-center text-[12.5px] leading-relaxed text-mute"><div>{children}</div></div>;
const pill = (on: boolean) => `rounded px-2 py-0.5 text-[11.5px] font-semibold ${on ? "bg-card text-ink shadow-sm" : "text-mute hover:text-ink"}`;
const tool = "rounded-md border border-line px-2 py-1 text-[11.5px] font-semibold text-ink-2 hover:border-ink hover:text-ink disabled:opacity-40";

type Loaded = { path: string; bytes: Uint8Array; text: string | null; mtime: number; size: number };
/** A diagram's source as the Markdown renderer wants it: a fenced block that names what it is. */
const fenced = (what: string, body: string) => ["```" + what, body, "```"].join("\n");

export function FileViewer({ session, path, onClose }: { session: string; path: string; onClose?: () => void }) {
  const bench = useBench(session);
  const kind = kindOf(path);
  const [file, setFile] = useState<Loaded | null>(null);
  const [problem, setProblem] = useState<{ text: string; canSave: boolean } | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [original, setOriginal] = useState<string | null | undefined>(undefined); // undefined: the agent never changed it
  const [saving, setSaving] = useState(false);
  const [stale, setStale] = useState(false); // changed on disk while the owner has unsaved edits
  const [note, setNote] = useState<string | null>(null);
  const draftRef = useRef(draft); draftRef.current = draft;
  const dirty = draft !== null && file?.path === path && draft !== file.text;

  useEffect(() => { setBench(session, { dirty }); }, [session, dirty]);
  useEffect(() => () => setBench(session, { dirty: false }), [session]);
  useEffect(() => { setDraft(null); setStale(false); setNote(null); setOriginal(undefined); setProblem(null); }, [session, path]);

  // Read it, and read it again whenever the workspace's files change; unsaved edits are never replaced.
  useEffect(() => {
    const abort = new AbortController();
    (async () => {
      try {
        const peek = await work.peek(session, path, 16, abort.signal);
        if (file?.path === path && peek.mtime === file.mtime && peek.size === file.size) return;
        if (draftRef.current !== null && file?.path === path && draftRef.current !== file.text) { setStale(true); return; }
        const limit = TEXT.has(kind) ? LIMITS.edit : LIMITS.whole;
        if (kind === "office" || kind === "archive") { setFile({ path, bytes: new Uint8Array(), text: null, mtime: peek.mtime, size: peek.size }); return; }
        if (peek.size > limit) { setFile(null); setProblem({ text: tr(`这个文件有 ${fileSize(peek.size)}，在这里打开太大了。`, `This file is ${fileSize(peek.size)}: too large to open here.`), canSave: peek.size <= LIMITS.whole }); return; }
        const bytes = await work.read(session, path, abort.signal);
        const text = TEXT.has(kind) ? decode(bytes) : null;
        setFile({ path, bytes, text, mtime: peek.mtime, size: bytes.length }); setProblem(null); setDraft(null); setStale(false);
      } catch (e: any) { if (!abort.signal.aborted) { setFile(null); setProblem({ text: e.message, canSave: false }); } }
    })();
    return () => abort.abort();
  }, [session, path, bench.rev, kind]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let alive = true;
    if (TEXT.has(kind)) work.original(session, path).then(r => { if (alive) setOriginal(r.changed ? r.original ?? "" : undefined); }, () => {});
    return () => { alive = false; };
  }, [session, path, bench.rev, kind]);

  const mode: FileMode = bench.mode === "diff" && original === undefined ? "view" : bench.mode;
  const setMode = (m: FileMode) => setBench(session, { mode: m });
  const save = useCallback(async () => {
    const text = draftRef.current;
    if (text === null || saving) return;
    setSaving(true); setNote(null);
    try {
      await work.write(session, path, text);
      const peek = await work.peek(session, path, 16);
      setFile({ path, bytes: new TextEncoder().encode(text), text, mtime: peek.mtime, size: peek.size });
      setDraft(null); setStale(false); filesChanged(session);
    } catch (e: any) { setNote(tr(`没存上：${e.message}`, `Not saved: ${e.message}`)); }
    setSaving(false);
  }, [session, path, saving]);
  const reload = () => { setDraft(null); setStale(false); setFile(null); filesChanged(session); };
  const get = () => download(session, path).catch(e => setNote(e.message));

  const loaded = file?.path === path ? file : null;
  const text = loaded?.text ?? null, isText = TEXT.has(kind) && text !== null;
  const shown = draft ?? text ?? "";
  const mediaUrl = useBlobUrl((kind === "audio" || kind === "video") && loaded ? loaded.bytes : null, MEDIA[path.split(".").pop()!.toLowerCase()] ?? "application/octet-stream");

  let body: ReactNode;
  if (problem) body = <Center><p className="text-ink-2">{problem.text}</p>{problem.canSave && <button type="button" onClick={get} className={`${tool} mt-3`}>{tr("下载到本地", "Download it")}</button>}</Center>;
  else if (!loaded) body = <Busy />;
  else if (kind === "office") body = <Center><p className="text-ink-2">{tr("这是旧版 Office 或 iWork 格式，浏览器里画不出来。", "This is an older Office or iWork format that a browser cannot draw.")}</p><p className="mt-1">{tr("可以让 Agent 把它另存为 .docx / .pptx / .xlsx 或 PDF，或者下载下来看。", "Ask the agent to save it as .docx, .pptx, .xlsx or PDF, or download it.")}</p><button type="button" onClick={get} className={`${tool} mt-3`}>{tr(`下载（${fileSize(loaded.size)}）`, `Download (${fileSize(loaded.size)})`)}</button></Center>;
  else if (kind === "archive" || (TEXT.has(kind) && text === null)) body = <Center><p className="text-ink-2">{tr("这不是能直接看的文件。", "This is not a file that can be looked at directly.")}</p><p className="mt-1">{tr("可以让 Agent 用代码打开它，或者下载下来。", "Ask the agent to open it with code, or download it.")}</p><button type="button" onClick={get} className={`${tool} mt-3`}>{tr(`下载（${fileSize(loaded.size)}）`, `Download (${fileSize(loaded.size)})`)}</button></Center>;
  else if (kind === "image") body = <ImageView bytes={loaded.bytes} path={path} />;
  else if (kind === "pdf") body = <PdfView bytes={loaded.bytes} />;
  else if (kind === "docx") body = <DocxView bytes={loaded.bytes} />;
  else if (kind === "pptx") body = <PptxView bytes={loaded.bytes} />;
  else if (kind === "xlsx") body = <SheetView bytes={loaded.bytes} name={path} />;
  else if (kind === "audio") body = <Center><audio controls src={mediaUrl ?? undefined} className="w-[min(100%,420px)]" /></Center>;
  else if (kind === "video") body = <div className="grid h-full place-items-center bg-stage"><video controls src={mediaUrl ?? undefined} className="max-h-full max-w-full" /></div>;
  else if (mode === "diff" && original !== undefined) body = <CodeView session={session} path={path} value={shown} original={original ?? ""} />;
  else if (mode === "view" && DRAWN.has(kind)) {
    body = kind === "csv" ? <SheetView text={shown} name={path} />
      : kind === "html" ? <iframe title={fileName(path)} sandbox="allow-scripts" srcDoc={shown} className="h-full w-full border-0 bg-white" />
      : <div className="h-full overflow-auto bg-card"><div className="mx-auto max-w-[780px] px-6 py-5 text-[14px] leading-relaxed"><Md session={session} base={parentOf(path)} text={kind === "mermaid" ? fenced("mermaid", shown) : shown} /></div></div>;
  } else body = <CodeView session={session} path={path} value={shown} line={bench.line} onChange={v => setDraft(v)} onSave={save} />;

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line bg-paper/70 px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate text-[12.5px]" title={path}>
          {path.includes("/") && <span className="text-mute">{path.slice(0, path.lastIndexOf("/") + 1)}</span>}<span className="font-semibold text-ink">{fileName(path)}</span>
          {dirty && <span className="ml-1.5 text-seal" title={tr("有没保存的修改", "Unsaved changes")}>●</span>}
          {loaded && !dirty && <span className="num ml-2 text-[11px] text-mute">{fileSize(loaded.size)}</span>}
        </span>
        {isText && (DRAWN.has(kind) || original !== undefined) && (
          <span className="flex shrink-0 rounded-md bg-rule p-0.5">
            {DRAWN.has(kind) && <button type="button" className={pill(mode === "view")} onClick={() => setMode("view")}>{tr("预览", "Preview")}</button>}
            <button type="button" className={pill(DRAWN.has(kind) ? mode === "edit" : mode !== "diff")} onClick={() => setMode(DRAWN.has(kind) ? "edit" : "view")}>{DRAWN.has(kind) ? tr("源码", "Source") : tr("代码", "Code")}</button>
            {original !== undefined && <button type="button" className={pill(mode === "diff")} onClick={() => setMode("diff")} title={tr("和 Agent 动它之前比", "Compared with before the agent touched it")}>{tr("改动", "Changes")}</button>}
          </span>
        )}
        {dirty && <button type="button" onClick={save} disabled={saving} className="shrink-0 rounded-md border border-ink bg-ink px-2.5 py-1 text-[11.5px] font-bold text-card disabled:opacity-50" title={tr("保存（⌘S / Ctrl+S）", "Save (⌘S / Ctrl+S)")}>{saving ? tr("保存中", "Saving") : tr("保存", "Save")}</button>}
        <button type="button" onClick={get} className={`${tool} shrink-0`} title={tr("下载到本地", "Download")} aria-label={tr(`下载 ${fileName(path)}`, `Download ${fileName(path)}`)}>↓</button>
        {onClose && <button type="button" onClick={() => { if (!dirty || window.confirm(tr("有没保存的修改，确定关掉？", "There are unsaved changes. Close anyway?"))) { setDraft(null); onClose(); } }} className={`${tool} shrink-0`} aria-label={tr("关闭文件", "Close the file")}>×</button>}
      </div>
      {stale && <div role="status" className="flex shrink-0 items-center gap-2 border-b border-wait/40 bg-wait/10 px-3 py-1.5 text-[12px] text-ink-2">{tr("这个文件在磁盘上变了（可能是 Agent 改的），你这里还有没保存的修改。", "This file changed on disk (the agent may have edited it), and you have unsaved changes here.")}<button type="button" onClick={reload} className="font-semibold text-seal underline underline-offset-2">{tr("放弃我的修改，载入新的", "Drop mine and load the new one")}</button></div>}
      {note && <div role="alert" className="shrink-0 border-b border-seal/30 bg-seal/5 px-3 py-1.5 text-[12px] text-seal-deep">{note}</div>}
      <div className="min-h-0 flex-1"><Guard resetKey={`${path}\n${mode}\n${bench.rev}`}><Suspense fallback={<Busy />}>{body}</Suspense></Guard></div>
    </div>
  );
}
