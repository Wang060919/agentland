// The site's pages, shown over the office's floor (docs/GAME.md §4): there is no other place they are shown. Links
// to them anywhere on the office's page, the agent opening a page for its owner (go()), and the pages' own tabs and
// links all land in this one window, which has its own Back and Forward. So the office never leaves, and nobody on
// it moves. The window has two sizes. Opened from the rail, or by an address that names a page (/world/#/market), a
// page fills the floor, and the address names it: a reload comes back to it, and the address can be passed on.
// Opened from the map or the conversation it stands to one side, so the map stays in view, and the address stays
// the office's own. A button on its title bar switches between the two. No iframe: the window is part of
// the same page, so signing in it works exactly as anywhere else (agent/lib/agentAuth.ts refuses to sign inside a
// frame). A page that belongs under another (the listing form under the seller's page) says so, and Back leads
// there when the window has nowhere to go back to. The two pages that stand alone (the front page, the projection
// screen) open in a tab of their own.
import { Suspense, lazy, useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { UpTo, Visible, isTownPath, pageHref, setPageOpener, setShownPath, sitePathOf, standsAlone } from "../../shell/lib/hooks";
import { tr } from "../../shell/lib/i18n";
import { FloatingWindow, type Box } from "../components/FloatingWindow";
import { isAgentChat, pageName, siteRoute } from "./paths";

export type { Box };
/** The pages themselves come with the window the first time one opens: the office's page does not carry them until then. */
const SitePage = lazy(() => import("./SitePage"));

/** How much of the floor a page takes: all of it, or a window to one side with the map beside it. */
export type PageSize = "full" | "side";
type Nav = { stack: string[]; at: number; open: boolean; size: PageSize; /** goes up every time a page is shown */ seq: number };

export type PageWindowState = {
  /** the page shown, or null while the window is closed */
  path: string | null;
  /** the page it showed last, open or not: once opened, the window stays mounted (a half-written listing survives closing it) */
  last: string | null;
  size: PageSize;
  /** show a page: at `size`, or at the size the window has now (to one side when it is closed) */
  open: (path: string, size?: PageSize) => void;
  setSize: (size: PageSize) => void;
  close: () => void;
  back: () => void;
  /** go to the page this one belongs under, as if the window had come from there: Forward leads here again */
  backTo: (path: string) => void;
  forward: () => void;
  canBack: boolean;
  canForward: boolean;
  /** goes up whenever a page is shown, so the page around it can make room */
  seq: number;
};

/** The size a page opens at when nobody says: the conversation with its workbench needs the floor, the rest stand aside. */
const sizeFor = (path: string): PageSize => (isAgentChat(path) ? "full" : "side");

/**
 * Show the site's pages over this page: go(), a click on a link to one of them anywhere here, and an address a
 * page sets itself (#/…) all open there. Off (`enabled` false) it changes nothing.
 */
export function usePageWindow(enabled: boolean): PageWindowState {
  const [nav, setNav] = useState<Nav>({ stack: [], at: 0, open: false, size: "side", seq: 0 });
  /** `size`: the size to show it at; without one, the size the window has, or `closed` (else the page's own) while it is closed */
  const showAt = useCallback((path: string, size?: PageSize, closed?: PageSize) => setNav(n => {
    if (!n.open) return { stack: [path], at: 0, open: true, size: size ?? closed ?? sizeFor(path), seq: n.seq + 1 };
    const to = size ?? n.size;
    if (n.stack[n.at] === path) return to === n.size ? n : { ...n, size: to };
    const stack = [...n.stack.slice(0, n.at + 1), path].slice(-40);
    return { stack, at: stack.length - 1, open: true, size: to, seq: n.seq + 1 };
  }), []);
  const open = useCallback((path: string, size?: PageSize) => showAt(path, size), [showAt]);
  const setSize = useCallback((size: PageSize) => setNav(n => (n.open && n.size !== size ? { ...n, size } : n)), []);
  const close = useCallback(() => setNav(n => (n.open ? { ...n, open: false } : n)), []);
  const back = useCallback(() => setNav(n => (n.open && n.at > 0 ? { ...n, at: n.at - 1, seq: n.seq + 1 } : n)), []);
  const backTo = useCallback((path: string) => setNav(n => (n.open && n.at === 0 ? { ...n, stack: [path, ...n.stack].slice(0, 40), seq: n.seq + 1 } : n)), []);
  const forward = useCallback(() => setNav(n => (n.open && n.at < n.stack.length - 1 ? { ...n, at: n.at + 1, seq: n.seq + 1 } : n)), []);

  useEffect(() => {
    if (!enabled) return;
    // the office itself closes the window (that is where we are); any other page opens in it
    const show = (path: string) => { if (isTownPath(path)) close(); else open(path); };
    setPageOpener(path => { show(path); return true; });
    // A link to one of the site's pages, clicked anywhere on this page, once the page's own handlers have had their
    // say. A click with a modifier key, or a link meant for another tab, still does what the browser does.
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download") || a.closest("[data-leave]")) return;
      const path = sitePathOf(a.href);
      if (path === null) return;
      e.preventDefault();
      if (isTownPath(path) || siteRoute(path)) show(path);
      else window.open(pageHref(path), "_blank", "noopener"); // a page that stands alone: a tab of its own, and the office stays
    };
    // An address that names a page: the one the office was opened at (a link from the front page, an older address
    // of the exchange), one typed in, or one a page set itself (location.hash = "/listing/…"). Shown in the window
    // that is open, as it stands; with none open, the page fills the floor. The office's own address is put back
    // here, and the page that fills the floor is named in it again below.
    const fromAddress = () => {
      if (window.location.hash.includes("alipay_oauth=1")) return;
      const path = sitePathOf(window.location.href);
      if (path === null || isTownPath(path)) return;
      try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch { /* the address keeps its tail */ }
      if (siteRoute(path)) showAt(path, undefined, "full");
      else if (standsAlone(path)) show(path); // the window says it opens in a tab of its own
      // anything else leads nowhere: the office as it is
    };
    document.addEventListener("click", onClick);
    window.addEventListener("hashchange", fromAddress);
    fromAddress();
    return () => { setPageOpener(null); document.removeEventListener("click", onClick); window.removeEventListener("hashchange", fromAddress); };
  }, [enabled, open, showAt, close]);

  const path = nav.open ? nav.stack[nav.at] ?? null : null;
  // The address names the page that fills the floor (/world/#/market), so a reload comes back to it and the address
  // can be passed on. A page standing to one side is a window over the office: the address stays the office's own.
  // Written in place of the entry there is: the browser's Back still leaves the office, the window's own goes back
  const named = path && nav.size === "full" && siteRoute(path) ? path : null;
  useEffect(() => {
    if (!enabled || window.location.hash.includes("alipay_oauth=1")) return;
    const now = window.location.hash, want = named ? `#${named}` : "";
    if (now === want || (now !== "" && !now.startsWith("#/"))) return; // another kind of address (#plot=…) is not this window's to change
    try { history.replaceState(null, "", window.location.pathname + window.location.search + want); } catch { /* the address stays as it is */ }
  }, [enabled, named]);
  // the agent is told which page its owner is looking at, so "this" means the page in the window
  useEffect(() => { setShownPath(path); return () => setShownPath(null); }, [path]);
  return { path, last: nav.stack[nav.at] ?? null, size: nav.size, open, setSize, close, back, backTo, forward, canBack: nav.open && nav.at > 0, canForward: nav.open && nav.at < nav.stack.length - 1, seq: nav.seq };
}

