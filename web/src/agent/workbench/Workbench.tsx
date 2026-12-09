// "The agent's computer": the workbench beside the conversation. Five tabs over one cloud computer and its
// workspace — an overview, the files, the terminal, the browser, and the preview of a web app running there.
// The same component is the right half of the My Agent page and the workshop drawer in the Agent world.
import { useMemo, type ReactNode } from "react";
import { useChat } from "../lib/chat";
import { tr } from "../../shell/lib/i18n";
import { useComputer } from "./api";
import { Browser } from "./Browser";
import { Files } from "./Files";
import { Guard } from "./Guard";
import { Overview } from "./Overview";
import { Preview, type KnownPort } from "./Preview";
import { Terminal } from "./Terminal";
import { setBench, setPrefs, useBench, usePrefs, type BenchTab } from "./store";

export { useWorkbenchFollow } from "./follow";

const TAB_ICON: Record<BenchTab, string> = {
  overview: "M2.500 2.500h4.500v4.500H2.500V2.500Zm6.500 0h4.500v3H9v-3ZM9 8h4.500v5.500H9V8ZM2.500 9.500H7v4H2.500v-4Z",
  files: "M2 4h4.200l1.500 1.700H14V13H2V4Z",
  terminal: "M2 3h12v10H2V3Zm2.500 3 2 2-2 2M8.500 10.500h3",
  browser: "M8 14.500a6.500 6.500 0 1 0 0-13 6.500 6.500 0 0 0 0 13ZM1.500 8h13M8 1.500c1.800 1.800 2.700 4 2.700 6.500S9.800 12.700 8 14.500M8 1.500C6.200 3.300 5.300 5.500 5.300 8s.900 4.700 2.700 6.500",
  preview: "M2 3h12v10H2V3Zm0 3h12M4 4.500h.01M6 4.500h.01",
};

