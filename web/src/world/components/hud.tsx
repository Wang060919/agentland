// The world's HUD atoms: chunky game buttons, chips and rows, drawn over the Phaser canvas.
import type { ReactNode } from "react";
import { avatarSrc, type Profile } from "../../agent/lib/profile";
import type { Hosted } from "../../agent/lib/hosted";
import { audio } from "../game/audio";
import { agentArt, artUrl } from "../game/art";
import { WORK_ART, WORK_INK, workLabel, type WorkKind } from "../lib/work";

export const card = "rounded-lg border-2 border-ink bg-card shadow-[3px_3px_0_rgba(28,25,17,0.85)]";
export const TONE: Record<string, string> = { ok: "#4f8a5b", wait: "#b67c42", danger: "#c2412d", coin: "#b67c42", info: "#4b5fa8", idea: "#c2412d", mute: "#7a7468" };
/** The same look an agent has on the map: Dotti's own, the auditor's, else one by number (game/art.ts). */
export const lookOf = (id: string, dotti: string, auditor: string) => artUrl(agentArt(id, dotti, auditor));
/** An agent's portrait in the HUD: one this site runs wears the look its owner made for it, when it has one. */
export const faceOf = (id: string, t: { hosted: string; dotti: string; auditor: string; profile: Profile; runHere: Hosted }) =>
  (id === t.hosted && t.profile.avatar ? avatarSrc(t.profile) : t.runHere.agents.find(a => a.id === id)?.avatar ?? lookOf(id, t.dotti, t.auditor));

export function GButton({ children, onClick, tone = "ink", disabled, busy, className = "", title, pressed }: { children: ReactNode; onClick?: () => void; tone?: "ink" | "seal" | "ghost"; disabled?: boolean; busy?: boolean; className?: string; title?: string; pressed?: boolean }) {
  const c = { ink: "bg-ink text-card", seal: "bg-seal text-card", ghost: "bg-card text-ink hover:bg-paper" }[tone];
  return (
    <button type="button" title={title} aria-pressed={pressed} disabled={disabled || busy} onClick={() => { audio.play("click"); onClick?.(); }}
      className={`inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-md border-2 border-ink px-3 py-1.5 text-[13px] font-bold shadow-[2px_2px_0_rgba(28,25,17,0.85)] transition active:translate-x-[1px] active:translate-y-[1px] active:shadow-none disabled:opacity-45 ${c} ${className}`}>
      {busy && <span className="size-2 animate-pulse rounded-full bg-current" />}{children}
    </button>
  );
}
export function GLink({ href, children, className = "" }: { href: string; children: ReactNode; className?: string }) {
  return <a href={href} onClick={() => audio.play("click")} className={`inline-flex items-center justify-center rounded-md border-2 border-ink bg-card px-3 py-1.5 text-[13px] font-bold shadow-[2px_2px_0_rgba(28,25,17,0.85)] hover:bg-paper active:translate-x-[1px] active:translate-y-[1px] active:shadow-none ${className}`}>{children}</a>;
}
export const Chip = ({ k, v }: { k: string; v: string }) => <span className="inline-flex items-center gap-1 rounded-md border border-line bg-paper px-1.5 py-0.5 text-[11.5px]"><span className="text-mute">{k}</span><span className="num font-semibold">{v}</span></span>;
export const Row = ({ k, v }: { k: string; v: ReactNode }) => <div className="flex justify-between gap-3 py-0.5 text-[13px]"><span className="shrink-0 text-mute">{k}</span><span className="num min-w-0 text-right">{v}</span></div>;
export const Tag = ({ children, tone = "ink" }: { children: ReactNode; tone?: "ink" | "seal" | "ok" | "wait" | "mute" | "amber" }) => {
  const c = { ink: "border-ink text-ink", seal: "border-seal text-seal", ok: "border-ok text-ok", wait: "border-wait text-wait", mute: "border-line text-mute", amber: "border-[#b8742f] bg-[#b8742f] text-card" }[tone];
  return <span className={`inline-flex items-center rounded-md border px-1.5 py-px text-[11px] font-bold ${c}`}>{children}</span>;
};
/** The small pixel picture of a kind of work: the same one an agent wears over its head on the map. */
export function WorkIcon({ kind, size = 18, className = "" }: { kind: WorkKind; size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 12 12" width={size} height={size} shapeRendering="crispEdges" role="img" aria-label={workLabel(kind)} className={`shrink-0 ${className}`}>
      {WORK_ART[kind].flatMap((row, y) => [...row].map((ch, x) => (WORK_INK[ch] ? <rect key={`${x},${y}`} x={x} y={y} width="1" height="1" fill={WORK_INK[ch]} /> : null)))}
    </svg>
  );
}
export const Dot = ({ tone }: { tone: string }) => <span className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: TONE[tone] ?? tone }} />;
export const Title = ({ children, aside }: { children: ReactNode; aside?: ReactNode }) => <div className="mt-3 mb-1 flex items-baseline justify-between gap-2 text-[12px] font-bold text-mute"><span>{children}</span>{aside}</div>;

/** A drawer on the right: the hosted agent's suggestions, or the land. */
export function Drawer({ title, onClose, children, aside, top = 68, foot = 86 }: { title: string; onClose: () => void; children: ReactNode; aside?: ReactNode; /** where it starts: just under the row of buttons, however many lines that takes */ top?: number; /** what it leaves free at the foot of the page, for the conversation */ foot?: number }) {
  return (
    <div className={`pointer-events-auto absolute right-4 flex w-[400px] max-w-[calc(100vw-32px)] flex-col ${card}`} style={{ top, maxHeight: `calc(100vh - ${top + foot + 16}px)` }}>
      <div className="flex items-center justify-between gap-2 border-b-2 border-ink bg-[#efe4c9] px-4 py-2">
        <span className="pixel text-[16px]">{title}</span>
        <span className="flex items-center gap-2">{aside}<button aria-label="✕" className="text-[13px] font-bold text-mute hover:text-ink" onClick={onClose}>✕</button></span>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">{children}</div>
    </div>
  );
}