/** A page the office does not show (it stands alone, or the address leads nowhere): say so, and open it in a tab of its own. */
function Elsewhere({ path }: { path: string }) {
  const name = pageName(path);
  return (
    <div className="grid h-full place-items-center p-6 text-center">
      <div className="max-w-sm">
        <p className="text-[15px] font-semibold">{tr(`「${name}」不在办公室里打开`, `“${name}” does not open inside the office`)}</p>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-2">{tr("这一页有它自己的地址。在新标签页里打开它，办公室留在这里。", "This page has an address of its own. Open it in a new tab, and the office stays here.")}</p>
        <a href={pageHref(path)} target="_blank" rel="noopener" className="mt-4 inline-block rounded-md bg-seal px-4 py-2 text-[13.5px] font-semibold text-card hover:bg-seal-deep">{tr("在新标签页打开 ↗", "Open in a new tab ↗")}</a>
      </div>
    </div>
  );
}

const icon = "grid size-7 shrink-0 place-items-center rounded-lg text-[15px] font-bold text-ink hover:bg-card disabled:opacity-30 disabled:hover:bg-transparent";

/** The window itself: mounted from the first page it shows, hidden while closed. */
export function PageWindow({ win, first, full, lead, storageKey, className = "", style, onBox }: {
  win: PageWindowState;
  /** where it stands to one side until it is moved by hand */
  first: () => Box;
  /** the floor it fills at full size */
  full: Box;
  /** at the head of the title bar while it fills the floor: what the floor's own corner holds otherwise (the way back to the rail) */
  lead?: ReactNode;
  storageKey: string;
  className?: string;
  style?: CSSProperties;
  onBox?: (box: Box) => void;
}) {
  // the page the one shown belongs under, as that page says itself (shell/components/shell.tsx <Page back>)
  const [up, setUp] = useState<string | null>(null);
  const shown = win.last;
  if (!shown) return null;
  const name = pageName(shown), filled = win.size === "full";
  const upName = !win.canBack && up ? pageName(up) : null;
  return (
    <FloatingWindow storageKey={storageKey} first={first} pinned={filled ? full : null} minW={340} minH={300} label={tr(`页面：${name}`, `Page: ${name}`)} hidden={!win.path} focusKey={win.seq} ownKeys onBox={onBox} style={style}
      onKeyDown={e => { if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); win.close(); } }}
      className={`overflow-hidden rounded-2xl border-2 border-ink bg-paper shadow-[0_18px_44px_-16px_rgba(28,25,17,0.55)] ${className}`}>
      {drag => (
        <>
          <header {...drag} title={drag.title || undefined} className={`${drag.className} flex shrink-0 items-center gap-0.5 border-b-2 border-ink bg-[#efe4c9] px-1.5 py-1`}>
            {filled && lead}
            <button type="button" className={icon} disabled={!win.canBack && !up} onClick={() => { if (win.canBack) win.back(); else if (up) win.backTo(up); }}
              aria-label={upName ? tr(`回到「${upName}」`, `Back to “${upName}”`) : tr("后退", "Back")} title={upName ? tr(`回到「${upName}」`, `Back to “${upName}”`) : tr("后退", "Back")}>←</button>
            <button type="button" className={icon} disabled={!win.canForward} onClick={win.forward} aria-label={tr("前进", "Forward")} title={tr("前进", "Forward")}>→</button>
            <span className="pixel min-w-0 flex-1 truncate px-1.5 text-[15px]">{name}</span>
            <button type="button" aria-pressed={filled} onClick={() => win.setSize(filled ? "side" : "full")}
              title={filled ? tr("缩到一边，旁边还能看到地图", "Move it to one side, with the map beside it") : tr("铺满办公室的地图区", "Fill the office's floor")}
              className="hidden shrink-0 rounded-lg border-2 border-ink bg-card px-2 py-0.5 text-[12px] font-bold shadow-[0_2px_0_rgba(28,25,17,0.3)] active:translate-y-[2px] active:shadow-none min-[440px]:inline-block">{filled ? tr("靠边", "To the side") : tr("铺满", "Fill")}</button>
            <button type="button" className={icon} onClick={win.close} aria-label={tr("关闭这一页", "Close this page")} title={tr("关闭（Esc）", "Close (Esc)")}>✕</button>
          </header>
          <div className="page-window min-h-0 flex-1 select-text overflow-hidden">
            <UpTo.Provider value={setUp}>
              <Visible.Provider value={!!win.path}>
                <Suspense fallback={<div className="grid h-full place-items-center text-[13px] text-mute">{tr("正在打开…", "Opening…")}</div>}>
                  {siteRoute(shown) ? <SitePage path={shown} /> : <Elsewhere path={shown} />}
                </Suspense>
              </Visible.Provider>
            </UpTo.Provider>
          </div>
        </>
      )}
    </FloatingWindow>
  );
}
