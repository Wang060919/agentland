// The Overview tab: the agent's computer (running, asleep, what it still has running), its plan for the job at hand,
// the files it has changed, and every step it took in this conversation, each a click away from where it happened.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ChatItem, PlanItem } from "../lib/chat";
import { pick, tr } from "../../shell/lib/i18n";
import { Icon, stepHint, stepOpen, type ToolItem } from "../components/steps";
import { computer, work, type ComputerStatus, type Job } from "./api";
import { openFile, showTerminal, useBench } from "./store";

const Section = ({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) => (
  <section>
    <div className="mb-1.5 flex items-center justify-between gap-2"><h3 className="text-[11.5px] font-bold uppercase tracking-wider text-mute">{title}</h3>{aside}</div>
    {children}
  </section>
);
const btn = "rounded-md border border-line bg-card px-2.5 py-1 text-[11.5px] font-semibold text-ink-2 hover:border-ink hover:text-ink disabled:opacity-40";

export function PlanList({ items, dense = false }: { items: PlanItem[]; dense?: boolean }) {
  return (
    <ol className={dense ? "space-y-0.5" : "space-y-1"}>
      {items.map((p, i) => (
        <li key={i} className={`flex items-start gap-2 text-[12.5px] leading-snug ${p.status === "done" ? "text-mute" : p.status === "in_progress" ? "font-semibold text-ink" : "text-ink-2"}`}>
          <span className={`mt-[3px] grid size-3.5 shrink-0 place-items-center rounded-full border text-[9px] leading-none ${p.status === "done" ? "border-ok bg-ok text-card" : p.status === "in_progress" ? "ring border-seal text-seal" : "border-line"}`}>{p.status === "done" ? "✓" : ""}</span>
          <span className={p.status === "done" ? "line-through decoration-line" : ""}>{p.text}</span>
        </li>
      ))}
    </ol>
  );
}

function ComputerCard({ session, status, error, refresh }: { session: string; status: ComputerStatus | null; error: string | null; refresh: (next?: ComputerStatus) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async (what: "wake" | "sleep" | "rebuild") => {
    if (what === "rebuild" && !window.confirm(tr("重建电脑：装过的软件和浏览器的登录都会清掉，工作区里的文件都保留。继续？", "Rebuild the computer: installed software and the browser's sign-ins are cleared; the workspace's files stay. Go on?"))) return;
    setBusy(what); setProblem(null);
    try { refresh(await computer[what](session)); } catch (e: any) { setProblem(e.message); refresh(); }
    setBusy(null);
  };
  if (!status) return <div className="rounded-lg border border-line bg-paper px-3 py-2.5 text-[12.5px] text-mute">{error ?? tr("正在看电脑的状态…", "Checking on the computer…")}</div>;
  const s = status.state, on = s === "running";
  const state = !status.available ? tr("不可用", "Unavailable") : on ? tr("运行中", "Running") : s === "asleep" ? tr("休眠中", "Asleep") : tr("还没开机", "Not started yet");
  const net = { filtered: tr("能上网，但碰不到这台服务器和内网", "Internet, but not this server or its local network"), open: tr("网络不设限", "Unfiltered network"), none: tr("不联网", "No network") }[status.network] ?? status.network;
  return (
    <div className="rounded-lg border border-line bg-paper px-3 py-2.5">
      <div className="flex items-center gap-2">
        <span className={`size-2 shrink-0 rounded-full ${!status.available ? "bg-seal-deep" : on ? "animate-pulse bg-ok" : s === "asleep" ? "bg-wait" : "bg-line"}`} />
        <span className="text-[13px] font-bold">{state}</span>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-mute">{status.available ? net : ""}</span>
        {status.available && !on && <button type="button" className={btn} disabled={!!busy} onClick={() => run("wake")}>{busy === "wake" ? tr("启动中…", "Starting…") : s === "asleep" ? tr("唤醒", "Wake") : tr("开机", "Start")}</button>}
        {status.available && on && <button type="button" className={btn} disabled={!!busy} onClick={() => run("sleep")}>{busy === "sleep" ? tr("休眠中…", "Going to sleep…") : tr("休眠", "Sleep")}</button>}
        {status.available && s !== "none" && <button type="button" className={btn} disabled={!!busy} onClick={() => run("rebuild")} title={tr("换一台全新的：装过的软件清掉，文件保留", "A brand-new one: installed software goes, files stay")}>{busy === "rebuild" ? tr("重建中…", "Rebuilding…") : tr("重建", "Rebuild")}</button>}
      </div>
      <p className="mt-1.5 text-[11.5px] leading-relaxed text-mute">
        {!status.available ? status.why ?? tr("这台服务器没有给 Agent 配电脑。", "The agent has no computer on this server.")
          : tr(`每个对话一台云端电脑：有终端、浏览器和这个工作区。闲置 ${status.idleMinutes ?? 20} 分钟自动休眠，文件和装过的软件都留着，下次用到再醒；休眠时还在跑的程序会停。`, `Each conversation has its own cloud computer: a shell, a browser and this workspace. It sleeps after ${status.idleMinutes ?? 20} idle minutes, keeping its files and what was installed, and wakes when needed; anything still running stops when it sleeps.`)}
      </p>
      {problem && <p role="alert" className="mt-1.5 text-[11.5px] text-seal-deep">{problem}</p>}
    </div>
  );
}

function Jobs({ session, jobs, refresh }: { session: string; jobs: Job[]; refresh: () => void }) {
  const [shown, setShown] = useState<{ job: string; output: string } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const output = (job: string) => { setProblem(null); if (shown?.job === job) return setShown(null); computer.jobOutput(session, job).then(setShown, e => setProblem(e.message)); };
  const stop = (job: string) => { setProblem(null); computer.stopJob(session, job).then(refresh, e => setProblem(e.message)); };
  return (
    <div className="space-y-1">
      {jobs.map(j => (
        <div key={j.id} className="rounded-lg border border-line bg-paper px-2.5 py-1.5">
          <div className="flex items-center gap-2 text-[12px]">
            <span className={`size-1.5 shrink-0 rounded-full ${j.alive ? "animate-pulse bg-ok" : "bg-line"}`} title={j.alive ? tr("在跑", "Running") : tr("已结束", "Ended")} />
            <span className="num min-w-0 flex-1 truncate text-ink-2" title={j.command}>{j.label ? <b className="font-sans text-ink">{j.label} · </b> : null}{j.command}</span>
            <button type="button" onClick={() => output(j.id)} className="shrink-0 text-[11.5px] font-semibold text-mute underline underline-offset-2 hover:text-ink">{shown?.job === j.id ? tr("收起", "Hide") : tr("输出", "Output")}</button>
            {j.alive && <button type="button" onClick={() => stop(j.id)} className="shrink-0 text-[11.5px] font-semibold text-seal-deep underline underline-offset-2">{tr("停掉", "Stop")}</button>}
          </div>
          {shown?.job === j.id && <pre className="num mt-1.5 max-h-48 select-text overflow-auto whitespace-pre-wrap break-words rounded-md bg-stage px-2.5 py-2 text-[11.5px] leading-relaxed text-cream">{shown.output || tr("（还没有输出）", "(nothing printed yet)")}</pre>}
        </div>
      ))}
      {problem && <p role="alert" className="text-[11.5px] text-seal-deep">{problem}</p>}
    </div>
  );
}

export function Overview({ session, status, error, refresh, items, top }: { session: string; status: ComputerStatus | null; error: string | null; refresh: (next?: ComputerStatus) => void; items: ChatItem[]; top?: ReactNode }) {
  const bench = useBench(session);
  const [changed, setChanged] = useState<string[]>([]);
  const [all, setAll] = useState(false);
  useEffect(() => { let alive = true; work.changes(session).then(r => { if (alive) setChanged(r.files); }, () => { if (alive) setChanged([]); }); return () => { alive = false; }; }, [session, bench.rev]);
  const steps = useMemo(() => items.filter((i): i is ToolItem => i.kind === "tool" && !i.parent), [items]);
  const plan = useMemo(() => { for (let k = steps.length - 1; k >= 0; k--) { const v = steps[k].view; if (v?.kind === "plan") return v.items; } return null; }, [steps]);
  const shown = all ? steps : steps.slice(-30);
  return (
    <div className="h-full space-y-4 overflow-y-auto overscroll-contain p-3.5">
      {top}
      <Section title={tr("Agent 的电脑", "The agent's computer")}><ComputerCard session={session} status={status} error={error} refresh={refresh} /></Section>
      {plan && plan.length > 0 && <Section title={tr("计划", "Plan")} aside={<span className="num text-[11px] text-mute">{plan.filter(p => p.status === "done").length}/{plan.length}</span>}><div className="rounded-lg border border-line bg-paper px-3 py-2.5"><PlanList items={plan} /></div></Section>}
      {!!status?.jobs.length && <Section title={tr("还在跑的程序", "Still running")} aside={<button type="button" onClick={() => showTerminal(session, "agent")} className="text-[11.5px] font-semibold text-mute underline underline-offset-2 hover:text-ink">{tr("看终端", "See the terminal")}</button>}><Jobs session={session} jobs={status.jobs} refresh={() => refresh()} /></Section>}
      {changed.length > 0 && (
        <Section title={tr("Agent 改过的文件", "Files the agent changed")} aside={<span className="num text-[11px] text-mute">{changed.length}</span>}>
          <div className="flex flex-wrap gap-1.5">
            {changed.slice(0, 40).map(p => <button key={p} type="button" onClick={() => openFile(session, p, { mode: "diff" })} title={tr(`看 ${p} 的改动`, `See what changed in ${p}`)} className="max-w-full truncate rounded-md border border-line bg-paper px-2 py-0.5 text-[11.5px] text-ink-2 hover:border-ink hover:text-ink"><span className="text-mute">{p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : ""}</span>{p.split("/").pop()}</button>)}
          </div>
        </Section>
      )}
      <Section title={tr("做过的每一步", "Every step so far")} aside={steps.length > 30 ? <button type="button" onClick={() => setAll(!all)} className="text-[11.5px] font-semibold text-mute underline underline-offset-2 hover:text-ink">{all ? tr("只看最近 30 步", "Latest 30 only") : tr(`全部 ${steps.length} 步`, `All ${steps.length}`)}</button> : undefined}>
        {steps.length === 0 ? <p className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-[12px] leading-relaxed text-mute">{tr("还没有步骤。跟它说一件要动手的事，比如「写个贪吃蛇网页并跑起来」「把这份 Excel 做成 PPT」，它每做一步都会记在这里。", "No steps yet. Give it something to build, such as “write a snake game as a web page and run it” or “turn this spreadsheet into slides”: every step it takes is listed here.")}</p> : (
          <ol className="relative space-y-0.5 before:absolute before:bottom-2 before:left-[11px] before:top-2 before:w-px before:bg-line">
            {shown.map(s => {
              const live = s.status === "running" || s.status === "preparing", go = stepOpen(session, s), hint = stepHint(s);
              const kids = items.filter(i => i.kind === "tool" && i.parent === s.id).length;
              const secs = s.endedAt ? Math.max(0.1, (s.endedAt - s.at) / 1000) : null;
              const row = (
                <>
                  <span className={`relative z-10 grid size-[22px] shrink-0 place-items-center rounded-full border-[1.5px] bg-card ${live ? "ring border-seal text-seal" : s.status === "error" ? "border-seal-deep text-seal-deep" : "border-ink/70 text-ink-2"}`}><Icon name={s.name} className="size-3" /></span>
                  <span className="shrink-0 text-[12.5px] font-semibold text-ink">{pick(s.title)}</span>
                  <span className="num min-w-0 flex-1 truncate text-[11.5px] text-mute">{hint}{kids ? tr(`（${kids} 步）`, ` (${kids} steps)`) : ""}</span>
                  {secs !== null && <span className="num shrink-0 text-[10.5px] text-mute">{secs < 60 ? `${secs.toFixed(1)}s` : `${Math.round(secs / 60)}m`}</span>}
                </>
              );
              return <li key={s.key}>{go ? <button type="button" onClick={go} className="flex w-full items-center gap-2 rounded-md py-1 pr-1.5 text-left hover:bg-rule/60">{row}</button> : <div className="flex items-center gap-2 py-1 pr-1.5">{row}</div>}</li>;
            })}
          </ol>
        )}
      </Section>
    </div>
  );
}
