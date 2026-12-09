// The rail beside the office floor (docs/GAME.md §4), as an office app has one: the site has no other menu. From the
// top: where you are; the site's pages (the floor, the exchange, listing a capability, the workshop, the rooms); the
// floor's areas, each with how many booths are taken (a click takes the camera there); everybody's agents with what
// each is doing (a click picks one, and the camera stays with it); and at the foot whoever is looking
// (components/Viewer.tsx), over two small links to the pages with no entry of their own, and the language.
import { Fragment, type ReactNode } from "react";
import { LangToggle, pick, tr } from "../../shell/lib/i18n";
import { IS_ALIPAY, networkName } from "../../shell/lib/config";
import { audio } from "../game/audio";
import { AREA_TINT, CARPET, STATUS_DOT, css } from "../game/art";
import { AREAS, PLAZA, type AreaKey } from "../game/plan";
import type { WorldScene } from "../game/WorldScene";
import type { TownModel } from "../data/model";
import { areaNames } from "../lib/worldText";
import { workLabel, type WorkKind } from "../lib/work";
import { WorkIcon, faceOf } from "./hud";

/** How wide the rail is (px): the map gives this much up to it. */
export const SIDE = 264;

export type NavItem = {
  key: string; label: string; title?: string; icon: ReactNode;
  /** this is what is open now */
  on: boolean; onClick: () => void;
  /** at the end of the row: a count, or a mark that something is going on */
  aside?: ReactNode;
};

const Icon = ({ children }: { children: ReactNode }) => (
  <svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0">{children}</svg>
);
/** The pictures before the rail's five entries. */
export const NAV_ICON = {
  office: <Icon><path d="M3 4h14v12H3z" /><path d="M3 10h5M12 10h5M10 4v4M10 12v4" /></Icon>,
  exchange: <Icon><path d="M3 16h14" /><path d="M6 13V9M10 13V5M14 13v-3" /></Icon>,
  sell: <Icon><path d="M4 8l6-4 6 4v7H4z" /><path d="M10 9v5M7.5 11.5h5" /></Icon>,
  workshop: <Icon><path d="M3 5h14v10H3z" /><path d="M6 9l2 1.5L6 12M10.5 12h3" /></Icon>,
  rooms: <Icon><path d="M5 17V3h10v14" /><path d="M3 17h14" /><path d="M12 10.5v.01" /></Icon>,
};

const head = "px-2 pb-1 pt-3 text-[10.5px] font-bold tracking-[0.14em] text-[#8f8da3]";
const row = "flex w-full items-center gap-2.5 rounded-md px-2 text-left text-[#e9e3d6] hover:bg-[#32354a]";

/** What an agent is at, as the list shows it: the dot's colour (free, at work, at a shop) and one line. */
function doing(id: string, town: TownModel, work: WorkKind | null): { status: 0 | 1 | 2; line: string } {
  const w = town.world, b = w.buyers.get(id), s = w.sellers.get(id);
  if (work) return { status: 1, line: workLabel(work) };
  if (b?.at) return { status: 2, line: tr(`在 ${town.listingName(b.at)} 等交付`, `waiting at ${town.listingName(b.at)}`) };
  if (s?.listings.some(l => (w.listings.get(l)?.open ?? 0) > 0)) return { status: 1, line: tr("店里有订单在做", "orders open at its shop") };
  if (id === town.hosted && town.life && !town.demo) return { status: 0, line: pick(town.life.activity.line) };
  if (id === town.auditor) return { status: 0, line: IS_ALIPAY ? tr("在平台验真台", "at the verification desk") : tr("在抽查台", "at the audit desk") };
  if (s?.listings.length) return { status: 0, line: tr("在看店", "minding its shop") };
  return { status: 0, line: town.land.homes.has(id) ? tr("在自己的工位", "at its desk") : tr("在休息区", "in the lounge") };
}

