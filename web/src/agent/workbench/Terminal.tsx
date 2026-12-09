// The Terminal tab (xterm.js, the terminal VS Code uses). Two views of the same computer:
//   the agent's commands   everything its commands print, as they run; read-only, and looking never wakes the computer
//   my terminal            the owner's own shell in the same folder, for trying something by hand
import { useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { tr } from "../../shell/lib/i18n";
import { computer, createQueue, useStream, type ComputerStatus } from "./api";
import { setBench, useBench } from "./store";

const THEME = {
  background: "#14100a", foreground: "#f2e9da", cursor: "#e8634a", cursorAccent: "#14100a", selectionBackground: "#f2e9da33",
  black: "#1e1710", red: "#e8634a", green: "#8fbf7f", yellow: "#d9a441", blue: "#7f9fd9", magenta: "#c58fd0", cyan: "#6fc0c0", white: "#f2e9da",
  brightBlack: "#7a6f5f", brightRed: "#f08a75", brightGreen: "#a9d49a", brightYellow: "#ecc271", brightBlue: "#a3bdea", brightMagenta: "#d9aee2", brightCyan: "#93d6d6", brightWhite: "#ffffff",
};
const fromBase64 = (d: string) => Uint8Array.from(atob(d), c => c.charCodeAt(0));

function Screen({ session, which, on }: { session: string; which: "agent" | "mine"; on: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<XTerm | null>(null), fit = useRef<FitAddon | null>(null);
  const [ended, setEnded] = useState(false);
  const mine = which === "mine";

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const t = new XTerm({ theme: THEME, fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace', fontSize: 12.5, lineHeight: 1.25, scrollback: 8000, convertEol: !mine, disableStdin: !mine, cursorBlink: mine, cursorStyle: mine ? "block" : "underline", allowProposedApi: false });
    const f = new FitAddon();
    t.loadAddon(f); t.open(el);
    term.current = t; fit.current = f;
    const send = createQueue<{ data?: string; size?: [number, number] }>(m => computer.terminal(session, m), (a, b) => { if (a.data !== undefined && b.data !== undefined) { b.data = a.data + b.data; return true; } return a.size !== undefined && b.size !== undefined; });
    const sized = () => { try { f.fit(); } catch { /* not laid out yet */ } if (mine && t.cols > 1) send({ size: [t.cols, t.rows] }); };
    const typed = mine ? t.onData(data => send({ data })) : null;
    let timer: number | undefined;
    const ro = new ResizeObserver(() => { window.clearTimeout(timer); timer = window.setTimeout(sized, 60); });
    ro.observe(el); sized();
    return () => { ro.disconnect(); window.clearTimeout(timer); typed?.dispose(); t.dispose(); term.current = null; fit.current = null; };
  }, [session, mine]);

  const stream = useStream(session, mine ? "term" : "log", on, {
    onOpen: () => { term.current?.reset(); setEnded(false); },
    onEvent: e => {
      const t = term.current;
      if (!t) return;
      if (e.t === "log") t.write(String(e.d));
      else if (e.t === "term") t.write(fromBase64(String(e.d)));
      else if (e.t === "ready" && mine) { computer.terminal(session, { size: [t.cols, t.rows] }).catch(() => {}); t.focus(); }
      else if (e.t === "exit") setEnded(true);
    },
  });
  return (
    <div className="relative h-full min-h-0 bg-stage">
      <div ref={host} className="absolute inset-0 px-2 py-1.5" />
      {(stream.error || ended) && (
        <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 border-t border-cream/15 bg-stage-2 px-3 py-1.5 text-[12px] text-cream-dim">
          <span className="min-w-0 flex-1 truncate">{ended ? tr("这个 shell 结束了。", "This shell has ended.") : stream.error}</span>
          <button type="button" onClick={stream.retry} className="shrink-0 font-semibold text-amber underline underline-offset-2">{ended ? tr("再开一个", "Start another") : tr("重试", "Retry")}</button>
        </div>
      )}
    </div>
  );
}

export function Terminal({ session, status, onWake }: { session: string; status: ComputerStatus | null; onWake: () => void }) {
  const bench = useBench(session);
  const which = bench.terminal;
  // The owner's shell needs the computer running: it is started when they ask for it, not by looking at this tab.
  const [asked, setAsked] = useState(false);
  useEffect(() => { setAsked(false); }, [session]);
  const running = status?.state === "running", can = status?.available !== false;
  const mineOn = which === "mine" && (running || asked);
  const tab = (id: "agent" | "mine", label: string) => <button type="button" onClick={() => setBench(session, { terminal: id })} className={`rounded px-2.5 py-0.5 text-[11.5px] font-semibold ${which === id ? "bg-stage-3 text-cream" : "text-cream-dim hover:text-cream"}`}>{label}</button>;
  return (
    <div className="flex h-full min-h-0 flex-col bg-stage">
      <div className="flex shrink-0 items-center gap-1 border-b border-cream/10 bg-stage-2 px-2 py-1">
        {tab("agent", tr("Agent 的命令", "The agent's commands"))}
        {tab("mine", tr("我的终端", "My terminal"))}
        <span className="ml-auto truncate pl-2 text-[11px] text-cream-dim">{which === "agent" ? tr("只读：它跑的每条命令和输出", "Read-only: every command it runs, and what it prints") : tr("和 Agent 同一台电脑、同一个文件夹", "The same computer and folder as the agent")}</span>
      </div>
      <div className="min-h-0 flex-1">
        {which === "agent" ? <Screen key="agent" session={session} which="agent" on /> : mineOn ? <Screen key="mine" session={session} which="mine" on /> : (
          <div className="grid h-full place-items-center px-6 text-center text-[12.5px] leading-relaxed text-cream-dim">
            <div>
              {can ? tr(status?.state === "asleep" ? "电脑在休眠。打开终端会把它唤醒。" : "这个对话的电脑还没开机。打开终端会启动它。", status?.state === "asleep" ? "The computer is asleep. Opening a terminal wakes it." : "This conversation's computer is not running yet. Opening a terminal starts it.")
                : status?.why ?? tr("这台服务器没有给 Agent 配电脑。", "The agent has no computer on this server.")}
              {can && <div className="mt-3"><button type="button" onClick={() => { setAsked(true); onWake(); }} className="rounded-lg border-2 border-cream/70 bg-seal px-4 py-1.5 text-[13px] font-bold text-card">{tr("打开我的终端", "Open my terminal")}</button></div>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
