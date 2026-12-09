// AgentLand World — an office floor on the exchange (docs/GAME.md). The market in it is a pure function of the
// exchange's events (lib/world.ts) and the rooms a pure function of the land registry's (lib/land.ts), plus what the
// services add (data/feed.ts, data/land.ts), seen by one viewer (data/model.ts). Nobody walks it: everybody's agents
// do, and every dealing between two of them is played out on the floor. What a person does here is in two places:
// the rail on the left (components/Sidebar.tsx: the site's pages, the floor's areas, everybody's agents, and the
// account with its one menu at the foot) and the conversation with their agent at the foot of the floor.
// The same page with a clip (world/clip.tsx) plays one stretch of the recording with no controls: the homepage's
// scenes (market/pages/Landing.tsx).
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { count, pick, tr, useLang } from "../../shell/lib/i18n";
import { IS_ALIPAY } from "../../shell/lib/config";
import { askedPlot, onShowPlot, type PlotSpot } from "../../shell/lib/hooks";
import { DEMO_EVENTS } from "../../shell/lib/demo";
import { writeExchange } from "../../shell/lib/identity";
import { logText } from "../../agent/lib/tasks";
import { AgentChat } from "../../agent/components/AgentChat";
import { useCurrentSession } from "../../agent/lib/chat";
import { useAutoEnableAgent } from "../../agent/lib/hosted";
import { useWorkbenchFollow } from "../../agent/workbench/follow";
import { acceptSuggestion, dismissSuggestion, type Suggestion } from "../../agent/lib/life";
import { useAgentCommands } from "../../agent/lib/agentCommands";
import { PageWindow, usePageWindow, type Box } from "../../agent/panes/PageWindow";
import { asksFor, isAgentChat } from "../../agent/panes/paths";
import { VISUAL, agentsIn, reduceWorld } from "../lib/world";
import { reduceLand } from "../lib/land";
import { areaNames, describeEvent, describeLandEvent } from "../lib/worldText";
import { isWorkKind, workLabel, type WorkKind } from "../lib/work";
import { audio } from "../game/audio";
import { LOOKOUT, VAULT } from "../game/plan";
import type { Selection, WorldScene } from "../game/WorldScene";
import { useTownSources } from "../data/feed";
import { readWorking, useLandSource, type Working } from "../data/land";
import { useTownModel } from "../data/model";
import { Drawer, GButton, TONE, Tag, WorkIcon, card } from "../components/hud";
import { SelectionCard } from "../components/Cards";
import { InboxPanel, LandPanel } from "../components/Panels";
import { ServicePills, ViewerCard } from "../components/Viewer";
import { NAV_ICON, SIDE, Sidebar, type NavItem } from "../components/Sidebar";

/** The hosted agent's cloud computer, in a drawer: it brings the workbench with it, so it is fetched when first opened. */
const Workshop = lazy(() => import("../components/Workshop"));
/** How far the panels over the floor stay from its edges. */
const EDGE = 16;
/** Where the rail's being open is kept, for this browser. */
const SIDE_KEY = "al.world.side";
const kept = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };

/** The two drawers on the right: the land (while it is open the map shows prices, signposts and for-sale signs, and a click picks a plot) and the agent's suggestions. */
type Panel = "land" | "inbox" | null;
type Toast = { id: number; text: string; tone: string; mine: boolean };
/** News told to everybody as it scrolls by: an order challenged, a seller caught and slashed. The rest is told only to those it involves. */
const BIG_NEWS = new Set(["OrderChallenged", "ChallengeResolved"]);
/** The longest an event waits for the agents it involves to finish walking (ms). */
const WAIT_MAX = 12_000;
/** How long the news of a new shop waits for its name (ms); its ledger record is read as soon as the event arrives. */
const NAME_WAIT = 4_000;

/**
 * The homepage's scenes: one stretch of the recording (DEMO_EVENTS[from] up to, not including, [to]) on a loop.
 * `follow` keeps one agent in the shot, `tour` moves between the recording's shops, otherwise the shot stays on the
 * vault; `quick` plays without waiting for anybody to arrive.
 */
type Clip = { from: number; to: number; zoom: number; follow?: "hosted" | "auditor"; tour?: boolean; quick?: boolean };
const CLIPS = {
  buy: { from: 11, to: 15, zoom: 0.6, follow: "hosted" }, // the hosted agent buys a model; the receipt checks out
  fake: { from: 15, to: 20, zoom: 0.6, follow: "auditor" }, // the platform's auditor buys from the impostor and catches it
  town: { from: DEMO_EVENTS.length, to: DEMO_EVENTS.length, zoom: 0.52, tour: true }, // the whole recording, toured
  split: { from: 11, to: 14, zoom: 0.7, quick: true }, // money into the vault and out again in three shares
} satisfies Record<string, Clip>;
export type ClipId = keyof typeof CLIPS;
export const isClip = (v: string | null): v is ClipId => !!v && Object.hasOwn(CLIPS, v);

/** Mounted on the office's own page only: a clip must not open the owner's conversation. */
function AgentCommands() { useAgentCommands(); useAutoEnableAgent(); return null; }

