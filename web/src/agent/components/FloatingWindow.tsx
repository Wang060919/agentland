// A window that floats over the page: moved by its title bar, resized from any edge or corner, always entirely on
// screen whatever size the browser window is, and kept where it was put (per browser). The office's page window
// (panes/PageWindow.tsx) is one of these. While it is `pinned` the page says where it lies, and it cannot be moved
// or resized by hand: that is how a page fills the office's floor.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { tr } from "../../shell/lib/i18n";

export type Box = { x: number; y: number; w: number; h: number };
/** How far from the browser window's edges a window stays. */
export const GAP = 10;
export const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

/** Entirely on screen, whatever was saved and whatever size the browser window is now. */
export function fitBox(b: Box, minW = 320, minH = 340): Box {
  const W = window.innerWidth, H = window.innerHeight;
  const w = clamp(b.w, Math.min(minW, W - 2 * GAP), W - 2 * GAP), h = clamp(b.h, Math.min(minH, H - 2 * GAP), H - 2 * GAP);
  return { w, h, x: clamp(b.x, GAP, W - w - GAP), y: clamp(b.y, GAP, H - h - GAP) };
}

/** A value kept for this browser. If storage is blocked or holds something else, there is none. */
export function load<T extends object>(key: string, like: T): T | null {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null");
    return v && Object.entries(like).every(([k, d]) => typeof v[k] === typeof d && (typeof d !== "number" || Number.isFinite(v[k]))) ? v : null;
  } catch { return null; }
}
export const save = (key: string, value: unknown) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* kept for this visit only */ } };
const forget = (key: string) => { try { localStorage.removeItem(key); } catch { /* storage blocked */ } };

/** Follow the pointer from here until it is released. `done` gets whether it really moved, or was just a click. */
export function follow(e: ReactPointerEvent, move: (dx: number, dy: number) => void, done: (moved: boolean) => void) {
  if (e.button !== 0) return;
  const { clientX, clientY, pointerId } = e;
  let moved = false;
  const onMove = (m: PointerEvent) => {
    if (m.pointerId !== pointerId) return;
    const dx = m.clientX - clientX, dy = m.clientY - clientY;
    if (!moved && Math.hypot(dx, dy) < 5) return;
    moved = true;
    move(dx, dy);
  };
  const end = (m: PointerEvent) => {
    if (m.pointerId !== pointerId) return;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    document.body.style.userSelect = "";
    done(moved);
  };
  document.body.style.userSelect = "none"; // dragging must not select the page's text
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
}

type Edge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
const EDGES: [Edge, string][] = [
  ["n", "inset-x-3 -top-1 h-2 cursor-ns-resize"], ["s", "inset-x-3 -bottom-1 h-2 cursor-ns-resize"],
  ["w", "inset-y-3 -left-1 w-2 cursor-ew-resize"], ["e", "inset-y-3 -right-1 w-2 cursor-ew-resize"],
  ["nw", "-left-1 -top-1 size-3.5 cursor-nwse-resize"], ["ne", "-right-1 -top-1 size-3.5 cursor-nesw-resize"],
  ["sw", "-bottom-1 -left-1 size-3.5 cursor-nesw-resize"], ["se", "-bottom-1 -right-1 size-3.5 cursor-nwse-resize"],
];

/** The box after pulling `edge` by (dx, dy): the opposite edges stay put, and it never gets smaller than the minimum or leaves the screen. */
function pull(from: Box, edge: Edge, dx: number, dy: number, minW: number, minH: number): Box {
  const W = window.innerWidth, H = window.innerHeight;
  let { x, y, w, h } = from;
  if (edge.includes("e")) w = clamp(from.w + dx, minW, W - from.x - GAP);
  if (edge.includes("s")) h = clamp(from.h + dy, minH, H - from.y - GAP);
  if (edge.includes("w")) { x = clamp(from.x + dx, GAP, from.x + from.w - minW); w = from.x + from.w - x; }
  if (edge.includes("n")) { y = clamp(from.y + dy, GAP, from.y + from.h - minH); h = from.y + from.h - y; }
  return { x, y, w, h };
}

/** What the title bar gets, so that dragging it moves the window. */
export type DragProps = { className: string; title: string; onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void; onDoubleClick: () => void };

