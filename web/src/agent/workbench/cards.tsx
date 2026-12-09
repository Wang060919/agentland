// What the agent's work on its computer looks like in the conversation: compact cards drawn from each tool's own
// result (agent/coding.mjs), each a click away from the real thing in the workbench — the file, the terminal, the
// browser, the running app.
import { useState, type ReactNode } from "react";
import type { ToolView, WorkspaceFile } from "../lib/chat";
import { tr } from "../../shell/lib/i18n";
import { WorkspaceImage } from "../components/WorkspaceImage";
import { download, fileName, fileSize } from "./api";
import { Md } from "./Md";
import { PlanList } from "./Overview";
import { openFile, showBrowser, showPreview, showTab, showTerminal } from "./store";

type View<K extends ToolView["kind"]> = Extract<ToolView, { kind: K }>;
const link = "font-semibold text-seal underline underline-offset-2 hover:text-seal-deep";
const Line = ({ children }: { children: ReactNode }) => <div className="rise text-[12.5px] leading-relaxed text-ink-2">{children}</div>;
const Path = ({ session, path, line, mode }: { session: string; path: string; line?: number | null; mode?: "view" | "diff" }) => (
  <button type="button" onClick={() => openFile(session, path, { line: line ?? null, mode })} title={tr("在工作台里打开", "Open in the workbench")} className="num max-w-full truncate text-left font-semibold text-ink underline decoration-line underline-offset-2 hover:decoration-ink">{path}</button>
);

/** Files as tiles: pictures as pictures, the rest by name. A click opens one in the workbench. */
export function FileTiles({ session, files, version = "" }: { session: string; files: WorkspaceFile[]; version?: string }) {
  const [problem, setProblem] = useState<string | null>(null);
  const pictures = files.filter(f => f.image), others = files.filter(f => !f.image);
  if (!files.length) return null;
  return (
    <div className="space-y-1.5">
      {pictures.length > 0 && <div className="flex flex-wrap gap-2">{pictures.slice(0, 8).map(f => <WorkspaceImage key={f.path} session={session} path={f.path} version={version} />)}</div>}
      {others.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {others.slice(0, 24).map(f => (
            <span key={f.path} className="inline-flex max-w-full items-center overflow-hidden rounded-md border border-line bg-paper text-[11.5px]">
              <button type="button" onClick={() => openFile(session, f.path)} title={tr(`在工作台里打开 ${f.path}`, `Open ${f.path} in the workbench`)} className="flex min-w-0 items-center gap-1.5 px-2 py-0.5 hover:bg-rule"><span className="truncate font-semibold text-ink">{fileName(f.path)}</span><span className="num shrink-0 text-mute">{fileSize(f.bytes)}</span></button>
              <button type="button" onClick={() => { setProblem(null); download(session, f.path).catch(e => setProblem(e.message)); }} title={tr("下载", "Download")} aria-label={tr(`下载 ${f.path}`, `Download ${f.path}`)} className="border-l border-line px-1.5 py-0.5 text-mute hover:bg-rule hover:text-ink">↓</button>
            </span>
          ))}
          {others.length > 24 && <span className="text-[11.5px] text-mute">{tr(`还有 ${others.length - 24} 个`, `and ${others.length - 24} more`)}</span>}
        </div>
      )}
      {problem && <div role="alert" className="text-[11.5px] text-seal-deep">{problem}</div>}
    </div>
  );
}

