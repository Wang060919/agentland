// The Files tab: the conversation's workspace as a tree on the left and the open file on the right. The owner can
// add files (also by dropping them, folders included), make, rename and delete them: it is their disk too.
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { collectDropped, fromInput } from "../../market/lib/sell";
import { tr } from "../../shell/lib/i18n";
import { download, fileSize, joinPath, upload, work, type Entry } from "./api";
import { FileViewer, kindOf } from "./FileViewer";
import { filesChanged, openFile, setBench, useBench } from "./store";

/** The service's own notes about the computer's jobs: not the owner's files. */
const HIDDEN = new Set([".run"]);
const GLYPH: Record<string, string> = { image: "▧", pdf: "▤", docx: "▤", pptx: "▣", xlsx: "▦", csv: "▦", markdown: "¶", html: "◈", mermaid: "◇", audio: "♪", video: "▶", office: "▤", archive: "▪", code: "‹›" };

type Listing = Entry[] | "loading" | { error: string };
function useTree(session: string, rev: number) {
  const [lists, setLists] = useState<Record<string, Listing>>({});
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const openRef = useRef(open); openRef.current = open;
  const load = useCallback(async (dir: string) => {
    try { const r = await work.list(session, dir); setLists(l => ({ ...l, [dir]: r.entries.filter(e => dir || !HIDDEN.has(e.name)) })); }
    catch (e: any) { setLists(l => ({ ...l, [dir]: e.code === "not_found" ? [] : { error: e.message } })); }
  }, [session]);
  useEffect(() => { setLists({}); setOpen(new Set()); }, [session]);
  useEffect(() => { load(""); for (const d of openRef.current) load(d); }, [load, rev]);
  const toggle = (dir: string) => setOpen(prev => {
    const next = new Set(prev);
    if (next.has(dir)) next.delete(dir); else { next.add(dir); setLists(l => (l[dir] ? l : { ...l, [dir]: "loading" })); load(dir); }
    return next;
  });
  /** Show a file that is somewhere down the tree: open the folders above it. */
  const reveal = useCallback((path: string) => setOpen(prev => {
    const parts = path.split("/").slice(0, -1), next = new Set(prev);
    let changed = false;
    parts.forEach((_, i) => { const d = parts.slice(0, i + 1).join("/"); if (!next.has(d)) { next.add(d); changed = true; load(d); } });
    return changed ? next : prev;
  }), [load]);
  return { lists, open, toggle, reveal };
}

function NameBox({ initial, onDone }: { initial: string; onDone: (name: string | null) => void }) {
  return (
    <input autoFocus defaultValue={initial} aria-label={tr("名字", "Name")} spellCheck={false}
      onFocus={e => { const dot = initial.lastIndexOf("."); e.currentTarget.setSelectionRange(0, dot > 0 ? dot : initial.length); }}
      onBlur={e => onDone(e.currentTarget.value.trim() || null)}
      onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur(); if (e.key === "Escape") { e.currentTarget.value = ""; e.currentTarget.blur(); } e.stopPropagation(); }}
      className="min-w-0 flex-1 rounded border border-ink bg-card px-1.5 py-0.5 text-[12px] outline-none" />
  );
}

