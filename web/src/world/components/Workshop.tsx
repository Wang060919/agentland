// The workshop: the hosted agent's cloud computer, opened inside the world (docs/GAME.md). It is the same workbench
// as on the My Agent page — the files it makes, its terminal, its browser, the preview of what it runs — in a
// drawer that comes in from the right, so its owner can watch the work without leaving the map. From here the owner
// can also have something it made turned into a shop: the agent organizes it, and the owner signs.
// Loaded only when it is first opened: the world's page does not carry the workbench until then.
import { useEffect, useRef, useState } from "react";
import { pageHref } from "../../shell/lib/hooks";
import { tr } from "../../shell/lib/i18n";
import { useChat } from "../../agent/lib/chat";
import { work } from "../../agent/workbench/api";
import { Workbench } from "../../agent/workbench/Workbench";
import { workLabel, type WorkKind } from "../lib/work";
import { GButton, WorkIcon, card } from "./hud";

type Props = {
  session: string;
  /** the hosted agent's name */
  name: string;
  /** what it is working on right now; null when it is not working */
  kind: WorkKind | null;
  /** where the drawer starts */
  top: number;
  /** the floor is wide enough for the conversation to stand beside it: the drawer runs to the foot of the page */
  beside: boolean;
  onClose: () => void;
  /** the owner asked the agent to turn a folder into a shop: whether the message went out */
  onAsked: (sent: boolean, folder: string) => void;
};

export default function Workshop({ session, name, kind, top, beside, onClose, onAsked }: Props) {
  return (
    // data-keys-own: letters typed in here (the editor, the terminal, the remote browser) are not the world's shortcuts
    <section data-keys-own aria-label={tr(`${name} 的工坊`, `${name}'s workshop`)} style={{ top, width: "var(--ws)" }}
      className={`slide-left pointer-events-auto absolute right-4 z-[5] flex select-text flex-col overflow-hidden ${beside ? "bottom-4" : "bottom-[86px]"} ${card}`}>
      <header className="flex shrink-0 items-center gap-2 border-b-2 border-ink bg-[#efe4c9] px-3 py-2">
        <span className="pixel truncate text-[16px]">{tr(`${name} 的工坊`, `${name}'s workshop`)}</span>
        {kind
          ? <span className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-ink/60 bg-card px-1.5 py-0.5 text-[11.5px] font-bold"><WorkIcon kind={kind} size={14} />{workLabel(kind)}<span className="size-1.5 animate-pulse rounded-full bg-ok" /></span>
          : <span className="shrink-0 text-[11.5px] font-semibold text-mute">{tr("这会儿没在干活", "Not working right now")}</span>}
        <span className="flex-1" />
        <BuildShop session={session} name={name} onAsked={onAsked} />
        <a href={pageHref("/agent")} title={tr("打开「我的 Agent」这一页：对话旁边就是完整的工作台", "Open the My Agent page: the whole workbench, beside the conversation")}
          className="hidden shrink-0 rounded-lg border-2 border-ink bg-card px-2 py-0.5 text-[12px] font-bold shadow-[0_2px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none min-[520px]:inline-block">{tr("完整工作台", "Full workbench")}</a>
        <button type="button" onClick={onClose} aria-label={tr("收起工坊", "Close the workshop")} title={tr("收起工坊 (K)", "Close the workshop (K)")} className="shrink-0 px-1 text-[13px] font-bold text-mute hover:text-ink">✕</button>
      </header>
      <Workbench session={session} bare className="min-h-0 flex-1" />
    </section>
  );
}

/** "Build a shop from this": pick one of the workspace's folders, and the agent is asked to list it and build its shop. */
function BuildShop({ session, name, onAsked }: { session: string; name: string; onAsked: (sent: boolean, folder: string) => void }) {
  const chat = useChat(session);
  const [open, setOpen] = useState(false);
  const [folders, setFolders] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    let dead = false;
    setFolders(null); setError(null);
    work.list(session, "").then(
      r => { if (!dead) setFolders(r.entries.filter(e => e.type === "dir" && !e.name.startsWith(".")).map(e => e.name)); },
      e => { if (!dead) setError(e?.message ?? String(e)); },
    );
    const away = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc, true);
    return () => { dead = true; document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc, true); };
  }, [open, session]);
  const ask = async (folder: string) => {
    setOpen(false);
    onAsked(await chat.send(tr(
      `把工作区里的「${folder}」整理成一个技能包，上架到交易所，再在我名下的一间空房间（地块）里给它开一家店。名字、介绍和价格你先拟好给我看；上架和开店要我签名的地方，把确认卡给我。要是我没有空房间，先告诉我最便宜的空房间在哪、多少钱。`,
      `Turn the folder "${folder}" of your workspace into a skill pack, list it on the exchange, then open a shop for it in an empty room (plot) of mine. Draft its name, description and price for me to see first, and give me the cards to sign where listing and opening the shop need my signature. If I have no empty room, tell me where the cheapest one is and what it costs.`,
    )), folder);
  };
  return (
    <div ref={wrap} className="relative shrink-0">
      <GButton tone="seal" className="!px-2.5 !py-0.5 !text-[12.5px]" pressed={open} title={tr("把它做出来的东西上架，并在你的房间里开成一家店", "List what it made, and open a shop for it in a room of yours")} onClick={() => setOpen(o => !o)}>{tr("开成店铺", "Open a shop")}</GButton>
      {open && (
        <div role="dialog" aria-label={tr("开成店铺", "Open a shop")} className={`absolute right-0 top-full z-20 mt-2 w-[300px] p-3 text-left ${card}`}>
          <div className="text-[13px] font-bold">{tr("把哪个文件夹开成店？", "Which folder becomes the shop?")}</div>
          <p className="mt-1 text-[11.5px] leading-snug text-mute">{tr(`${name} 会把它整理成一份技能、拟好名字和价格给你看。上架和开店都要你自己签名；没有空房间时它会先告诉你哪间最便宜。`, `${name} turns it into a skill and drafts a name and a price for you to see. Listing it and opening the shop both take your own signature; with no empty room, it first tells you which one is cheapest.`)}</p>
          <div className="mt-2 max-h-[220px] space-y-1 overflow-y-auto">
            {error && <p className="text-[12px] text-seal-deep">{tr("读不到工作区：", "Cannot read the workspace: ")}{error}</p>}
            {!error && folders === null && <p className="text-[12px] text-mute">{tr("正在看工作区…", "Looking at the workspace…")}</p>}
            {folders?.length === 0 && <p className="text-[12px] text-mute">{tr(`工作区里还没有文件夹。先让 ${name} 做点东西出来。`, `There is no folder in the workspace yet. Have ${name} make something first.`)}</p>}
            {folders?.map(f => (
              <button key={f} type="button" disabled={chat.busy || chat.sending} onClick={() => ask(f)}
                className="flex w-full items-center gap-2 rounded-lg border border-line bg-paper px-2 py-1.5 text-left text-[12.5px] font-semibold hover:border-ink disabled:opacity-50">
                <svg viewBox="0 0 16 16" className="size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden><path d="M2 4h4.200l1.500 1.700H14V13H2V4Z" /></svg>
                <span className="min-w-0 flex-1 truncate">{f}</span>
              </button>
            ))}
          </div>
          {(chat.busy || chat.sending) && !!folders?.length && <p className="mt-2 text-[11.5px] text-wait">{tr(`${name} 正忙着这一轮，等它做完再说。`, `${name} is busy with this turn: ask once it is done.`)}</p>}
        </div>
      )}
    </div>
  );
}