const ACTION: Record<string, [string, string, string]> = {
  create: ["新建", "Created", "text-ok"], overwrite: ["重写", "Rewrote", "text-wait"], edit: ["修改", "Edited", "text-model"], move: ["移动", "Moved", "text-mute"], delete: ["删除", "Deleted", "text-seal-deep"], mkdir: ["新建文件夹", "New folder", "text-mute"],
};
const clipLines = (text: string, n: number) => { const lines = text.split("\n"); return { lines: lines.slice(0, n), more: Math.max(0, lines.length - n) }; };
function Change({ view }: { view: View<"file-change"> }) {
  const [zh, en, color] = ACTION[view.action] ?? ACTION.edit;
  const gone = view.action === "delete";
  return (
    <div className="rise space-y-1.5 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className={`stamp ${color}`}>{tr(zh, en)}</span>
        {gone || view.folder ? <span className={`num font-semibold ${gone ? "text-mute line-through" : "text-ink"}`}>{view.path}{view.folder ? "/" : ""}</span> : <Path session={view.session} path={view.path} line={view.line} mode={view.action === "edit" || view.action === "overwrite" ? "diff" : "view"} />}
        {view.from && <span className="num text-mute">← {view.from}</span>}
        {(view.added || view.removed) ? <span className="num text-[11.5px]"><span className="text-ok">+{view.added ?? 0}</span> <span className="text-seal-deep">−{view.removed ?? 0}</span></span> : null}
        {view.count && view.count > 1 ? <span className="text-[11.5px] text-mute">{tr(`${view.count} 处`, `${view.count} places`)}</span> : null}
      </div>
      {view.hunks?.map((h, i) => {
        const before = clipLines(h.old, 8), after = clipLines(h.new, 10);
        return (
          <pre key={i} className="num max-h-56 overflow-auto rounded-lg border border-line bg-paper text-[11.5px] leading-relaxed">
            {before.lines.map((l, k) => <div key={`o${k}`} className="whitespace-pre-wrap break-words bg-seal/10 px-2.5 text-seal-deep"><span className="select-none opacity-60">− </span>{l}</div>)}
            {before.more > 0 && <div className="px-2.5 text-mute">⋯ {before.more}</div>}
            {after.lines.map((l, k) => <div key={`n${k}`} className="whitespace-pre-wrap break-words bg-ok/10 px-2.5 text-ink"><span className="select-none text-ok">+ </span>{l}</div>)}
            {after.more > 0 && <div className="px-2.5 text-mute">⋯ {after.more}</div>}
          </pre>
        );
      })}
      {view.preview && !view.hunks && (
        <details className="rounded-lg border border-line bg-paper">
          <summary className="cursor-pointer px-2.5 py-1 text-[11.5px] font-semibold text-ink-2">{tr("看内容", "Show what was written")}{view.bytes != null && <span className="num ml-2 font-normal text-mute">{fileSize(view.bytes)}</span>}</summary>
          <pre className="num max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-line px-2.5 py-2 text-[11.5px] leading-relaxed text-ink">{view.preview}{view.bytes != null && view.preview.length < view.bytes - 8 ? "\n⋯" : ""}</pre>
        </details>
      )}
    </div>
  );
}

/** What a command printed, the way a terminal shows it. */
export const Printed = ({ text, tall = false }: { text: string; tall?: boolean }) => <pre className={`num select-text overflow-auto whitespace-pre-wrap break-words rounded-b-lg bg-stage px-2.5 py-2 text-[11.5px] leading-relaxed text-cream ${tall ? "max-h-72" : "max-h-44"}`}>{text}</pre>;
function Command({ view }: { view: View<"command"> }) {
  const ok = view.exitCode === 0 && !view.timedOut && !view.stopped;
  return (
    <div className="rise space-y-1.5 text-[12.5px]">
      <div className="overflow-hidden rounded-lg border border-ink/80">
        <button type="button" onClick={() => showTerminal(view.session, "agent")} title={tr("在终端里看", "See it in the terminal")} className="num flex w-full items-start gap-2 bg-stage-2 px-2.5 py-1.5 text-left text-[11.5px] leading-relaxed text-cream hover:bg-stage-3">
          <span className="shrink-0 select-none text-amber">{view.cwd && view.cwd !== "." ? `${view.cwd} $` : "$"}</span><span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{view.command}</span>
        </button>
        {view.output.trim() ? <Printed text={view.output} /> : null}
      </div>
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-mute">
        {view.background
          ? <><span className={`stamp ${view.running ? "text-ok" : "text-mute"}`}>{view.running ? tr("后台运行中", "Running in the background") : tr("已结束", "Ended")}</span><span className="num">{view.job}</span></>
          : <><span className={`stamp ${ok ? "text-ok" : "text-seal-deep"}`}>{view.timedOut ? tr("超时停止", "Timed out") : view.stopped ? tr("被停下", "Stopped") : ok ? tr("成功", "OK") : tr(`退出码 ${view.exitCode}`, `Exit code ${view.exitCode}`)}</span>{view.seconds != null && <span className="num">{view.seconds}s</span>}</>}
      </div>
      <FileTiles session={view.session} files={view.files} />
    </div>
  );
}