export function Files({ session }: { session: string }) {
  const bench = useBench(session);
  const { lists, open, toggle, reveal } = useTree(session, bench.rev);
  const [note, setNote] = useState<{ text: string; tone: "error" | "mute" } | null>(null);
  const [making, setMaking] = useState<null | { kind: "file" | "dir"; dir: string }>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [asking, setAsking] = useState<string | null>(null); // the file or folder the owner is being asked about deleting
  const [over, setOver] = useState<string | null>(null); // the folder files are being dragged over; "" is the top
  const picker = useRef<HTMLInputElement>(null), target = useRef("");
  const selected = bench.file;
  useEffect(() => { if (selected) reveal(selected); }, [selected, reveal]);

  const act = async (what: () => Promise<unknown>) => { setNote(null); try { await what(); filesChanged(session); } catch (e: any) { setNote({ text: e.message, tone: "error" }); } };
  const add = async (dir: string, items: { file: File; path: string }[]) => {
    if (!items.length) return;
    setNote({ text: tr(`正在放进工作区（${items.length} 个）…`, `Putting ${items.length} file${items.length > 1 ? "s" : ""} into the workspace…`), tone: "mute" });
    const r = await upload(session, dir, items, (done, total) => setNote({ text: tr(`正在放进工作区 ${done}/${total}…`, `Putting them into the workspace ${done}/${total}…`), tone: "mute" }));
    filesChanged(session);
    setNote(r.skipped.length ? { text: tr(`${r.saved.length} 个已放好；没放进去：`, `${r.saved.length} saved; left out: `) + r.skipped.slice(0, 4).map(s => tr(`${s.path}（${s.why}）`, `${s.path} (${s.why})`)).join(tr("、", ", ")), tone: "error" } : null);
    if (r.saved.length === 1) openFile(session, r.saved[0], { quiet: true });
  };
  const drop = (dir: string) => ({
    onDragOver: (e: DragEvent) => { if (!e.dataTransfer.types.includes("Files")) return; e.preventDefault(); e.stopPropagation(); setOver(dir); },
    onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null); },
    onDrop: async (e: DragEvent) => { if (!e.dataTransfer.types.includes("Files")) return; e.preventDefault(); e.stopPropagation(); setOver(null); add(dir, await collectDropped(e.dataTransfer)); },
  });
  const remove = (path: string) => {
    setAsking(null);
    act(async () => { await work.remove(session, path); if (selected && (selected === path || selected.startsWith(`${path}/`))) setBench(session, { file: null, dirty: false }); });
  };

  const rows = (dir: string, depth: number): JSX.Element[] => {
    const list = lists[dir], pad = { paddingLeft: 8 + depth * 13 };
    const out: JSX.Element[] = [];
    if (making?.dir === dir) out.push(
      <div key="__new" className="flex items-center gap-1.5 py-0.5 pr-2" style={pad}>
        <span className="w-4 shrink-0 text-center text-[11px] text-mute">{making.kind === "dir" ? "▸" : "＋"}</span>
        <NameBox initial={making.kind === "dir" ? tr("新文件夹", "new-folder") : "untitled.md"} onDone={name => {
          const kind = making.kind; setMaking(null);
          if (!name) return;
          const path = joinPath(dir, name);
          act(async () => { if (kind === "dir") await work.mkdir(session, path); else { await work.write(session, path, ""); openFile(session, path, { mode: "edit" }); } });
        }} />
      </div>);
    if (list === "loading" || list === undefined) return [...out, <div key="__l" className="py-1 text-[11.5px] text-mute" style={pad}>…</div>];
    if (!Array.isArray(list)) return [...out, <div key="__e" className="py-1 text-[11.5px] text-seal-deep" style={pad}>{list.error}</div>];
    for (const e of list) {
      const path = joinPath(dir, e.name), isDir = e.type === "dir", isOpen = open.has(path);
      out.push(
        <div key={path} {...(isDir ? drop(path) : {})} className={`group flex items-center gap-1.5 py-[3px] pr-1.5 text-[12.5px] ${selected === path ? "bg-rule font-semibold text-ink" : over === path ? "bg-seal/10" : "text-ink-2 hover:bg-rule/60"}`} style={pad}>
          {renaming === path ? (
            <><span className="w-4 shrink-0" /><NameBox initial={e.name} onDone={name => { setRenaming(null); if (name && name !== e.name) act(async () => { const r = await work.move(session, path, joinPath(dir, name)); if (selected === path) setBench(session, { file: r.path }); }); }} /></>
          ) : (
            <>
              <button type="button" onClick={() => (isDir ? toggle(path) : openFile(session, path))} title={e.type === "link" ? tr("这是一个链接", "This is a link") : path} className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
                <span className={`w-4 shrink-0 text-center text-[10.5px] ${isDir ? "text-ink-2" : "text-mute"}`}>{isDir ? (isOpen ? "▾" : "▸") : e.type === "link" ? "↗" : GLYPH[kindOf(e.name)]}</span>
                <span className="truncate">{e.name}</span>
              </button>
              {asking === path ? (
                // asked in the row itself: no dialog of the browser's, and nothing is deleted by one slip of the hand
                <span role="group" aria-label={tr(`删除 ${path}`, `Delete ${path}`)} className="flex shrink-0 items-center gap-1 text-[11px] font-normal">
                  <button type="button" autoFocus onClick={() => remove(path)} onKeyDown={ev => { if (ev.key === "Escape") setAsking(null); }} title={isDir ? tr(`删除文件夹「${path}」和里面的所有东西`, `Delete the folder “${path}” and everything in it`) : tr(`删除「${path}」`, `Delete “${path}”`)}
                    className="rounded bg-seal px-1.5 py-px font-bold text-card hover:bg-seal-deep">{isDir ? tr("连里面全删", "Delete all") : tr("删除", "Delete")}</button>
                  <button type="button" onClick={() => setAsking(null)} className="rounded border border-line bg-card px-1.5 py-px text-ink-2 hover:text-ink">{tr("不删", "Keep")}</button>
                </span>
              ) : (
                <>
                  <span className="num shrink-0 text-[10.5px] text-mute group-focus-within:hidden group-hover:hidden">{isDir ? "" : fileSize(e.bytes)}</span>
                  <span className="hidden shrink-0 items-center gap-0.5 group-focus-within:flex group-hover:flex">
                    {isDir && <button type="button" onClick={() => { if (!isOpen) toggle(path); setMaking({ kind: "file", dir: path }); }} title={tr("在里面新建文件", "New file inside")} aria-label={tr(`在 ${path} 里新建文件`, `New file in ${path}`)} className="grid size-5 place-items-center rounded text-[12px] text-mute hover:bg-card hover:text-ink">＋</button>}
                    {!isDir && <button type="button" onClick={() => download(session, path).catch(err => setNote({ text: err.message, tone: "error" }))} title={tr("下载", "Download")} aria-label={tr(`下载 ${path}`, `Download ${path}`)} className="grid size-5 place-items-center rounded text-[12px] text-mute hover:bg-card hover:text-ink">↓</button>}
                    <button type="button" onClick={() => setRenaming(path)} title={tr("改名", "Rename")} aria-label={tr(`给 ${path} 改名`, `Rename ${path}`)} className="grid size-5 place-items-center rounded text-[11px] text-mute hover:bg-card hover:text-ink">✎</button>
                    <button type="button" onClick={() => setAsking(path)} title={tr("删除", "Delete")} aria-label={tr(`删除 ${path}`, `Delete ${path}`)} className="grid size-5 place-items-center rounded text-[13px] text-mute hover:bg-card hover:text-seal-deep">×</button>
                  </span>
                </>
              )}
            </>
          )}
        </div>);
      if (isDir && isOpen) out.push(...rows(path, depth + 1));
    }
    if (!list.length && depth > 0) out.push(<div key="__0" className="py-0.5 text-[11.5px] text-mute" style={{ paddingLeft: 8 + depth * 13 + 22 }}>{tr("空的", "Empty")}</div>);
    return out;
  };
  const top = lists[""], empty = Array.isArray(top) && !top.length && !making;
  const small = "grid size-6 place-items-center rounded text-[13px] text-mute hover:bg-rule hover:text-ink";
  return (
    <div className="@container flex h-full min-h-0">
      <div {...drop("")} className={`min-h-0 w-full shrink-0 flex-col border-line @[560px]:w-[220px] @[560px]:border-r ${selected ? "hidden @[560px]:flex" : "flex"} ${over === "" ? "bg-seal/5" : ""}`}>
        <div className="flex shrink-0 items-center gap-0.5 border-b border-line px-2 py-1">
          <span className="flex-1 truncate text-[11.5px] font-semibold text-mute">{tr("工作区 /work", "Workspace /work")}</span>
          <button type="button" className={small} onClick={() => setMaking({ kind: "file", dir: "" })} title={tr("新建文件", "New file")} aria-label={tr("新建文件", "New file")}>＋</button>
          <button type="button" className={small} onClick={() => setMaking({ kind: "dir", dir: "" })} title={tr("新建文件夹", "New folder")} aria-label={tr("新建文件夹", "New folder")}>▸</button>
          <button type="button" className={small} onClick={() => { target.current = ""; picker.current?.click(); }} title={tr("从电脑里添加文件（也可以直接拖进来）", "Add files from your computer (or drop them here)")} aria-label={tr("添加文件", "Add files")}>↑</button>
          <button type="button" className={small} onClick={() => filesChanged(session)} title={tr("刷新", "Refresh")} aria-label={tr("刷新", "Refresh")}>⟳</button>
          <input ref={picker} type="file" multiple className="hidden" onChange={e => { add(target.current, fromInput(e.target.files)); e.target.value = ""; }} />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
          {rows("", 0)}
          {empty && <p className="px-4 py-6 text-center text-[12px] leading-relaxed text-mute">{tr("工作区还是空的。把文件或文件夹拖到这里，或者直接让 Agent 开工，它写的东西都会出现在这里。", "The workspace is empty. Drop files or folders here, or just set the agent to work: what it writes shows up here.")}</p>}
        </div>
        {note && <div role={note.tone === "error" ? "alert" : "status"} className={`shrink-0 border-t border-line px-2.5 py-1.5 text-[11.5px] leading-snug ${note.tone === "error" ? "text-seal-deep" : "text-mute"}`}>{note.text}</div>}
      </div>
      <div className={`min-h-0 min-w-0 flex-1 flex-col ${selected ? "flex" : "hidden @[560px]:flex"}`}>
        {selected
          ? <FileViewer key={`${session}/${selected}`} session={session} path={selected} onClose={() => setBench(session, { file: null, dirty: false })} />
          : <div className="grid h-full place-items-center px-6 text-center text-[12.5px] leading-relaxed text-mute"><div>{tr("点左边的文件打开它。代码可以直接改，Word、PPT、Excel、PDF 和图片在这里预览。", "Pick a file on the left. Code can be edited in place; Word, PowerPoint, Excel, PDF and pictures are previewed here.")}<br />{tr("Agent 改过的文件可以切到「改动」对比。", "For a file the agent changed, switch to Changes to compare.")}</div></div>}
      </div>
    </div>
  );
}