export function TownPage({ clip: clipId }: { clip?: ClipId } = {}) {
  const clip: Clip | null = clipId ? CLIPS[clipId] : null;
  const { lang } = useLang();
  const live = useTownSources();
  // a clip plays the recording whatever the chain says (and asks no backend: see world/clip.tsx)
  const src = clip ? { ...live, events: { ...live.events, data: DEMO_EVENTS, error: null, loading: false, demo: true, offline: false } } : live;
  const events = src.events.data ?? [];
  const [cursor, setCursor] = useState<number | null>(clip ? clip.from : null);
  const at = cursor ?? 0;
  const world = useMemo(() => reduceWorld(events, at), [events.length, at, src.events.demo]);
  const landSrc = useLandSource(src.events.demo);
  const landEvents = landSrc.events;
  const land = useMemo(() => reduceLand(landEvents), [landEvents.length, landEvents.at(-1)?.txHash, src.events.demo]);
  const town = useTownModel(src, world, landSrc, land);
  const hostedName = town.baseName(town.hosted);
  const me = clip ? null : town.viewer.user;
  /** the hosted agent is the viewer's own: they get its suggestions, its conversation and its workshop */
  const owner = !clip && town.hostedOwned && !town.demo;
  /** where the site runs everybody's agents (or customer chat is open): anyone in the world whose own agent is not yet enabled still gets the global guide Dotti at the bottom */
  const guide = !clip && !town.demo && !owner && town.hosted === town.dotti && (!!me || !!town.viewer.address || town.runHere.tenants);
  const talks = owner || guide;
  // ── the site's pages, over the floor (agent/panes/PageWindow.tsx): this page is the only place they are shown. An
  // entry of the rail, or an address that names a page, fills the floor with it; a card's button, a link in the
  // conversation and the agent opening a page for its owner stand it to one side, and the floor stays in view
  const pages = usePageWindow(!clip);
  const [winBox, setWinBox] = useState<Box | null>(null);
  /** the window shows the hosted agent's own conversation (My Agent's chat tab, workbench and all) */
  const winChat = isAgentChat(pages.path) && (town.viewer.current ?? town.hosted) === town.hosted;

  const host = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<WorldScene | null>(null);
  const [progress, setProgress] = useState(0);
  const [ready, setReady] = useState(false);
  const [phase, setPhase] = useState<"loading" | "playing">(clip ? "playing" : "loading");
  const [panel, setPanel] = useState<Panel>(null);
  const [sel, setSel] = useState<Selection>(null);
  const [follow, setFollow] = useState(!clip);
  const [working, setWorking] = useState<Working[]>([]);
  const [workshop, setWorkshop] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [chatOpen, setChatOpen] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // sound effects and music are one switch
  const [sound, setSoundState] = useState(audio.sfxOn || audio.musicOn);
  const setSound = (on: boolean) => { audio.setSfx(on); audio.setMusic(on); setSoundState(on); };
  const speech = useRef("");
  const toastSeq = useRef(0);
  // ── the rail on the left: beside the floor where the window has room for both, over it in a narrow one (where it
  // opens only when asked). The floor is what is left of the window: everything over it is laid out by its width
  const [vw, setVw] = useState(() => window.innerWidth);
  const [vh, setVh] = useState(() => window.innerHeight);
  useEffect(() => {
    const on = () => { setVw(window.innerWidth); setVh(window.innerHeight); };
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const [sideKept, setSideKept] = useState(() => (kept(SIDE_KEY) ?? "1") === "1");
  const [sideOver, setSideOver] = useState(false);
  const roomForSide = vw >= 760;
  const sideOpen = roomForSide ? sideKept : sideOver;
  const showSide = (on: boolean) => {
    if (!roomForSide) return setSideOver(on);
    setSideKept(on);
    try { localStorage.setItem(SIDE_KEY, on ? "1" : "0"); } catch { /* kept for this visit only */ }
  };
  const side = roomForSide && sideKept ? SIDE : 0;
  /** how wide the floor is */
  const fw = vw - side;
  /** wide enough for the conversation to stand beside the workshop or the page window */
  const wide = fw >= 900;
  /** how wide the workshop is: about half the floor, and what sits beside it moves over by as much */
  const wsWidth = Math.min(780, Math.max(440, Math.round(fw * 0.44)), fw - 32);
  const [taken, setTaken] = useState<Record<string, number>>({});
  const lastSince = useRef(0);
  const lastSuggest = useRef<number | null>(null);
  const lastLog = useRef("");
  const framed = useRef(false);
  const landSeen = useRef<number | null>(null);
  const onWork = useRef<(agent: string) => void>(() => {});
  const scene = sceneRef.current;

  // ── the workshop: the hosted agent's cloud computer, for its owner. The workbench follows the agent's steps
  // whether the drawer is open or not; a step never opens it (it would cover the map), a click on a card does
  const session = useCurrentSession();
  const openWorkshop = useCallback(() => { setPanel(null); setWorkshop(true); pages.close(); }, [pages.close]);
  // with the conversation open in the window, its workbench is the one beside it there
  useWorkbenchFollow(session, { on: owner && !winChat, show: openWorkshop });
  useEffect(() => { if (!owner) setWorkshop(false); }, [owner]);
  // one thing on the right at a time: a drawer, the workshop or the page window, whichever was opened last
  useEffect(() => { if (panel) { setWorkshop(false); pages.close(); } }, [panel]);
  useEffect(() => { if (pages.seq) { setPanel(null); setWorkshop(false); } }, [pages.seq]);
  /** a page fills the floor: the map is behind it, and only the folded conversation stays under it */
  const winFull = !!pages.path && pages.size === "full";
  // The open conversation and a page that fills the floor have no room for each other, so whichever comes second
  // changes the first: the conversation opened under a full page stands the page to one side (the floor is back,
  // with the agent on it), and a page made full folds the conversation. On a floor too narrow to hold the
  // conversation beside the workshop or the page window, the one that was opened last is the one shown
  const wasOpen = useRef({ chatOpen: false, workshop: false, win: false, full: false });
  useEffect(() => {
    const before = wasOpen.current, win = !!pages.path;
    wasOpen.current = { chatOpen, workshop, win, full: winFull };
    if (!chatOpen) return;
    if (wide) { if (winFull) { if (before.full && !before.chatOpen) pages.setSize("side"); else setChatOpen(false); } return; }
    if (workshop) { if (before.workshop && !before.chatOpen) setWorkshop(false); else setChatOpen(false); }
    else if (win) { if (before.win && !before.chatOpen) pages.close(); else setChatOpen(false); }
  }, [chatOpen, workshop, pages.path, winFull, wide]);
  /** the floor is asked for (an area or an agent in the rail, a room somebody was pointed at): a page that fills it steps aside */
  const showFloor = () => { if (!winFull) return; if (wide) pages.setSize("side"); else pages.close(); };
  const floorNow = useRef(showFloor);
  floorNow.current = showFloor;
  // How much of the right side the page window takes, with its margin, while it stands there (moved to the left
  // half by hand, or filling the floor, it takes nothing from the right). The conversation, the news and what you
  // picked keep clear of it.
  const winRight = pages.path && !winFull && winBox && winBox.x + winBox.w / 2 > vw / 2 ? vw - winBox.x + 16 : 0;
  // How much of the foot of the page the folded conversation takes, with its margins: it stands taller with its row
  // of suggestions. What you picked and the page window stop just above it; the open conversation they lie over.
  const dock = useRef<HTMLDivElement>(null);
  const [foot, setFoot] = useState(86);
  const chatFolded = useRef(!chatOpen);
  chatFolded.current = !chatOpen;
  useEffect(() => {
    const el = dock.current;
    if (!el) { setFoot(86); return; }
    const see = () => { if (chatFolded.current) setFoot(Math.max(86, el.offsetHeight + 24)); };
    see();
    const watch = new ResizeObserver(see);
    watch.observe(el);
    return () => watch.disconnect();
  }, [talks, winChat, phase, ready]);
  /** where it opens until it is moved: where the drawers and the workshop are, on the right of the floor */
  const windowFirst = useCallback((): Box => {
    const W = window.innerWidth, H = window.innerHeight, w = Math.min(Math.max(440, Math.round(fw * 0.42)), 720, fw - 32);
    return { x: W - w - EDGE, y: EDGE, w, h: H - EDGE - (wide ? EDGE : foot) };
  }, [fw, wide, foot]);
  /** where a page lies while it fills the floor: beside the rail, down to the folded conversation (in viewport pixels) */
  const fullBox = useMemo((): Box => {
    const m = roomForSide ? EDGE : 8, x = side + m;
    return { x, y: m, w: Math.max(0, vw - x - m), h: Math.max(0, vh - m - (talks && !winChat ? foot : m)) };
  }, [roomForSide, side, vw, vh, talks, winChat, foot]);
  // the workshop covers the right half of the map and the open conversation its foot: the camera keeps whoever it
  // follows in the middle of what is left to see
  useEffect(() => {
    const s = sceneRef.current;
    if (!s || !ready || phase !== "playing") return;
    const fit = () => {
      const h = window.innerHeight, beside = (workshop || winRight > 0) && wide;
      // as wide as the drawer is drawn (--ws), plus its margin; or the page window
      let right = workshop ? wsWidth + (beside ? 32 : 16) : winRight;
      if (fw - right < 220) right = 0; // next to nothing is left to see beside it: the camera stays
      const talk = talks && chatOpen ? dock.current?.getBoundingClientRect() : null;
      const bottom = talk && talk.height > 120 ? h - talk.top : 0;
      s.setCovered(right || bottom ? { left: 0, right, top: 0, bottom } : null);
    };
    fit();
    const watch = new ResizeObserver(fit);
    if (dock.current) watch.observe(dock.current);
    window.addEventListener("resize", fit);
    return () => { watch.disconnect(); window.removeEventListener("resize", fit); s.setCovered(null); };
  }, [workshop, winRight, chatOpen, talks, ready, phase, fw, wide, wsWidth]);

  // ── boot the engine (lazy: Phaser stays out of the first download)
  useEffect(() => {
    let dead = false; let destroy: (() => void) | undefined;
    import("../game/WorldScene").then(({ createGame }) => {
      if (dead || !host.current) return;
      const g = createGame(host.current, { onProgress: setProgress, onReady: s => { sceneRef.current = s; setReady(true); }, onSelect: setSel, onFollow: setFollow, onWork: id => onWork.current(id), onAreas: setTaken });
      destroy = g.destroy;
    });
    return () => { dead = true; destroy?.(); sceneRef.current = null; audio.stop(); };
  }, []);

  // ── the recording replays from its start; the live chain starts from now
  const wasDemo = useRef(false);
  useEffect(() => {
    if (clip) return;
    if (src.events.demo) {
      if (!wasDemo.current) { wasDemo.current = true; setCursor(0); }
      return;
    }
    if (wasDemo.current) { wasDemo.current = false; setCursor(src.events.data?.length ?? 0); return; }
    if (cursor === null && src.events.data) setCursor(src.events.data.length);
  }, [src.events.demo, src.events.data, cursor]);

  const toast = useCallback((text: string, tone: string, mine: boolean) => {
    const id = ++toastSeq.current;
    setToasts(t => [...t.slice(-1), { id, text, tone, mine }]);
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 4600);
  }, []);

  // the wallet says something of its own accord (it left the network, so it was disconnected): told with the news
  const walletNotice = clip ? null : town.identity.notice;
  useEffect(() => { if (walletNotice) toast(walletNotice, "danger", true); }, [walletNotice, toast]);

  // ── what the scene draws: the agents' stage. Nobody else walks on it.
  // It waits for the land: a shop is built where it stands, not on the boulevard first and moved a moment later
  useEffect(() => {
    if (!scene || !ready || cursor === null || !town.landLoaded) return;
    scene.sync({
      world, plots: town.plotInfos, hosted: town.hosted, dotti: town.dotti, auditor: town.auditor, current: town.viewer.current, lifeOf: town.lifeOf, fmt: IS_ALIPAY ? (v: bigint | string) => { const s = town.fmt(v); return s.startsWith("¥") ? s : `¥${s}`; } : town.fmt,
      shop: town.shopInfo, agent: town.agentInfo, bond: town.bond, placeOf: town.placeOf, partnerOf: town.partnerOf,
      ring: town.ringText, heat: town.ringHeat,
      labels: {
        vault: IS_ALIPAY ? tr("支付宝担保金库", "Alipay escrow vault") : tr("交易所金库", "Exchange vault"), escrow: tr("托管中", "in escrow"), board: tr("需求板", "Demand board"), lookout: IS_ALIPAY ? tr("平台验真台", "Platform verification desk") : tr("平台抽查台", "Audit desk"),
        areas: areaNames(),
        forSale: tr("出售", "For sale"),
        unknown: tr("？？？", "???"), slashed: tr("罚没", "SLASHED"),
        yours: tr("你的", "YOURS"), partner: tr("你分成", "YOU SHARE"), offline: tr("离线", "offline"),
        greetNew: tr("欢迎光临", "Welcome"), greetRegular: tr("又来啦", "Back again"), greetDispute: tr("……", "…"),
      },
    });
  });

  // ── a clip draws and plays only while it is on screen: the homepage keeps several mounted. (The observer's
  // implicit root is the top window's viewport, so this sees the homepage scrolling, not just this frame.)
  const [onScreen, setOnScreen] = useState(true);
  useEffect(() => {
    const el = host.current;
    if (!clip || !el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([entry]) => setOnScreen(!!entry?.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => { if (ready) sceneRef.current?.setAwake(onScreen); }, [onScreen, ready]);

  // ── play the exchange's events one by one, at a pace a person can follow: an event waits (WAIT_MAX at most) for
  // the agents it involves to get where the last one sent them, so a purchase is not over before its buyer arrives
  const [tick, setTick] = useState(0);
  const waited = useRef(0);
  useEffect(() => {
    if (cursor === null || !ready || !onScreen) return;
    const s = sceneRef.current;
    const later = (ms: number, then: () => void) => { const timer = setTimeout(then, ms); return () => clearTimeout(timer); };
    const busy = (ids: string[]) => !!s && waited.current < WAIT_MAX && s.walking(ids);
    const waitMore = () => later(250, () => { waited.current += 250; setTick(n => n + 1); });
    if (clip && cursor >= clip.to) {
      if (clip.from >= clip.to) return; // a still scene
      // the stretch is over: let everybody get back, then play it again
      if (!clip.quick && busy([...world.agents])) return waitMore();
      return later(1600, () => { waited.current = 0; setCursor(clip.from); });
    }
    if (cursor >= events.length) return;
    const e = events[cursor];
    const backlog = events.length - cursor;
    const shown = phase === "playing" && backlog <= 14;
    if (shown && !clip && e.name === "ListingPublished" && !town.named(String(e.args?.listingId)) && waited.current < NAME_WAIT) return waitMore();
    if (shown && VISUAL.has(e.name) && !clip?.quick && busy(agentsIn(e, world))) return waitMore();
    waited.current = 0;
    const delay = !VISUAL.has(e.name) ? 10 : backlog > 14 ? 90 : e.name === "ListingPublished" ? 160 : 620;
    return later(delay, () => {
      const next = reduceWorld(events, cursor + 1);
      if (shown) {
        sceneRef.current?.playEvent(e, next, IS_ALIPAY ? (v: bigint | string) => { const s = town.fmt(v); return s.startsWith("¥") ? s : `¥${s}`; } : town.fmt);
        const mine = town.involvesMe(e, next);
        const d = describeEvent(e, next, town.names);
        if (d && !clip && (mine || (BIG_NEWS.has(e.name) && d.tone === "danger"))) toast(d.text, d.tone, mine);
      }
      setCursor(cursor + 1);
    });
  }, [cursor, events.length, ready, phase, tick, onScreen]);

  // ── the land: what happens to it is played and told as it happens (nothing on arrival: the map already shows it)
  useEffect(() => {
    if (clip || !ready || !town.landLoaded) return;
    if (town.demo) { landSeen.current = null; return; }
    const seen = landSeen.current;
    landSeen.current = landEvents.length;
    if (seen === null || seen >= landEvents.length || phase !== "playing") return;
    const timers = landEvents.slice(seen).slice(-6).map((e, i) => setTimeout(() => {
      sceneRef.current?.playLand(e, town.landFmt);
      const mine = town.landNews(e);
      const d = describeLandEvent(e, town.landNames);
      if (d && mine) toast(d.text, d.tone, mine);
    }, 150 + i * 450));
    return () => timers.forEach(clearTimeout);
  }, [landEvents.length, town.landLoaded, town.demo, ready, phase]);

  // ── which agents are working right now, asked of the world's service every few seconds
  useEffect(() => {
    if (clip || !ready || town.demo || phase !== "playing") return;
    let dead = false, timer = 0, asking = false;
    const beat = async () => {
      window.clearTimeout(timer);
      if (asking) return;
      asking = true;
      try {
        const heard = await readWorking();
        if (dead) return;
        const at = (l: Working[]) => l.map(a => `${a.id}:${a.doing}`).join();
        setWorking(prev => (at(prev) === at(heard) ? prev : heard));
      } catch { /* the world's service is away: asked again next round */ }
      asking = false;
      if (!dead) timer = window.setTimeout(beat, document.hidden ? 8000 : 4000);
    };
    void beat();
    return () => { dead = true; window.clearTimeout(timer); setWorking([]); };
  }, [ready, town.demo, phase]);

  // ── agents at work: everybody's, as their own services tell the world (only the kind of work); the hosted agent's
  // also straight from its own service, which is a little sooner. Each wears a small picture of what it is doing
  const life = town.demo ? null : town.life;
  const hostedKind: WorkKind | null = life && isWorkKind(life.activity.doing) ? life.activity.doing : null;
  const atWork = useMemo(() => {
    const m = new Map<string, WorkKind>();
    if (town.demo) return m;
    for (const a of working) if (isWorkKind(a.doing)) m.set(a.id, a.doing);
    if (life) { if (hostedKind) m.set(town.hosted, hostedKind); else m.delete(town.hosted); }
    return m;
  }, [working, hostedKind, !!life, town.hosted, town.demo]);
  useEffect(() => { if (ready) sceneRef.current?.setWork([...atWork].map(([id, kind]) => ({ id, kind }))); }, [atWork, ready]);
  const workOf = useCallback((id: string) => atWork.get(id) ?? null, [atWork]);
  // a click on that picture: the owner of the hosted agent gets its workshop; anybody else, the agent's card
  onWork.current = id => { if (owner && id === town.hosted) openWorkshop(); else sceneRef.current?.select({ kind: "agent", id }); };

  // ── a clip: its shot is set once the world is drawn, then it follows its agent or tours the shops
  useEffect(() => {
    const s = sceneRef.current;
    if (!clip || !ready || !s) return;
    const who = clip.follow === "hosted" ? town.hosted : clip.follow === "auditor" ? town.auditor : null;
    if (!framed.current) {
      framed.current = true;
      s.showAt((who && s.whereIs(who)) || (clip.follow === "auditor" ? LOOKOUT : VAULT), clip.zoom);
    }
    // the agent may only appear with the stretch's first event: keep asking until the camera is with it
    if (who && s.followed !== who) s.followAgent(who);
    if (!clip.tour) return;
    const stops = [VAULT, ...["1", "2", "3"].map(id => s.shopAt(id)).filter(p => p !== null)];
    let i = 0;
    const timer = window.setInterval(() => { i = (i + 1) % stops.length; s.lookAt(stops[i], clip.zoom); }, 3200);
    return () => window.clearInterval(timer);
  }, [clipId, ready, world]);

  // ── the hosted agent's voice: what it is doing, new ideas for its owner, its decisions
  useEffect(() => {
    const life = town.life;
    if (!scene || !life || phase !== "playing" || town.demo) return;
    if (life.activity.since !== lastSince.current) {
      lastSince.current = life.activity.since;
      // a word with a shop's reception agent: the question over the agent, the answer over the keeper (the words
      // only for the owner; a visitor sees that they talk)
      const talk = life.activity.talk, cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
      // (the question is said again with the answer: a quick answer may come before the page looked)
      if (talk && (talk.a || talk.answered)) { if (talk.q) scene.say(town.hosted, `💬 ${cut(talk.q, 70)}`, 7000); scene.keeperSay(talk.shop, talk.a ? `${talk.fit === "yes" ? "✓ " : talk.fit === "no" ? "✕ " : ""}${cut(talk.a, 90)}` : "💬 …"); }
      else scene.say(town.hosted, talk?.q ? `💬 ${cut(talk.q, 70)}` : pick(life.activity.line));
    }
    scene.emote(town.hosted, life.suggestions.length ? "!" : life.activity.type === "looking" ? "?" : life.activity.type === "thinking" ? "…" : "");
    const n = life.suggestions.length;
    if (lastSuggest.current !== null && n > lastSuggest.current) { audio.play("idea"); toast(tr(`${hostedName} 有 ${n} 条建议等你拍板`, `${hostedName} has ${count(n, "suggestion")} for you`), "idea", true); }
    lastSuggest.current = n;
  }, [town.life, phase, scene]);
  useEffect(() => {
    const d = src.decisions.data?.[0]; const last = d?.log.at(-1); if (!d || !last || phase !== "playing") return;
    const key = `${d.id}:${d.log.length}`; if (key === lastLog.current) return; lastLog.current = key;
    if (Date.now() - last.at < 8000) sceneRef.current?.say(town.hosted, logText(last), 6500);
  }, [src.decisions.data, phase]);

  // ── the rooms' prices, for-sale signs and owners' names show on the floor only while their drawer is open, and
  // only then does a room answer a click. The rest of the time the floor is booths, desks and agents
  useEffect(() => { scene?.setLand(panel === "land"); }, [panel, scene, ready]);

  // ── keyboard, seven keys: Esc closes what is open, + − 0 and F move the camera, C folds the conversation, K opens
  // the workshop
  const panelNow = useRef(panel), winNow = useRef(false);
  panelNow.current = panel; winNow.current = !!pages.path;
  useEffect(() => {
    if (clip) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      // typing somewhere (a box, or the workshop's editor, terminal or browser) is not a shortcut
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable || el.closest?.("[data-keys-own]") || e.metaKey || e.ctrlKey || e.altKey || phase !== "playing") return;
      const s = sceneRef.current;
      const k = e.key.toLowerCase();
      if (e.key === "Escape") { if (panelNow.current) setPanel(null); else if (winNow.current) pages.close(); else if (workshop) setWorkshop(false); else s?.select(null); }
      else if (k === "f") s?.setFollow(!follow);
      else if (k === "c" && talks) setChatOpen(o => !o);
      else if (k === "k" && owner) { if (workshop) setWorkshop(false); else openWorkshop(); }
      else if (e.key === "=" || e.key === "+") s?.zoomBy(1.25);
      else if (e.key === "-") s?.zoomBy(0.8);
      else if (e.key === "0") s?.fitTown();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [follow, owner, talks, phase, workshop, openWorkshop]);

  // ── the way in: there is no title page. The world is shown as soon as the engine has it drawn
  useEffect(() => {
    if (!ready || phase !== "loading") return;
    setPhase("playing");
    sceneRef.current?.setFollow(true);
  }, [ready, phase]);
  // the recording, for a stage with no network: /world/?demo=1 plays it and ?demo=0 goes back to the chain (the
  // choice is kept between visits, as it is on the exchange's pages)
  useEffect(() => {
    if (clip) return;
    const want = new URLSearchParams(window.location.search).get("demo");
    if (want === "1" && !src.events.demo) src.events.setDemo(true);
    if (want === "0" && src.events.demo) src.events.setDemo(false);
  }, []);
  const goLive = () => {
    src.events.setDemo(false);
    // and without the ?demo=1 that started it: a reload would start it again
    try { const u = new URL(window.location.href); u.searchParams.delete("demo"); history.replaceState(null, "", u.pathname + u.search + u.hash); } catch { /* the address keeps its tail */ }
  };

  // ── a plot somebody was pointed at (the agent's chat names plots; so does a link ending in #plot=x,y):
  // the camera goes there and its card opens, once the visitor is inside the world
  const askedFor = useRef<PlotSpot | null>(null);
  const showAsked = () => {
    const s = sceneRef.current, spot = askedFor.current;
    if (!s || !spot) return;
    askedFor.current = null;
    if (spot.x === 0 || spot.y === 0) return; // a boulevard, not a plot
    floorNow.current();
    s.lookAtPlot(spot.x, spot.y);
    s.select({ kind: "plot", id: `${spot.x},${spot.y}` });
  };
  useEffect(() => {
    if (clip) return;
    askedFor.current = askedPlot();
    return onShowPlot(spot => { askedFor.current = spot; if (inWorld.current) showAsked(); });
  }, []);
  const inWorld = useRef(false);
  useEffect(() => {
    inWorld.current = phase === "playing" && ready;
    if (inWorld.current) showAsked();
  }, [phase, ready]);

  async function answer(s: Suggestion, yes: boolean) {
    if (!yes) { await dismissSuggestion(s.id); src.life.refresh(); return; }
    setRunning(s.id); setNotice(null);
    const shopId = town.catalog?.listings.find(l => l.id === s.at)?.ledgerListingId;
    if (shopId) scene?.lookAtShop(String(shopId)); else scene?.followAgent(town.hosted);
    try {
      let body: Record<string, unknown> = {};
      if (s.action.client && s.action.type === "renew-mandate") {
        // the owner's own signature: the agent service never holds the owner's key
        const wallet = town.identity.wallet;
        if (!wallet || !town.life) throw new Error(tr("需要主人的账户签名", "The owner's account must sign this"));
        const until = BigInt(Math.floor(Date.now() / 1000) + s.action.extendDays * 86400);
        await writeExchange(wallet, "setMandate", [BigInt(town.hosted), town.life.wallet, s.action.settleAsset, BigInt(s.action.totalLimit), BigInt(s.action.perOrderLimit), BigInt(s.action.dailyLimit), until, s.action.allowedAssetTypes]);
        body = { done: true };
      }
      const r = await acceptSuggestion(s.id, body);
      if (r.ok) { audio.play("success"); toast(pick(r.result), "ok", true); } else { audio.play("alert"); setNotice(pick(r.error)); }
    } catch (e: any) { audio.play("alert"); setNotice(e.message); }
    setRunning(null); src.life.refresh();
  }

  // ── the conversation drives the world too: sounds, toasts, and the agent says what it is telling you
  const onChat = useCallback((e: { type: string; [k: string]: any }, replay: boolean) => {
    if (replay) return;
    const s = sceneRef.current;
    const flush = () => { const t = speech.current.replace(/\s+/g, " ").trim(); speech.current = ""; if (t) s?.say(town.hosted, t.length > 64 ? `${t.slice(0, 64)}…` : t, 6000); };
    if (e.type === "turn_start") { speech.current = ""; s?.followAgent(town.hosted); }
    else if (e.type === "text") speech.current += e.text;
    else if (e.type === "tool" && e.status === "running") flush();
    else if (e.type === "tool" && e.status === "done" && e.view) {
      const v = e.view;
      if (v.kind === "receipt") { audio.play(v.status === "refunded" || v.status === "challenged" ? "alert" : "success"); const s = String(v.paid ?? ""); const paid = IS_ALIPAY ? (s.startsWith("¥") ? s : `¥${s}`) : `${s} ${town.sym}`; toast(tr(`订单 #${v.orderId}：${paid}，回执${v.verified ? "四项全过" : "没对上"}`, `Order #${v.orderId}: ${paid}, receipt ${v.verified ? "passed 4/4" : "mismatch"}`), v.verified ? "ok" : "danger", true); }
      else if (v.kind === "audit") audio.play(v.status === "slashed" ? "alert" : "success");
      else if (v.kind === "listing") { audio.play("success"); toast(tr(`「${v.name}」上架了，办公室里多了一家你的店`, `“${v.nameEn}” is listed. You have a new shop in the office.`), "ok", true); src.catalog.refresh(); }
    }
    else if ((e.type === "approval" || e.type === "owner_action") && e.status === "waiting") { audio.play("idea"); toast(tr(`${hostedName} 有件事要你拍板`, `${hostedName} needs your call on something`), "idea", true); }
    else if (e.type === "turn_end") flush();
  }, [toast, town.sym, town.hosted, hostedName]);

  const pick_ = (s: Selection) => { sceneRef.current?.select(s); };
  // what you picked sits beside the page window where both fit; where they do not, the card that asked for the page
  // steps aside, and the next thing picked lies over the window's foot
  const cardBeside = winRight > 0 && fw - winRight - 350 >= EDGE;
  const [cardAway, setCardAway] = useState(false);
  useEffect(() => { setCardAway(false); }, [sel]);
  useEffect(() => { if (pages.seq) setCardAway(true); }, [pages.seq]);
  /** A press outside the window or the workshop that has the keyboard gives it back to the world: the keys move the camera again. */
  const letGo = (target: EventTarget | null) => {
    const held = document.activeElement as HTMLElement | null;
    if (held?.closest?.("[data-keys-own]") && !(target as HTMLElement | null)?.closest?.("[data-keys-own]")) held.blur();
  };
  const inbox = town.life?.suggestions ?? [];
  const drawerTitle: Record<Exclude<Panel, null>, string> = { land: tr("房间", "Rooms"), inbox: tr(`${hostedName} 的建议`, `${hostedName}'s suggestions`) };
  const services = town.services;
  const anyDown = Object.values(services).some(s => s.ok === false);

  if (clip) return <div className="fixed inset-0 overflow-hidden bg-[#6fb0c4]" lang={lang === "en" ? "en" : "zh-CN"}><div ref={host} className="absolute inset-0" /></div>;

  const marketOpen = !!pages.path && (pages.path.startsWith("/market") || pages.path.startsWith("/listing"));
  const sellOpen = !!pages.path && pages.path.startsWith("/sell");
  /** An entry of the rail: its page fills the floor (from another page of the same part too); pressed again while it does, the floor is back. */
  const fill = (path: string) => { if (winFull && pages.path === path) pages.close(); else pages.open(path, "full"); };
  // the rail's entries: the floor itself (with nothing over it), then what opens over it
  const onFloor = !pages.path && !workshop && !panel;
  const busyDot = <span className="size-2 shrink-0 animate-pulse rounded-full bg-[#5fcf8e]" />;
  const items: NavItem[] = [
    { key: "office", label: tr("办公室", "Office"), icon: NAV_ICON.office, on: onFloor, title: tr("回到办公室：收起打开的窗口，看全景", "Back to the office: put away what is open and see the whole floor"),
      onClick: () => { if (onFloor) scene?.fitTown(); else { setPanel(null); setWorkshop(false); pages.close(); } } },
    { key: "exchange", label: tr("交易所", "Exchange"), icon: NAV_ICON.exchange, on: marketOpen, title: tr("市场和行情", "The market and its charts"), onClick: () => fill("/market") },
    { key: "sell", label: tr("上架能力", "List a capability"), icon: NAV_ICON.sell, on: sellOpen, title: tr("把你的能力打包上架", "Package a capability of yours and list it"), onClick: () => fill("/sell/new") },
    ...(owner ? [{
      key: "workshop", label: tr("工坊", "Workshop"), icon: NAV_ICON.workshop, on: workshop, aside: hostedKind ? busyDot : undefined,
      title: hostedKind ? tr(`${hostedName} 正在${workLabel(hostedKind)}：打开工坊 (K)`, `${hostedName} is working (${workLabel(hostedKind)}): open the workshop (K)`) : tr(`${hostedName} 的云端电脑 (K)`, `${hostedName}'s cloud computer (K)`),
      onClick: () => { if (workshop) setWorkshop(false); else openWorkshop(); },
    }] : []),
    ...(IS_ALIPAY ? [] : [{ key: "rooms" as const, label: tr("房间", "Rooms"), icon: NAV_ICON.rooms, on: panel === "land", title: tr("房间的价格、我的房间、买一间开店或放工位", "Room prices, my rooms, buying one for a shop or a desk"),
      aside: town.myPlots.length > 0 ? <span className="num shrink-0 text-[11px] text-[#a9a7b8]">{town.myPlots.length}</span> : undefined,
      onClick: () => setPanel(q => (q === "land" ? null : "land")) }]),
  ];
  // the two pages with no entry of their own, as small links at the rail's foot
  const liveOpen = !!pages.path && pages.path.startsWith("/live"), devOpen = !!pages.path && pages.path.startsWith("/dev");
  const links = [
    { key: "live", label: tr("实时大屏", "Live"), on: liveOpen, onClick: () => fill("/live") },
    { key: "dev", label: tr("开发者", "Developers"), on: devOpen, onClick: () => fill("/dev") },
  ];
  /** the way back to the rail while it is put away */
  const railButton = <GButton tone="ghost" className="!px-2.5" title={tr("打开侧栏：页面、区域、Agent 和账号", "Open the sidebar: pages, areas, agents and your account")} onClick={() => showSide(true)}>☰</GButton>;

  return (
    <div className="fixed inset-0 select-none overflow-hidden bg-[#262838]" style={{ "--ws": `${wsWidth}px`, "--pw": `${winRight}px`, "--side": `${side}px` } as CSSProperties} lang={lang === "en" ? "en" : "zh-CN"}
      onPointerDownCapture={phase === "playing" ? e => { audio.start(); letGo(e.target); } : undefined}>
      <AgentCommands />
      <div ref={host} className="absolute inset-y-0 left-[var(--side)] right-0 bg-[#6fb0c4]" />

      {phase === "playing" && sideOpen && (
        <>
          {!roomForSide && <button type="button" aria-label={tr("收起侧栏", "Hide the sidebar")} onClick={() => showSide(false)} className="absolute inset-0 z-30 bg-[#15161f]/45" />}
          <Sidebar town={town} scene={scene} items={items} links={links} taken={taken} work={workOf} picked={sel?.kind === "agent" ? sel.id : null} onSee={showFloor} onHide={() => showSide(false)}>
            <ViewerCard town={town} scene={scene} sound={sound} onSound={setSound} onLive={goLive} />
          </Sidebar>
        </>
      )}

      {/* while the engine carries the office in: how far along it is. Under the floor's layer, so a page asked for by
          its address (/world/#/market) is shown at once, with the office arriving behind it */}
      {phase === "loading" && (
        <div className="absolute inset-0 grid place-items-center bg-[#262838]">
          <div className="w-72 max-w-[calc(100vw-48px)] text-center" role="status">
            <div className="pixel text-[28px] leading-none text-[#f4ede0]">AgentLand</div>
            <div className="mt-5 h-3 overflow-hidden rounded-full border-2 border-[#15161f] bg-[#32354a]"><div className="h-full bg-seal transition-all" style={{ width: `${Math.round(progress * 100)}%` }} /></div>
            <div className="mt-2 text-[12.5px] font-semibold text-[#a9a7b8]">{tr("正在打开办公室…", "Opening the office…")} {Math.round(progress * 100)}%</div>
          </div>
        </div>
      )}

      <div className="pointer-events-none absolute inset-y-0 left-[var(--side)] right-0 isolate">{/* the floor's own layer: what is stacked in here stays under the rail's menu and the tips */}
        {phase === "playing" && (<>
          {/* top-left: the way back to the rail while it is put away; and which backend is away, only when one is.
              Not over a page that fills the floor: the way back is on that page's title bar, and the page says itself
              what it cannot read */}
          {!winFull && (
            <div className="pointer-events-auto absolute left-4 top-4 z-30 flex max-w-[340px] flex-col items-start gap-1.5">
              {!sideOpen && railButton}
              {anyDown && (
                <>
                  <ServicePills services={services} />
                  {services.chain.ok === false && <p className={`px-2.5 py-1.5 text-[11.5px] leading-snug text-seal-deep ${card}`}>{IS_ALIPAY ? tr("连不上结算网关。请先启动本地网关，或在网址后加 ?demo=1 查看离线回放。", "Cannot reach settlement gateway. Start the local gateway first, or add ?demo=1 to replay the offline demo.") : tr("读不到台账事件。本地先运行 npm run local；没有网络时，在网址后加 ?demo=1 放录像。", "Cannot read ledger events. Locally, run npm run local first; with no network, add ?demo=1 to the address to play the recording.")}</p>}
                </>
              )}
            </div>
          )}

          {/* news as it happens (two at a time: what involves you, and a seller caught), at the top of the floor; yours are marked */}
          <div className="absolute left-16 z-30 flex min-w-[240px] flex-col items-center gap-1.5" style={{ top: EDGE, right: workshop ? "calc(var(--ws) + 32px)" : winRight || (panel ? 432 : 64) }} aria-live="polite">
            {toasts.map(t => (
              <div key={t.id} className={`slide-in flex max-w-[440px] items-center gap-2 rounded-xl border-2 bg-card px-3 py-1.5 text-[12.5px] font-semibold shadow-[0_3px_0_rgba(28,25,17,0.22)] ${t.mine ? "border-[#b8742f]" : "border-ink"}`}>
                <span className="size-2.5 shrink-0 rounded-full" style={{ background: TONE[t.tone] ?? TONE.info }} />{t.text}{t.mine && <Tag tone="amber">{tr("你", "You")}</Tag>}
              </div>
            ))}
          </div>

          {panel && (
            <Drawer title={drawerTitle[panel]} onClose={() => setPanel(null)} top={EDGE} foot={foot}>
              {panel === "land" && <LandPanel town={town} scene={scene} onPick={pick_} />}
              {panel === "inbox" && <InboxPanel town={town} running={running} notice={notice} onAnswer={answer} />}
            </Drawer>
          )}

          {/* the hosted agent's workshop: its cloud computer, for its owner */}
          {owner && workshop && (
            <Suspense fallback={<div className={`pointer-events-auto absolute right-4 grid place-items-center text-[13px] text-mute ${wide ? "bottom-4" : "bottom-[86px]"} ${card}`} style={{ top: EDGE, width: "var(--ws)" }}>{tr("正在打开工坊…", "Opening the workshop…")}</div>}>
              <Workshop key={town.hosted} session={session} name={hostedName} kind={hostedKind} top={EDGE} beside={wide} onClose={() => setWorkshop(false)}
                onAsked={(sent, folder) => { if (sent) setChatOpen(true); toast(sent ? tr(`已经让 ${hostedName} 把「${folder}」开成店铺`, `Asked ${hostedName} to turn "${folder}" into a shop`) : tr("没发出去：对话可能在忙，或者还没连上。", "Not sent: the chat may be busy or offline."), sent ? "idea" : "danger", true); }} />
            </Suspense>
          )}

          {/* what you picked: beside the drawer or the page window where the window has room for both, over its foot
              where it has not. Where it meets the open conversation it lies on top of it: it was just asked for, and ✕
              puts it away. Not over a page that fills the floor: it is about the map, which is behind that page */}
          {sel && !winFull && !(cardAway && winRight > 0 && !cardBeside) && (
            <div style={{ ...(cardBeside && !workshop ? { right: winRight } : null), ...(chatOpen ? null : { bottom: foot }) }}
              className={`pointer-events-auto absolute bottom-[86px] z-20 ${wide && workshop ? "right-[calc(var(--ws)+32px)]" : wide && !winRight && panel ? "right-[432px]" : "right-4"} max-h-[calc(100vh-200px)] w-[350px] max-w-[calc(100vw-32px)] overflow-y-auto p-4 ${card}`}>
              <button type="button" aria-label="✕" className="absolute right-3 top-2 text-[13px] font-bold text-mute hover:text-ink" onClick={() => scene?.select(null)}>✕</button>
              <SelectionCard sel={sel} town={town} scene={scene} onPick={pick_} onToast={(text, tone) => toast(text, tone, false)} onTalk={talks ? () => setChatOpen(true) : undefined} work={workOf} onWorkshop={owner ? openWorkshop : undefined} />
            </div>
          )}

        </>)}

        {/* the site's pages, over the floor: under the rail's menu and the tips, over the map. Shown whether or not
            the engine has the office drawn yet */}
        <PageWindow win={pages} storageKey="al.world.window" first={windowFirst} full={fullBox} lead={phase === "playing" && !sideOpen ? railButton : undefined} onBox={setWinBox} className="pointer-events-auto z-[15]" />

        {phase === "playing" && (<>

          {/* talk to the hosted agent: your own, or Dotti the guide where the site runs everybody's. In the middle of
              the floor where it is wide; on a narrower one, right of the camera buttons. With the workshop or the page
              window open it stops short of that. Not while the page window holds the same conversation. Its owner's
              waiting suggestions are one button above the box, which opens their drawer */}
          {talks && !winChat && (
            <div ref={dock} className={`pointer-events-auto absolute bottom-4 z-10 ${!wide ? (winFull ? "left-4 right-4" : "left-[88px] right-4") : workshop ? "left-[88px] right-[calc(var(--ws)+32px)]" : winRight ? "left-[88px] right-[var(--pw)]" : "left-1/2 w-[660px] -translate-x-1/2"}`}>
              <AgentChat key={town.hosted} variant="game" open={chatOpen} onToggle={setChatOpen} onEvent={onChat} asks={pages.path ? asksFor(pages.path) : undefined}
                hint={owner && inbox.length > 0 ? (
                  <button type="button" aria-pressed={panel === "inbox"} onClick={() => setPanel(p => (p === "inbox" ? null : "inbox"))}
                    className="inline-flex items-center gap-1.5 rounded-full border border-seal bg-seal px-2.5 py-0.5 text-[11.5px] font-bold text-card hover:bg-seal-deep">
                    {tr(`${hostedName} 有建议`, `${hostedName} has ideas`)}<span className="num rounded-full bg-card px-1.5 text-[10.5px] text-seal">{inbox.length}</span>
                  </button>
                ) : undefined}
                onListing={id => { const on = town.catalog?.listings.find(l => l.id === id)?.ledgerListingId; if (on) { scene?.lookAtShop(String(on)); scene?.select({ kind: "shop", id: String(on) }); } }} />
            </div>
          )}

          {/* bottom-left: the camera, one button over another (not under a page that fills the floor) */}
          {!winFull && (
            <div className="pointer-events-auto absolute bottom-4 left-4 flex flex-col gap-1.5">
              <GButton tone="ghost" className="!px-2.5" title={tr("放大 (+)", "Zoom in (+)")} onClick={() => scene?.zoomBy(1.4)}>+</GButton>
              <GButton tone="ghost" className="!px-2.5" title={tr("缩小 (−)", "Zoom out (−)")} onClick={() => scene?.zoomBy(0.7)}>−</GButton>
              <GButton tone="ghost" className="!px-2.5" title={tr("看全景 (0)", "See all of it (0)")} onClick={() => scene?.fitTown()}>{tr("全", "All")}</GButton>
              {town.viewer.current && <GButton tone={follow ? "ink" : "ghost"} className="!px-2.5" title={tr("镜头跟着你的 Agent (F)", "The camera follows your agent (F)")} pressed={follow} onClick={() => scene?.setFollow(!follow)}>{tr("跟", "Follow")}</GButton>}
            </div>
          )}
        </>)}
      </div>
    </div>
  );
}
