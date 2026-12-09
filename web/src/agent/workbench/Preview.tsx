// The Preview tab: a web app the agent started on its computer, shown live. The page asks the agent service where
// that port can be reached; the answer is an address of its own (p-<token>.…), so what runs there is a different
// site from this one and cannot touch the owner's sign-in here.
import { useEffect, useState } from "react";
import { tr } from "../../shell/lib/i18n";
import { computer, type ComputerStatus } from "./api";
import { setBench, useBench } from "./store";

export type KnownPort = { port: number; title: string | null; path: string };

export function Preview({ session, status, ports }: { session: string; status: ComputerStatus | null; ports: KnownPort[] }) {
  const bench = useBench(session);
  const target = bench.preview;
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  const [port, setPort] = useState("");
  const [path, setPath] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => { setPath(null); }, [target?.port, target?.path]);
  useEffect(() => {
    if (!target) { setUrl(null); setError(null); return; }
    let alive = true;
    setError(null);
    computer.preview(session, target.port, target.path).then(r => { if (alive) setUrl(r.url); }, e => { if (alive) { setUrl(null); setError(e.message); } });
    return () => { alive = false; };
  }, [session, target?.port, target?.path, again]); // eslint-disable-line react-hooks/exhaustive-deps
  const show = (p: number, at = "/", title: string | null = null) => setBench(session, { preview: { port: p, path: at.startsWith("/") ? at : `/${at}`, title } });
  const open = () => { const p = Number(port); if (Number.isInteger(p) && p > 0 && p < 65536) show(p); };
  const can = status?.available !== false;

  if (!target) return (
    <div className="grid h-full place-items-center px-6 text-center text-[12.5px] leading-relaxed text-mute">
      <div className="max-w-sm">
        <p>{can ? tr("Agent 在电脑上把网页应用跑起来之后，会在这里直接打开，改一行代码就能看到效果。", "Once the agent has a web app running on its computer, it opens here, and every change shows as it is made.") : status?.why ?? tr("这台服务器没有给 Agent 配电脑。", "The agent has no computer on this server.")}</p>
        {ports.length > 0 && <div className="mt-3 flex flex-wrap justify-center gap-1.5">{ports.map(p => <button key={p.port} type="button" onClick={() => show(p.port, p.path, p.title)} className="rounded-full border border-line bg-paper px-3 py-1 text-[12px] text-ink-2 hover:border-ink hover:text-ink">{p.title ?? tr("预览", "Preview")} <span className="num text-mute">:{p.port}</span></button>)}</div>}
        {can && (
          <div className="mt-3 flex items-center justify-center gap-1.5">
            <span>{tr("也可以自己填端口", "Or name a port yourself")}</span>
            <input value={port} onChange={e => setPort(e.target.value.replace(/\D/g, "").slice(0, 5))} onKeyDown={e => { if (e.key === "Enter") open(); e.stopPropagation(); }} placeholder="3000" inputMode="numeric" aria-label={tr("端口", "Port")} className="num w-20 rounded-md border border-line bg-card px-2 py-1 text-[12px] outline-none focus:border-ink" />
            <button type="button" onClick={open} disabled={!port} className="rounded-md border border-ink bg-card px-2.5 py-1 text-[12px] font-bold disabled:opacity-40">{tr("打开", "Open")}</button>
          </div>
        )}
      </div>
    </div>
  );
  const b = "grid size-7 shrink-0 place-items-center rounded-md text-[13px] text-ink-2 hover:bg-rule";
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-line bg-paper/70 px-2 py-1.5">
        <button type="button" className={b} onClick={() => setAgain(n => n + 1)} aria-label={tr("刷新", "Reload")} title={tr("刷新", "Reload")}>⟳</button>
        <select value={target.port} onChange={e => { const p = ports.find(k => k.port === Number(e.target.value)); show(Number(e.target.value), p?.path ?? "/", p?.title ?? null); }} aria-label={tr("端口", "Port")} className="num shrink-0 rounded-md border border-line bg-card px-1.5 py-1 text-[12px] outline-none">
          {[...new Map([...ports, { port: target.port, title: target.title, path: target.path }].map(p => [p.port, p])).values()].map(p => <option key={p.port} value={p.port}>:{p.port}{p.title ? ` · ${p.title}` : ""}</option>)}
        </select>
        <input value={path ?? target.path} onChange={e => setPath(e.target.value)} onBlur={() => setPath(null)} spellCheck={false} aria-label={tr("路径", "Path")}
          onKeyDown={e => { if (e.key === "Enter") { show(target.port, e.currentTarget.value || "/", target.title); setAgain(n => n + 1); e.currentTarget.blur(); } e.stopPropagation(); }}
          className="num min-w-0 flex-1 rounded-md border border-line bg-card px-2.5 py-1 text-[12px] outline-none focus:border-ink" />
        {url && <button type="button" className={b} onClick={() => { navigator.clipboard?.writeText(url).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500); }, () => {}); }} title={tr("复制预览地址。拿到这个地址的人都能看，电脑休眠后失效。", "Copy the preview's address. Anybody who has it can look; it stops working when the computer sleeps.")} aria-label={tr("复制地址", "Copy the address")}>{copied ? "✓" : "⧉"}</button>}
        {url && <a className={b} href={url} target="_blank" rel="noopener noreferrer" title={tr("在新标签页打开", "Open in a new tab")} aria-label={tr("在新标签页打开", "Open in a new tab")}>↗</a>}
        <button type="button" className={b} onClick={() => setBench(session, { preview: null })} aria-label={tr("关闭预览", "Close the preview")}>×</button>
      </div>
      <div className="min-h-0 flex-1 bg-white">
        {error ? <div className="grid h-full place-items-center bg-card px-6 text-center text-[12.5px] text-seal-deep"><div>{error}<div className="mt-2"><button type="button" onClick={() => setAgain(n => n + 1)} className="font-semibold underline underline-offset-2">{tr("重试", "Retry")}</button></div></div></div>
          : url ? <iframe key={`${url}#${again}`} title={target.title ?? tr("预览", "Preview")} src={url} sandbox="allow-scripts allow-forms allow-same-origin allow-popups allow-modals allow-downloads" className="h-full w-full border-0" />
          : <div className="grid h-full place-items-center bg-card text-[12.5px] text-mute">{tr("正在打开…", "Opening…")}</div>}
      </div>
    </div>
  );
}