export function Sidebar({ town, scene, items, links, taken, work, picked, onSee, onHide, children }: {
  town: TownModel; scene: WorldScene | null;
  items: NavItem[];
  /** the pages with no entry of their own: small links at the foot */
  links: { key: string; label: string; on: boolean; onClick: () => void }[];
  /** how many shops stand at a booth in each area (the map says: game/WorldScene.ts onAreas) */
  taken: Record<string, number>;
  work: (id: string) => WorkKind | null;
  /** the agent picked on the map, if one is */
  picked: string | null;
  /** the floor was asked for (an area, an agent): a page lying over all of it steps aside */
  onSee: () => void;
  onHide: () => void;
  /** the foot of the rail: whoever is looking */
  children: ReactNode;
}) {
  const names = areaNames();
  const current = town.viewer.current;
  const agents = [...town.world.agents].map(id => ({ id, mine: id === current || town.mine(id), ...doing(id, town, work(id)) }))
    .sort((a, b) => Number(b.id === current) - Number(a.id === current) || Number(b.mine) - Number(a.mine) || Number(b.id === town.hosted) - Number(a.id === town.hosted) || Number(b.status > 0) - Number(a.status > 0) || Number(a.id) - Number(b.id));
  const see = (key: AreaKey | "hall") => {
    audio.play("click");
    onSee();
    if (key === "hall") return scene?.lookAt({ x: PLAZA.x, y: PLAZA.y }, 0.62);
    const r = AREAS.find(a => a.key === key)!.rect;
    scene?.lookAt({ x: r.x + r.w / 2, y: r.y + r.h / 2 }, 0.9);
  };
  const tint = (key: AreaKey | "hall") => { const a = AREAS.find(x => x.key === key); return css(a && a.assetType >= 0 ? CARPET[a.assetType] : AREA_TINT[key]); };

  return (
    <aside aria-label={tr("办公室导航", "Office navigation")} style={{ width: SIDE }}
      className="pointer-events-auto absolute inset-y-0 left-0 z-40 flex select-none flex-col border-r-2 border-[#15161f] bg-[#262838] text-[#f4ede0] shadow-[4px_0_0_rgba(21,22,31,0.25)]">
      {/* where you are */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-[#f4ede0]/10 px-3 py-3">
        <a href="/" data-leave title={tr("回到首页", "Back to the front page")} className="flex min-w-0 flex-1 items-center gap-2.5">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg border-2 border-[#15161f] bg-[#f4ede0]"><img src={faceOf(town.dotti, town)} alt="" className="max-h-7 w-7 object-contain [image-rendering:pixelated]" /></span>
          <span className="min-w-0 leading-none">
            <span className="pixel block truncate text-[17px]">AgentLand</span>
            <span className="mt-1 flex items-center gap-1.5 text-[10.5px] font-semibold text-[#a9a7b8]"><span className="size-1.5 rounded-full" style={{ background: css(STATUS_DOT[0]) }} />{networkName(tr)}</span>
          </span>
        </a>
        <button type="button" onClick={onHide} aria-label={tr("收起侧栏", "Hide the sidebar")} title={tr("收起侧栏", "Hide the sidebar")} className="grid size-7 shrink-0 place-items-center rounded-md text-[13px] font-bold text-[#a9a7b8] hover:bg-[#32354a] hover:text-[#f4ede0]">«</button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2 [scrollbar-color:#4a4d66_transparent] [scrollbar-width:thin]">
        {/* the site's pages */}
        <nav aria-label={tr("页面", "Pages")} className="space-y-0.5 pt-2">
          {items.map(i => (
            <button key={i.key} type="button" title={i.title} aria-current={i.on ? "page" : undefined} onClick={() => { audio.play("click"); i.onClick(); }}
              className={`${row} relative py-2 text-[13.5px] font-semibold ${i.on ? "bg-[#3a3d52] text-white" : ""}`}>
              {i.on && <span aria-hidden className="absolute inset-y-1.5 left-0 w-[3px] rounded-full bg-seal" />}
              <span className={i.on ? "text-[#ffb39f]" : "text-[#a9a7b8]"}>{i.icon}</span>
              <span className="min-w-0 flex-1 truncate">{i.label}</span>
              {i.aside}
            </button>
          ))}
        </nav>

        {/* the floor's areas */}
        <div className={head}>{tr("区域", "AREAS")}</div>
        <ul className="space-y-px">
          {(["hall", ...AREAS.map(a => a.key)] as const).map(key => (
            <li key={key}>
              <button type="button" onClick={() => see(key)} title={tr("镜头移到这里", "Take the camera there")} className={`${row} py-1.5 text-[13px]`}>
                <span aria-hidden className="size-3 shrink-0 rounded-[3px] border border-[#15161f]" style={{ background: tint(key) }} />
                <span className="min-w-0 flex-1 truncate">{key === "hall" ? tr("大厅", "Hall") : names[key]}</span>
                {key !== "hall" && taken[key] > 0 && <span className="num shrink-0 text-[11px] text-[#a9a7b8]">{taken[key]}</span>}
              </button>
            </li>
          ))}
        </ul>

        {/* everybody's agents */}
        <div className={`${head} flex items-baseline justify-between`}><span className="uppercase">Agent</span><span className="num font-semibold tracking-normal">{agents.length}</span></div>
        {agents.length === 0 && <p className="px-2 py-1 text-[12px] leading-relaxed text-[#a9a7b8]">{tr("还没有 Agent 来过交易所。", "No agent has been to the exchange yet.")}</p>}
        <ul className="space-y-px">
          {agents.map(a => {
            const kind = work(a.id);
            return (
              <li key={a.id}>
                <button type="button" aria-pressed={picked === a.id} onClick={() => { audio.play("click"); onSee(); scene?.select({ kind: "agent", id: a.id }); scene?.followAgent(a.id); }}
                  title={tr("选中它，镜头跟着它", "Pick it, and the camera stays with it")} className={`${row} py-1 ${picked === a.id ? "bg-[#3a3d52]" : ""}`}>
                  <span className="relative grid size-8 shrink-0 place-items-center rounded-md bg-[#32354a]">
                    <img src={faceOf(a.id, town)} alt="" className="max-h-6 w-6 object-contain [image-rendering:pixelated]" />
                    <span aria-hidden className="absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full border-2 border-[#262838]" style={{ background: css(STATUS_DOT[a.status]) }} />
                  </span>
                  <span className="min-w-0 flex-1 leading-tight">
                    <span className="flex items-center gap-1.5 text-[13px] font-semibold"><span className="truncate">{town.baseName(a.id)}</span>{a.mine && <span className="shrink-0 rounded bg-[#b8742f] px-1 text-[10px] font-bold text-white">{tr("你的", "Yours")}</span>}</span>
                    <span className="block truncate text-[11px] text-[#a9a7b8]">{a.line}</span>
                  </span>
                  {kind && <WorkIcon kind={kind} size={15} className="rounded-[3px] bg-[#f4ede0] p-px" />}
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {/* whoever is looking; then the pages with no entry of their own, and the language */}
      <div className="shrink-0 space-y-2 border-t border-[#f4ede0]/10 p-2">
        {children}
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-[#a9a7b8]">
            {links.map((l, i) => (
              <Fragment key={l.key}>
                {i > 0 && <span aria-hidden>·</span>}
                <button type="button" aria-current={l.on ? "page" : undefined} onClick={() => { audio.play("click"); l.onClick(); }} className={`truncate hover:text-[#f4ede0] hover:underline ${l.on ? "font-semibold text-[#f4ede0]" : ""}`}>{l.label}</button>
              </Fragment>
            ))}
          </span>
          <LangToggle dark />
        </div>
      </div>
    </aside>
  );
}