type Props = {
  session: string;
  className?: string;
  /** shown at the top of the overview (the page puts the agent's own status there) */
  top?: ReactNode;
  onClose?: () => void;
  /** the page draws the frame around it (the world's workshop): no border and no rounded corners of its own */
  bare?: boolean;
  /** more buttons in the header */
  actions?: ReactNode;
};
export function Workbench({ session, className = "", top, onClose, bare = false, actions }: Props) {
  const bench = useBench(session);
  const prefs = usePrefs();
  const { items } = useChat(session);
  const pc = useComputer(session);
  const status = pc.status;
  const refresh = (next?: Parameters<typeof pc.set>[0]) => { if (next && typeof next === "object") pc.set(next); pc.refresh(); };
  const ports = useMemo(() => {
    const seen = new Map<number, KnownPort>();
    for (const i of items) if (i.kind === "tool" && i.view?.kind === "preview") seen.set(i.view.port, { port: i.view.port, title: i.view.title, path: i.view.path });
    return [...seen.values()];
  }, [items]);
  const running = items.some(i => i.kind === "tool" && (i.name === "run_command" || i.name === "run_code") && (i.status === "running" || i.status === "preparing"));
  const handed = status?.control?.who === "owner" && !!status.control.reason;
  const tab = bench.tab;
  const tabs: { id: BenchTab; label: string; dot?: "seal" | "ok" | null }[] = [
    { id: "overview", label: tr("概览", "Overview") },
    { id: "files", label: tr("文件", "Files"), dot: bench.dirty ? "seal" : null },
    { id: "terminal", label: tr("终端", "Terminal"), dot: running ? "ok" : null },
    { id: "browser", label: tr("浏览器", "Browser"), dot: handed ? "seal" : null },
    { id: "preview", label: tr("预览", "Preview"), dot: bench.preview ? "ok" : null },
  ];
  const state = !status ? null : !status.available ? { text: tr("没有电脑", "No computer"), dot: "bg-seal-deep" } : status.state === "running" ? { text: tr("运行中", "Running"), dot: "animate-pulse bg-ok" } : status.state === "asleep" ? { text: tr("休眠", "Asleep"), dot: "bg-wait" } : { text: tr("未开机", "Off"), dot: "bg-line" };
  return (
    <section aria-label={tr("Agent 的电脑", "The agent's computer")} className={`@container/bench flex min-h-0 min-w-0 flex-col overflow-hidden bg-card ${bare ? "" : "rounded-xl border border-line"} ${className}`}>
      <div className="flex shrink-0 items-center gap-1 border-b border-line px-2 py-1.5">
        <div role="tablist" aria-label={tr("工作台", "Workbench")} className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {tabs.map(t => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setBench(session, { tab: t.id })} title={t.label}
              className={`relative flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] font-semibold ${tab === t.id ? "bg-ink text-card" : "text-ink-2 hover:bg-rule"}`}>
              <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d={TAB_ICON[t.id]} /></svg>
              <span className="hidden @[430px]/bench:inline">{t.label}</span>
              {t.dot && <span className={`absolute right-0.5 top-0.5 size-1.5 rounded-full ${t.dot === "seal" ? "bg-seal" : "bg-ok"}`} />}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        {state && <button type="button" onClick={() => setBench(session, { tab: "overview" })} title={tr("这个对话的云端电脑", "This conversation's cloud computer")} className="hidden shrink-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-[11px] text-mute hover:bg-rule @[520px]/bench:flex"><span className={`size-1.5 rounded-full ${state.dot}`} />{state.text}</button>}
        <button type="button" onClick={() => setPrefs({ follow: !prefs.follow })} aria-pressed={prefs.follow} title={prefs.follow ? tr("跟随中：Agent 做到哪，这里就显示到哪。点一下关掉", "Following: this shows wherever the agent is working. Click to stop") : tr("没在跟随：这里停在你看的地方。点一下跟随 Agent", "Not following: this stays where you are looking. Click to follow the agent")}
          className={`shrink-0 rounded-md border px-1.5 py-1 text-[11px] font-semibold ${prefs.follow ? "border-ok/50 bg-ok/10 text-ok" : "border-line text-mute hover:text-ink"}`}>{tr("跟随", "Follow")}</button>
        {actions}
        {onClose && <button type="button" onClick={onClose} aria-label={tr("收起工作台", "Close the workbench")} title={tr("收起工作台", "Close the workbench")} className="grid size-7 shrink-0 place-items-center rounded-md text-[15px] text-mute hover:bg-rule hover:text-ink">×</button>}
      </div>
      {handed && tab !== "browser" && (
        <button type="button" onClick={() => setBench(session, { tab: "browser", browserOn: true })} className="flex shrink-0 items-center gap-2 border-b border-seal/40 bg-seal/10 px-3 py-1.5 text-left text-[12px] text-ink">
          <span className="bob grid size-4 shrink-0 place-items-center rounded-full bg-seal text-[10px] font-black text-card">!</span>
          <span className="min-w-0 flex-1 truncate"><b>{tr("Agent 请你接管一下浏览器：", "The agent needs you in the browser: ")}</b>{status?.control.reason}</span>
          <span className="shrink-0 font-semibold text-seal underline underline-offset-2">{tr("去看看 →", "Go there →")}</span>
        </button>
      )}
      <div className="relative min-h-0 flex-1">
        {tab === "overview" && <Guard><Overview session={session} status={status} error={pc.error} refresh={refresh} items={items} top={top} /></Guard>}
        <div hidden={tab !== "files"} className="h-full min-h-0">{(tab === "files" || bench.file) && <Guard><Files session={session} /></Guard>}</div>
        {tab === "terminal" && <Guard><Terminal session={session} status={status} onWake={() => window.setTimeout(pc.refresh, 1500)} /></Guard>}
        {tab === "browser" && <Guard><Browser session={session} status={status} onChange={pc.refresh} /></Guard>}
        <div hidden={tab !== "preview"} className="h-full min-h-0">{(tab === "preview" || bench.preview) && <Guard><Preview session={session} status={status} ports={ports} /></Guard>}</div>
      </div>
    </section>
  );
}