const BROWSER: Record<string, [string, string]> = {
  navigate: ["打开了", "Opened"], snapshot: ["读了", "Read"], find: ["在页面里找了", "Searched"], click: ["点了", "Clicked on"], type: ["输入到", "Typed into"], press_key: ["按了键", "Pressed a key on"], hover: ["悬停在", "Hovered on"],
  select_option: ["选了选项", "Chose an option on"], fill_form: ["填了表单", "Filled the form on"], wait_for: ["等了", "Waited on"], tabs: ["切换标签页", "Tabs"], take_screenshot: ["截了图", "Took a screenshot of"], evaluate: ["在页面里执行了脚本", "Ran a script on"],
  inspect: ["查看了", "Inspected"], handle_dialog: ["处理了弹窗", "Answered a dialog on"], file_upload: ["传了文件到", "Uploaded to"],
};
function BrowserStep({ view }: { view: View<"browser"> }) {
  if (view.action === "handover") return <Line><span className={`stamp ${view.done ? "text-ok" : "text-mute"}`}>{view.done ? tr("你办好并交还了", "You did it and handed it back") : tr("你没有接管", "You did not take it")}</span> <span className="text-mute">{view.note}</span></Line>;
  const [zh, en] = BROWSER[view.action] ?? ["操作了", "Worked on"];
  let host = ""; try { host = new URL(view.url ?? "").host; } catch { /* about:blank */ }
  return (
    <div className="rise space-y-1.5 text-[12.5px] text-ink-2">
      <div className="flex min-w-0 items-baseline gap-1.5">
        <span className="shrink-0">{tr(zh, en)}</span>
        <button type="button" onClick={() => showBrowser(view.session)} title={view.url} className="min-w-0 truncate text-left font-semibold text-ink underline decoration-line underline-offset-2 hover:decoration-ink">{view.title || host || view.url || tr("浏览器", "the browser")}</button>
        {host && view.title && <span className="num shrink-0 text-[11px] text-mute">{host}</span>}
      </div>
      {view.note && <div className="num truncate text-[11.5px] text-mute">{view.note}</div>}
      {view.image && <WorkspaceImage session={view.session} path={view.image} className="max-h-40 max-w-[260px]" onOpen={() => openFile(view.session, view.image!)} />}
    </div>
  );
}

function Helper({ view }: { view: View<"helper"> }) {
  const [all, setAll] = useState(false);
  const long = view.report.length > 700;
  return (
    <div className="rise rounded-lg border border-line bg-paper px-3 py-2 text-[13px] leading-relaxed">
      <div className="mb-1 text-[11.5px] font-bold text-mute">{tr("助手交回的报告", "The helper's report")}</div>
      <div className={!all && long ? "max-h-40 overflow-hidden [mask-image:linear-gradient(#000_70%,transparent)]" : ""}><Md text={view.report} /></div>
      {long && <button type="button" onClick={() => setAll(!all)} className="mt-1 text-[11.5px] font-semibold text-mute underline underline-offset-2 hover:text-ink">{all ? tr("收起", "Show less") : tr("看全部", "Show all")}</button>}
    </div>
  );
}

