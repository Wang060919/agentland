// The owner's conversations with their agent, like the list down the side of any chat app: start a new one,
// switch, rename, delete. Each has its own messages, files and workspace (agent/chat-index.mjs, agent/workspace.mjs).
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { deleteConversation, newConversation, renameConversation, switchSession, useConversations, useCurrentSession, type Conversation } from "../lib/chat";
import { tr } from "../../shell/lib/i18n";

function ago(ms: number) {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (s < 60) return tr("刚刚", "just now");
  if (s < 3600) return tr(`${Math.floor(s / 60)} 分钟前`, `${Math.floor(s / 60)}m ago`);
  if (s < 86400) return tr(`${Math.floor(s / 3600)} 小时前`, `${Math.floor(s / 3600)}h ago`);
  return new Date(ms).toLocaleDateString(tr("zh-CN", "en-GB"), { month: "short", day: "numeric" });
}

function Row({ c, active, onError }: { c: Conversation; active: boolean; onError: (m: string | null) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(c.title);
  const box = useRef<HTMLInputElement>(null);
  useEffect(() => { if (editing) box.current?.select(); }, [editing]);
  const title = c.title || tr("新对话", "New chat");
  const save = async () => {
    setEditing(false);
    if (draft.trim() === c.title) return;
    try { onError(null); await renameConversation(c.id, draft); } catch (e: any) { onError(e.message); }
  };
  const remove = async () => {
    if (!window.confirm(tr(`删除「${title}」？它的消息、文件和工作区都会删除，不能恢复。`, `Delete “${title}”? Its messages, files and workspace are deleted for good.`))) return;
    try { onError(null); await deleteConversation(c.id); } catch (e: any) { onError(e.message); }
  };
  if (editing) return (
    <input ref={box} value={draft} maxLength={60} onChange={e => setDraft(e.target.value)} onBlur={save} aria-label={tr("对话名称", "Conversation name")}
      onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); save(); } if (e.key === "Escape") { setDraft(c.title); setEditing(false); } e.stopPropagation(); }}
      className="w-full rounded-lg border border-ink bg-paper px-3 py-2 text-[13px] outline-none" />
  );
  return (
    <div className={`group relative rounded-lg ${active ? "bg-rule" : "hover:bg-rule/60"}`}>
      <button type="button" onClick={() => switchSession(c.id)} aria-current={active ? "true" : undefined} title={title}
        className="block w-full min-w-0 px-3 py-2 pr-14 text-left">
        <span className="flex items-center gap-1.5">
          {(c.busy || c.waiting) && <span className={`size-1.5 shrink-0 rounded-full ${c.waiting ? "bg-seal" : "animate-pulse bg-wait"}`} title={c.waiting ? tr("等你拍板", "Waiting for you") : tr("在办事", "Working")} />}
          <span className={`truncate text-[13px] ${active ? "font-semibold text-ink" : "text-ink-2"}`}>{title}</span>
        </span>
        <span className="mt-0.5 block text-[11px] text-mute">{ago(c.updatedAt)}</span>
      </button>
      <span className={`absolute right-1.5 top-1/2 flex -translate-y-1/2 gap-0.5 ${active ? "" : "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"}`}>
        <button type="button" onClick={() => { setDraft(c.title); setEditing(true); }} aria-label={tr(`给「${title}」改名`, `Rename “${title}”`)} title={tr("改名", "Rename")} className="grid size-6 place-items-center rounded text-[12px] text-mute hover:bg-card hover:text-ink">✎</button>
        <button type="button" onClick={remove} aria-label={tr(`删除「${title}」`, `Delete “${title}”`)} title={tr("删除", "Delete")} className="grid size-6 place-items-center rounded text-[13px] text-mute hover:bg-card hover:text-seal-deep">×</button>
      </span>
    </div>
  );
}

/** The list itself. `onPick` is called after switching (a menu closes itself with it). */
export function ConversationList({ className = "", onPick }: { className?: string; onPick?: () => void }) {
  const { list, loaded, error } = useConversations();
  const current = useCurrentSession();
  const [problem, setProblem] = useState<string | null>(null);
  const fresh = !list.some(c => c.id === current); // a new conversation: on the agent's side from its first message
  return (
    <div className={`flex min-h-0 flex-col ${className}`} onClick={e => { if ((e.target as HTMLElement).closest("button[aria-current], button[data-new]")) onPick?.(); }}>
      <div className="shrink-0 p-2">
        <button type="button" data-new onClick={() => newConversation()} className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-line bg-paper px-3 py-2 text-[13px] font-semibold text-ink hover:border-ink">
          <span className="text-[15px] leading-none">＋</span>{tr("新对话", "New chat")}
        </button>
      </div>
      <nav aria-label={tr("对话", "Conversations")} className="scroll-y min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
        {fresh && <div aria-current="true" className="rounded-lg bg-rule px-3 py-2"><span className="block truncate text-[13px] font-semibold">{tr("新对话", "New chat")}</span><span className="mt-0.5 block text-[11px] text-mute">{tr("发第一条消息后保存", "Saved with its first message")}</span></div>}
        {list.map(c => <Row key={c.id} c={c} active={c.id === current} onError={setProblem} />)}
        {loaded && !list.length && !fresh && <p className="px-3 py-2 text-[12px] text-mute">{tr("还没有对话。", "No conversations yet.")}</p>}
        {(problem || error) && <p role="alert" className="px-3 py-2 text-[12px] text-seal-deep">{problem ?? error}</p>}
      </nav>
    </div>
  );
}

/**
 * For a narrow space: the current conversation's name, opening the list on click. The list is drawn on top of
 * everything (a portal), next to the button and inside the window, so no small frame (the floating chat) cuts it off.
 */
export function ConversationMenu() {
  const { list } = useConversations();
  const current = useCurrentSession();
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null);
  const WIDTH = 280;
  useEffect(() => {
    if (!at) return;
    const away = (e: PointerEvent) => { const t = e.target as Node; if (!button.current?.contains(t) && !panel.current?.contains(t)) setAt(null); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { setAt(null); button.current?.focus(); } };
    const moved = () => setAt(null);
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    window.addEventListener("resize", moved);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); window.removeEventListener("resize", moved); };
  }, [at]);
  const toggle = () => {
    if (at) return setAt(null);
    const r = button.current!.getBoundingClientRect();
    setAt({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - WIDTH - 8)) });
  };
  const title = list.find(c => c.id === current)?.title || tr("新对话", "New chat");
  return (
    <>
      <button ref={button} type="button" onClick={toggle} aria-expanded={!!at} title={tr("切换对话", "Switch conversation")} className="flex max-w-[170px] items-center gap-1 rounded-md border border-line px-2 py-1 text-[11.5px] font-semibold text-ink-2 hover:border-ink">
        <span className="truncate">{title}</span><span className="text-mute">▾</span>
      </button>
      {at && createPortal(
        <div ref={panel} style={{ position: "fixed", top: at.top, left: at.left, width: WIDTH }} className="z-50 flex max-h-[min(60vh,380px)] flex-col rounded-xl border border-line bg-card shadow-[0_16px_40px_-16px_rgba(28,25,17,0.45)]">
          <ConversationList onPick={() => setAt(null)} />
        </div>,
        document.body,
      )}
    </>
  );
}
