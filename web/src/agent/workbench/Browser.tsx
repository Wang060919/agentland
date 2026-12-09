// The Browser tab: the browser in the agent's computer, live. The owner watches what the agent does there, and can
// take it over — to sign in to an account of their own, pass a human check, or just show the agent the way — and
// hand it back. While the owner has it, their mouse and keyboard go to that browser and the agent waits.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { useChat } from "../lib/chat";
import { tr } from "../../shell/lib/i18n";
import { computer, createQueue, useStream, type BrowserPage, type ComputerStatus, type Control, type ScreenInput } from "./api";
import { setBench, useBench } from "./store";

const mods = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const BUTTON = ["left", "middle", "right"] as const;

export function Browser({ session, status, onChange }: { session: string; status: ComputerStatus | null; onChange: () => void }) {
  const bench = useBench(session);
  const chat = useChat(session);
  const img = useRef<HTMLImageElement>(null), keys = useRef<HTMLTextAreaElement>(null), stage = useRef<HTMLDivElement>(null);
  const size = useRef({ w: 1280, h: 800 });
  const [page, setPage] = useState<BrowserPage | null>(null);
  const [control, setControl] = useState<Control>({ who: "agent", reason: null });
  const [seen, setSeen] = useState(false); // a first picture has arrived
  const [typing, setTyping] = useState<string | null>(null); // the address while the owner edits it
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const mine = control.who === "owner";
  const on = bench.browserOn;
  useEffect(() => { setPage(null); setSeen(false); setTyping(null); setNote(null); setControl({ who: "agent", reason: null }); }, [session]);
  // the agent handed it over while this tab was not open: the stream says so once it connects, the status sooner
  useEffect(() => { if (status?.control?.who === "owner" && !on) setBench(session, { browserOn: true }); }, [status?.control?.who, on, session]);

  const stream = useStream(session, "screen", on, {
    onOpen: () => setSeen(false),
    onEvent: e => {
      if (e.t === "frame") {
        size.current = { w: Number(e.w) || 1280, h: Number(e.h) || 800 };
        if (img.current) img.current.src = `data:image/jpeg;base64,${e.d}`;
        setSeen(true);
      } else if (e.t === "page") setPage({ url: String(e.url ?? ""), title: String(e.title ?? ""), tabs: Array.isArray(e.tabs) ? e.tabs : [] });
      else if (e.t === "control") setControl({ who: e.who === "owner" ? "owner" : "agent", reason: e.reason ?? null, since: e.since });
      else if (e.t === "closed") setSeen(false);
      else if (e.t === "error") setNote(String(e.message ?? ""));
    },
  });

  const send = useMemo(() => createQueue<ScreenInput>(m => computer.screen(session, m), (a, b) => a.t === "mouse" && b.t === "mouse" && a.type === "mouseMoved" && b.type === "mouseMoved"), [session]);
  const at = (e: { clientX: number; clientY: number }) => {
    const r = img.current!.getBoundingClientRect();
    return { x: Math.round(((e.clientX - r.left) / r.width) * size.current.w), y: Math.round(((e.clientY - r.top) / r.height) * size.current.h) };
  };
  const mouse = (type: "mousePressed" | "mouseReleased" | "mouseMoved") => (e: MouseEvent) => {
    if (!mine) return;
    e.preventDefault();
    if (type === "mousePressed") keys.current?.focus({ preventScroll: true });
    send({ t: "mouse", type, ...at(e), button: type === "mouseMoved" ? (e.buttons & 1 ? "left" : "none") : BUTTON[e.button] ?? "left", buttons: e.buttons, clickCount: type === "mouseMoved" ? 0 : Math.max(1, e.detail), modifiers: mods(e) });
  };
  // the wheel must not also scroll this page; React listens to it passively, so it is taken here
  useEffect(() => {
    const el = stage.current;
    if (!el || !mine) return;
    const wheel = (e: WheelEvent) => { if (!img.current) return; e.preventDefault(); send({ t: "wheel", ...at(e), dx: e.deltaX, dy: e.deltaY, modifiers: mods(e) }); };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [mine, send]); // eslint-disable-line react-hooks/exhaustive-deps
  const key = (type: "down" | "up") => (e: KeyboardEvent) => {
    if (!mine || e.nativeEvent.isComposing || e.keyCode === 229) return; // an input method is composing: its text comes at the end
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v") return; // pasting: the text itself is sent (onPaste)
    e.preventDefault(); e.stopPropagation();
    send({ t: "key", type, key: e.key, code: e.code, keyCode: e.keyCode, ...(e.key.length === 1 && { text: e.key }), modifiers: mods(e) });
  };

  const take = async (who: "owner" | "agent") => {
    setBusy(true); setNote(null);
    try {
      // the agent asked and is waiting on its card: answering the card is what lets it go on
      const card = who === "agent" ? chat.items.find(i => i.kind === "owner_action" && (i.action as string) === "browser_takeover" && i.status === "waiting") : null;
      if (card && card.kind === "owner_action") await chat.answer(card.id, true);
      else setControl(await computer.control(session, who));
      if (who === "owner") keys.current?.focus({ preventScroll: true });
      onChange();
    } catch (e: any) { setNote(e.message); }
    setBusy(false);
  };
  const go = (m: ScreenInput) => { if (mine) send(m); };
  const can = status?.available !== false;

  if (!on) return (
    <div className="grid h-full place-items-center bg-stage px-6 text-center text-[12.5px] leading-relaxed text-cream-dim">
      <div>
        {can ? tr("Agent 用浏览器查资料、操作网页时，这里会实时显示画面，你可以随时接管。", "When the agent uses its browser to look things up or work on a page, it shows here live, and you can take over at any time.") : status?.why ?? tr("这台服务器没有给 Agent 配电脑。", "The agent has no computer on this server.")}
        {can && <div className="mt-3"><button type="button" onClick={() => setBench(session, { browserOn: true })} className="rounded-lg border-2 border-cream/70 bg-seal px-4 py-1.5 text-[13px] font-bold text-card">{tr("现在就打开浏览器", "Open the browser now")}</button><p className="mt-2 text-[11.5px]">{tr("会启动这个对话的电脑。", "This starts the conversation's computer.")}</p></div>}
      </div>
    </div>
  );
  const nav = "grid size-7 shrink-0 place-items-center rounded-md text-[14px] text-ink-2 hover:bg-rule disabled:opacity-30";
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-line bg-paper/70 px-2 py-1.5">
        <button type="button" className={nav} disabled={!mine} onClick={() => go({ t: "back" })} aria-label={tr("后退", "Back")}>←</button>
        <button type="button" className={nav} disabled={!mine} onClick={() => go({ t: "forward" })} aria-label={tr("前进", "Forward")}>→</button>
        <button type="button" className={nav} disabled={!mine} onClick={() => go({ t: "reload" })} aria-label={tr("刷新", "Reload")}>⟳</button>
        <input value={typing ?? page?.url ?? ""} readOnly={!mine} spellCheck={false} aria-label={tr("地址", "Address")}
          placeholder={mine ? tr("输入网址或要搜的内容", "An address, or something to search for") : ""} title={mine ? undefined : tr("接管后才能输入地址", "Take over to type an address")}
          onChange={e => setTyping(e.target.value)} onBlur={() => setTyping(null)} onFocus={e => { if (mine) e.currentTarget.select(); }}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && mine) { go({ t: "nav", url: e.currentTarget.value }); setTyping(null); e.currentTarget.blur(); } e.stopPropagation(); }}
          className={`num min-w-0 flex-1 rounded-md border px-2.5 py-1 text-[12px] outline-none ${mine ? "border-line bg-card focus:border-ink" : "border-transparent bg-rule text-ink-2"}`} />
        {mine
          ? <button type="button" disabled={busy} onClick={() => take("agent")} className="shrink-0 rounded-md border-2 border-ink bg-seal px-2.5 py-1 text-[12px] font-bold text-card disabled:opacity-50">{control.reason ? tr("办好了，交还给 Agent", "Done: hand it back") : tr("交还给 Agent", "Hand it back")}</button>
          : <button type="button" disabled={busy || !seen} onClick={() => take("owner")} className="shrink-0 rounded-md border border-ink bg-card px-2.5 py-1 text-[12px] font-bold hover:bg-rule disabled:opacity-40" title={tr("由你来操作这个浏览器，Agent 会等你", "You drive this browser, and the agent waits for you")}>{tr("接管", "Take over")}</button>}
      </div>
      {page && page.tabs.length > 1 && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-line bg-rule/60 px-2 py-1">
          {page.tabs.map(t => (
            <span key={t.index} className={`flex max-w-[180px] shrink-0 items-center rounded-md text-[11.5px] ${t.current ? "bg-card font-semibold text-ink shadow-sm" : "text-mute"}`}>
              <button type="button" disabled={!mine} onClick={() => go({ t: "tab", index: t.index })} className="min-w-0 truncate px-2 py-0.5 text-left" title={t.url}>{t.title || t.url || tr("空白页", "Blank")}</button>
              {mine && <button type="button" onClick={() => go({ t: "close", index: t.index })} className="px-1 text-mute hover:text-seal-deep" aria-label={tr("关闭标签页", "Close the tab")}>×</button>}
            </span>
          ))}
          {mine && <button type="button" onClick={() => go({ t: "newtab" })} className="shrink-0 rounded px-1.5 text-[13px] text-mute hover:text-ink" aria-label={tr("新标签页", "New tab")}>＋</button>}
        </div>
      )}
      {(mine || note || stream.error) && (
        <div role="status" className={`flex shrink-0 items-center gap-2 border-b px-3 py-1.5 text-[12px] ${note || stream.error ? "border-seal/30 bg-seal/5 text-seal-deep" : "border-wait/40 bg-wait/10 text-ink-2"}`}>
          <span className="min-w-0 flex-1">{note ?? stream.error ?? (control.reason ? <><b>{tr("Agent 请你帮个忙：", "The agent needs you: ")}</b>{control.reason}</> : tr("现在由你操作，Agent 在等。点画面就能用鼠标键盘，办完点「交还给 Agent」。", "You are driving and the agent waits. Click the picture to use your mouse and keyboard; hand it back when you are done."))}</span>
          {stream.error && <button type="button" onClick={stream.retry} className="shrink-0 font-semibold underline underline-offset-2">{tr("重试", "Retry")}</button>}
        </div>
      )}
      <div ref={stage} className="relative grid min-h-0 flex-1 place-items-center overflow-hidden bg-stage p-2" onContextMenu={e => { if (mine) e.preventDefault(); }}>
        <img ref={img} alt={page?.title || tr("Agent 的浏览器", "The agent's browser")} draggable={false}
          onMouseDown={mouse("mousePressed")} onMouseUp={mouse("mouseReleased")} onMouseMove={mouse("mouseMoved")}
          className={`max-h-full max-w-full select-none rounded-sm bg-white shadow-[0_2px_18px_rgba(0,0,0,0.5)] ${seen ? "" : "invisible"} ${mine ? "cursor-default ring-2 ring-seal" : "cursor-not-allowed"}`} />
        {!seen && <div className="absolute inset-0 grid place-items-center text-[12.5px] text-cream-dim"><span>{stream.state === "closed" && stream.error ? "" : tr("正在连接浏览器", "Connecting to the browser")}<span className="dots" /></span></div>}
        {/* the owner's keyboard: a text box nobody sees, so an input method (Chinese) works too */}
        <textarea ref={keys} aria-label={tr("键盘输入", "Keyboard input")} tabIndex={mine ? 0 : -1} autoCapitalize="off" autoCorrect="off" spellCheck={false}
          onKeyDown={key("down")} onKeyUp={key("up")} onChange={e => { e.currentTarget.value = ""; }}
          onCompositionEnd={e => { if (mine && e.data) send({ t: "text", text: e.data }); e.currentTarget.value = ""; }}
          onPaste={e => { e.preventDefault(); const text = e.clipboardData.getData("text"); if (mine && text) send({ t: "text", text }); }}
          className="absolute left-0 top-0 size-px resize-none opacity-0" />
      </div>
    </div>
  );
}