/** The card for one of the workspace's or the computer's tools; null for a view that is somebody else's to draw. */
export function WorkCard({ view }: { view: ToolView }): JSX.Element | null {
  switch (view.kind) {
    case "file-read": return null; // the step's own line says which file; there is nothing to add
    case "file-list": {
      const names = view.entries ? view.entries.map(e => (e.type === "dir" ? `${e.name}/` : e.name)) : view.files ?? [];
      if (!names.length) return <Line>{view.pattern ? tr("没有符合的文件。", "No file matches.") : tr("空的。", "Empty.")}</Line>;
      return <Line><button type="button" onClick={() => showTab(view.session, "files")} className={link}>{tr(`${view.total} 项`, `${view.total} item${view.total === 1 ? "" : "s"}`)}</button><span className="num text-mute">{" · "}{names.slice(0, 6).join("  ")}{view.total > 6 ? " …" : ""}</span></Line>;
    }
    case "search": return view.total === 0 ? <Line>{tr("没有找到。", "Nothing found.")}</Line> : (
      <div className="rise text-[12px]">
        <div className="mb-1 text-[11.5px] text-mute">{tr(`${view.total} 处，分布在 ${view.files} 个文件`, `${view.total} match${view.total === 1 ? "" : "es"} in ${view.files} file${view.files === 1 ? "" : "s"}`)}</div>
        <div className="divide-y divide-dashed divide-line overflow-hidden rounded-lg border border-line bg-paper">
          {view.matches.slice(0, 6).map((m, i) => (
            <button key={i} type="button" onClick={() => openFile(view.session, m.path, { line: m.line })} className="num flex w-full items-baseline gap-2 px-2.5 py-1 text-left text-[11.5px] hover:bg-rule/60">
              <span className="max-w-[45%] shrink-0 truncate font-semibold text-ink">{m.path}<span className="text-mute">:{m.line}</span></span><span className="min-w-0 flex-1 truncate text-ink-2">{m.text.trim()}</span>
            </button>
          ))}
        </div>
        {view.total > 6 && <div className="mt-1 text-[11.5px] text-mute">{tr(`还有 ${view.total - 6} 处`, `and ${view.total - 6} more`)}</div>}
      </div>
    );
    case "file-change": return <Change view={view} />;
    case "files": return <div className="rise space-y-1.5">{view.note && <div className="text-[12.5px] text-ink-2">{view.note}</div>}<FileTiles session={view.session} files={view.files} /></div>;
    case "plan": return <div className="rise rounded-lg border border-line bg-paper px-3 py-2"><PlanList items={view.items} dense /></div>;
    case "command": return <Command view={view} />;
    case "jobs": return (
      <div className="rise space-y-1.5 text-[12.5px]">
        {view.jobs.length === 0 ? <Line>{tr("没有还在跑的程序。", "Nothing is left running.")}</Line> : view.jobs.map(j => (
          <div key={j.job} className="flex items-center gap-2"><span className={`size-1.5 shrink-0 rounded-full ${j.running ? "animate-pulse bg-ok" : "bg-line"}`} /><span className="num min-w-0 flex-1 truncate text-ink-2">{j.label ? <b className="font-sans text-ink">{j.label} · </b> : null}{j.command}</span><span className="shrink-0 text-[11.5px] text-mute">{view.stopped === j.job ? tr("已停掉", "Stopped") : j.running ? tr("在跑", "Running") : tr("已结束", "Ended")}</span></div>
        ))}
        {view.output?.trim() ? <div className="overflow-hidden rounded-lg border border-ink/80"><Printed text={view.output} /></div> : null}
      </div>
    );
    case "preview": return (
      <div className="rise flex items-center gap-3 rounded-lg border border-line bg-paper px-3 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-bold">{view.title ?? tr("网页预览", "Web preview")}</div>
          <div className="num text-[11.5px] text-mute">:{view.port}{view.path}{view.answering ? "" : tr(" · 这个端口还没应答", " · nothing answers on this port yet")}</div>
        </div>
        <button type="button" onClick={() => showPreview(view.session, view.port, view.path, view.title)} className="shrink-0 rounded-lg border-2 border-ink bg-card px-3 py-1 text-[12.5px] font-bold shadow-[0_2px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none">{tr("打开预览 →", "Open the preview →")}</button>
      </div>
    );
    case "browser": return <BrowserStep view={view} />;
    case "helper": return <Helper view={view} />;
    default: return null;
  }
}
