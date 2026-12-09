import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { tr } from "./i18n";

/** False inside a page that stays mounted while hidden (see <Keep> in shell/components/shell.tsx): polling pauses there. */
export const Visible = createContext(true);

const REFRESH = "al:refresh";
/** Have everything on screen read its data again now, instead of at its next interval. */
export const refreshData = () => { window.dispatchEvent(new Event(REFRESH)); };

/** Runs `fn` now and every `intervalMs` (if set). Keeps the last good data while refreshing. */
export function usePoll<T>(fn: () => Promise<T>, deps: unknown[], intervalMs = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const visible = useContext(Visible);
  const fnRef = useRef(fn);
  fnRef.current = fn;

  const refresh = useCallback(async () => {
    try {
      const value = await fnRef.current();
      setData(value);
      setError(null);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  // the agent just did something: what is on screen may be out of date
  useEffect(() => {
    if (!visible) return;
    const on = () => { refresh(); };
    window.addEventListener(REFRESH, on);
    return () => window.removeEventListener(REFRESH, on);
  }, [visible, refresh]);

  useEffect(() => {
    if (!visible) return;
    setLoading(true);
    refresh();
    if (!intervalMs) return;
    const id = setInterval(refresh, intervalMs);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, visible]);

  return { data, error, loading, refresh };
}

/** One settlement action at a time: which one is running, and what to tell the user when it ends. */
export function useAction(onDone: () => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  async function act(key: string, label: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setMsg(null);
    try { await fn(); setMsg({ tone: "ok", text: tr(`${label}：已生效`, `${label}: confirmed`) }); onDone(); }
    catch (e: any) { setMsg({ tone: "error", text: e.message }); }
    finally { setBusy(null); }
  }
  return { busy, msg, act, clear: () => setMsg(null) };
}

/** Minimal hash router: #/path → "/path". */
export function useRoute() {
  const read = () => window.location.hash.replace(/^#/, "") || "/";
  const [path, setPath] = useState(read);
  useEffect(() => {
    const onHash = () => setPath(read());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return path;
}

// The office (the town) is a page of its own (web/world/index.html, docs/GAME.md), and it is the one place the
// site's pages are shown: the market, orders, selling, My Agent, the live screen and the developers' pages all open
// over its floor (agent/panes/PageWindow.tsx). The address of such a page is the office's with the page behind the
// hash: /world/#/market, which the office shows while that page fills its floor. Two pages stand alone, behind the
// hash of the site's bare address: the front page and the projection screen. go() and pageHref() work the same from
// any of them.
const BASE = import.meta.env.BASE_URL || "/";
/** The office's own page. */
export const TOWN_URL = `${BASE}world/`;
export const isTownPath = (path: string) => path === "/world" || path === "/world/";
const onTownPage = () => window.location.pathname.startsWith(TOWN_URL);
/** The pages with an address of their own outside the office: the front page, and the live screen projected (no chrome at all). */
export const standsAlone = (path: string) => path === "/" || path === "/home" || path.startsWith("/home/") || path.startsWith("/live/tv");
/** Where a link to this page of the site points, from whichever page this is. */
export const pageHref = (path: string) => (isTownPath(path) ? TOWN_URL : standsAlone(path) ? (path === "/" ? BASE : `${BASE}#${path}`) : `${TOWN_URL}#${path}`);

// The office shows the site's pages over its floor instead of going anywhere (agent/panes/PageWindow.tsx). There
// go() asks it first, and nothing navigates. From the front page, go() opens the office with that page up.
type PageOpener = (path: string) => boolean;
let opener: PageOpener | null = null;
/** Take over go() on this page: `open` returns whether it showed the page. Null gives it back. */
export function setPageOpener(open: PageOpener | null) { opener = open; }
export const go = (path: string) => {
  if (opener?.(path)) return;
  if (isTownPath(path)) { if (!onTownPage()) window.location.assign(TOWN_URL); return; }
  window.location.assign(pageHref(path));
};
/**
 * A page tells the window it is shown in which page it belongs under (the listing form under the seller's page, an
 * order under its listing): where that window's Back leads when there is nothing to go back to. Null takes it back.
 */
export const UpTo = createContext<(path: string | null) => void>(() => {});

/**
 * The page of this site an address leads to ("/listing/7", "/world", "/" for the exchange's front page), or null for
 * anything else: another site, a file, a plot of the world (#plot=…), which the world's page handles itself.
 */
export function sitePathOf(href: string): string | null {
  let url: URL;
  try { url = new URL(href, window.location.href); } catch { return null; }
  if (url.origin !== window.location.origin) return null;
  const at = (page: string) => url.pathname === page || url.pathname === `${page}index.html`;
  if (at(TOWN_URL)) return url.hash.startsWith("#/") ? url.hash.slice(1) : url.hash ? null : "/world";
  if (at(BASE)) return url.hash.startsWith("#/") ? url.hash.slice(1) : url.hash && url.hash !== "#" ? null : "/";
  return null;
}

let shownPath: string | null = null;
/** The page in a window over this one, which is what its owner is looking at. Null when none is open. */
export const setShownPath = (path: string | null) => { shownPath = path; };
/** Where the owner is on the site, so the agent knows what "this" is: the page in the window in front, or this page. */
export const sitePath = () => shownPath ?? (onTownPage() ? "/world" : window.location.hash.replace(/^#/, "") || "/");

// A plot of the open world, by its coordinates: a link to it opens the world looking at that plot, and on the
// world's own page it is shown at once. (The agent's chat names plots this way; the world's page listens.)
const PLOT_EVENT = "al:show-plot";
const PLOT_HASH = /^#plot=(-?\d{1,5}),(-?\d{1,5})$/;
export type PlotSpot = { x: number; y: number };
export const plotHref = (x: number, y: number) => `${TOWN_URL}#plot=${x},${y}`;
export function showPlot(x: number, y: number) {
  if (onTownPage()) window.dispatchEvent(new CustomEvent<PlotSpot>(PLOT_EVENT, { detail: { x, y } }));
  else window.location.assign(plotHref(x, y));
}
/** The plot this page's address asks for, if any. Read once: the address is tidied afterwards. */
export function askedPlot(): PlotSpot | null {
  const m = PLOT_HASH.exec(window.location.hash);
  if (!m) return null;
  try { history.replaceState(null, "", window.location.pathname + window.location.search); } catch { /* the address keeps its tail */ }
  return { x: Number(m[1]), y: Number(m[2]) };
}
/** Every plot somebody asks to be shown while this page is open. Returns how to stop listening. */
export function onShowPlot(fn: (spot: PlotSpot) => void) {
  const heard = (e: Event) => { const d = (e as CustomEvent<PlotSpot>).detail; if (d && Number.isInteger(d.x) && Number.isInteger(d.y)) fn(d); };
  // a link followed on the world's own page only changes the address: that is a request too
  const onHash = () => { const spot = askedPlot(); if (spot) fn(spot); };
  window.addEventListener(PLOT_EVENT, heard);
  window.addEventListener("hashchange", onHash);
  return () => { window.removeEventListener(PLOT_EVENT, heard); window.removeEventListener("hashchange", onHash); };
}