type Props = {
  /** where this window's place is kept in the browser */
  storageKey: string;
  /** where it opens until it is moved: asked again whenever the browser window changes size */
  first: () => Box;
  minW?: number;
  minH?: number;
  label: string;
  className?: string;
  style?: CSSProperties;
  onKeyDown?: (e: KeyboardEvent<HTMLElement>) => void;
  /** told where the window is, whenever that changes */
  onBox?: (box: Box) => void;
  /** while given: exactly here, and not moved or resized by hand (where it was put before is kept for afterwards) */
  pinned?: Box | null;
  hidden?: boolean;
  /** change it to bring the keyboard here (unless somebody is typing elsewhere): the window was just asked for */
  focusKey?: number;
  /** keys pressed in here are the window's: the page around it does not take them as shortcuts (data-keys-own) */
  ownKeys?: boolean;
  /** the window's content; `drag` goes on its title bar */
  children: (drag: DragProps) => ReactNode;
};

const typing = (el: Element | null) => !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || (el as HTMLElement).isContentEditable);

export function FloatingWindow({ storageKey, first, minW = 320, minH = 340, label, className = "", style, onKeyDown, onBox, pinned, hidden, focusKey, ownKeys, children }: Props) {
  const root = useRef<HTMLElement>(null);
  const fit = useCallback((b: Box) => fitBox(b, minW, minH), [minW, minH]);
  const firstRef = useRef(first);
  firstRef.current = first;
  // once moved or resized by hand it stays there; until then it follows the page's own idea of where it goes
  const placed = useRef(false);
  const [box, setBox] = useState<Box>(() => {
    const kept = load(storageKey, { x: 0, y: 0, w: 0, h: 0 });
    placed.current = !!kept;
    return fit(kept ?? first());
  });
  useEffect(() => {
    const refit = () => setBox(b => fit(placed.current ? b : firstRef.current()));
    window.addEventListener("resize", refit);
    return () => window.removeEventListener("resize", refit);
  }, [fit]);
  // shown again after a while: where the page would put it now, if it was never placed by hand
  useEffect(() => { if (!hidden && !placed.current) setBox(fit(firstRef.current())); }, [hidden, fit]);
  const shown = pinned ?? box;
  const told = useRef(onBox);
  told.current = onBox;
  useEffect(() => { told.current?.(shown); }, [shown.x, shown.y, shown.w, shown.h]);
  useEffect(() => {
    const el = root.current, now = document.activeElement;
    if (focusKey === undefined || hidden || !el || el.contains(now) || typing(now)) return;
    el.focus({ preventScroll: true });
  }, [focusKey, hidden]);

  const change = (e: ReactPointerEvent, next: (from: Box, dx: number, dy: number) => Box) => {
    const from = box;
    let now = from;
    follow(e, (dx, dy) => { now = fit(next(from, dx, dy)); setBox(now); }, moved => { if (moved) { placed.current = true; save(storageKey, now); } });
  };
  const drag: DragProps = pinned ? { className: "select-none", title: "", onPointerDown: () => {}, onDoubleClick: () => {} } : {
    className: "cursor-grab touch-none select-none active:cursor-grabbing",
    title: tr("拖动可以移动窗口，双击放回原处", "Drag to move the window; double-click to put it back"),
    onPointerDown: e => { if (!(e.target as HTMLElement).closest("button, a, input, select, textarea")) change(e, (from, dx, dy) => ({ ...from, x: from.x + dx, y: from.y + dy })); },
    onDoubleClick: () => { placed.current = false; forget(storageKey); setBox(fit(firstRef.current())); },
  };

  return (
    <section ref={root} aria-label={label} hidden={hidden} onKeyDown={onKeyDown} tabIndex={-1} data-keys-own={ownKeys ? "" : undefined}
      className={`fixed flex flex-col outline-none ${className}`} style={{ ...style, left: shown.x, top: shown.y, width: shown.w, height: shown.h }}>
      {children(drag)}
      {!pinned && EDGES.map(([edge, at]) => (
        <div key={edge} aria-hidden title={tr("拖动可以调整大小", "Drag to resize")} className={`absolute z-10 touch-none ${at}`}
          onPointerDown={e => { e.preventDefault(); change(e, (from, dx, dy) => pull(from, edge, dx, dy, minW, minH)); }} />
      ))}
      {!pinned && <div aria-hidden className="pointer-events-none absolute bottom-1 right-1 z-10 size-2.5 border-b-2 border-r-2 border-ink/30" />}
    </section>
  );
}
