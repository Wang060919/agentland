// What the workbench shows, per conversation: which tab, which file, which port. Kept outside the components so the
// chat's cards, the message box's commands and the agent's own steps can all say "show this" from anywhere.
import { useSyncExternalStore } from "react";
import { go } from "../../shell/lib/hooks";
import type { Ev } from "../lib/chat";
import { onTalkingTo, talkingTo } from "../lib/hosted";

export type BenchTab = "overview" | "files" | "terminal" | "browser" | "preview";
export type FileMode = "view" | "edit" | "diff";
export type Bench = {
  tab: BenchTab;
  /** the file open in the Files tab, and how: looked at, edited, or compared with what it was */
  file: string | null; mode: FileMode; line: number | null;
  /** the owner has changes in the editor that are not saved: nothing may take the file away from them */
  dirty: boolean;
  terminal: "agent" | "mine";
  preview: { port: number; path: string; title: string | null } | null;
  /** counts every change to the workspace's files, so lists and open files are read again */
  rev: number;
  /** the browser or the owner's shell has been asked for: showing them wakes the computer */
  browserOn: boolean;
};
const fresh = (): Bench => ({ tab: "overview", file: null, mode: "view", line: null, dirty: false, terminal: "agent", preview: null, rev: 0, browserOn: false });

const benches = new Map<string, Bench>();
const subs = new Set<() => void>();
const tell = () => subs.forEach(fn => fn());
const subscribe = (fn: () => void) => { subs.add(fn); return () => { subs.delete(fn); }; };
// Where the owner was looking comes back after the page is loaded again (in this browser tab): the tab and the file.
// Never the browser's picture or the owner's own shell: showing those wakes the computer, and a reload must not.
// Conversations are each agent's own: two agents can both have one called "owner".
const AT = "al.bench.at.";
const at = (session: string) => `${AT}${talkingTo()}:${session}`;
const TABS: BenchTab[] = ["overview", "files", "terminal", "browser", "preview"];
function remembered(session: string): Partial<Bench> {
  try {
    const v = JSON.parse(sessionStorage.getItem(at(session)) ?? "null");
    if (!v || typeof v !== "object") return {};
    return { tab: TABS.includes(v.tab) ? v.tab : "overview", file: typeof v.file === "string" && v.file ? v.file : null, mode: v.mode === "edit" || v.mode === "diff" ? v.mode : "view" };
  } catch { return {}; }
}
export const benchOf = (session: string) => { let b = benches.get(session); if (!b) { b = { ...fresh(), ...remembered(session) }; benches.set(session, b); } return b; };
export function setBench(session: string, patch: Partial<Bench>) {
  const next = { ...benchOf(session), ...patch };
  benches.set(session, next);
  if ("tab" in patch || "file" in patch || "mode" in patch) try { sessionStorage.setItem(at(session), JSON.stringify({ tab: next.tab, file: next.file, mode: next.mode })); } catch { /* for this visit only */ }
  tell();
}
// another agent: what its workbenches show starts from what was kept for it
onTalkingTo(() => { benches.clear(); tell(); });
export const useBench = (session: string) => useSyncExternalStore(subscribe, () => benchOf(session));

// ── open or closed, and whether it follows the agent: the owner's choice, kept for this browser
const KEY = "al.bench";
type Prefs = { open: boolean; follow: boolean; width: number };
let prefs: Prefs = (() => {
  const d: Prefs = { open: false, follow: true, width: 0.58 };
  try { const v = JSON.parse(localStorage.getItem(KEY) ?? "null"); return v && typeof v === "object" ? { open: !!v.open, follow: v.follow !== false, width: typeof v.width === "number" && v.width > 0.25 && v.width < 0.8 ? v.width : d.width } : d; } catch { return d; }
})();
/** Conversations whose workbench the owner closed by hand: the agent's next step does not push it open again. */
const dismissed = new Set<string>();
export function setPrefs(patch: Partial<Prefs>) {
  prefs = { ...prefs, ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch { /* kept for this visit only */ }
  tell();
}
export const usePrefs = () => useSyncExternalStore(subscribe, () => prefs);
export const benchOpen = () => prefs.open;

// ── where a workbench can be shown
/** `show`: the workbench here is a drawer of its own (the world's workshop), opened by calling this. Without it, it is the one beside the chat. */
type Host = { show?: () => void };
const hosts = new Set<Host>();
/** Say that a workbench can be shown on this page. Returns the way to take that back. */
export function hostBench(host: Host = {}) { hosts.add(host); return () => { hosts.delete(host); }; }
export function openBench(session?: string) {
  if (session) dismissed.delete(session);
  // nothing here can show it (the conversation at the office's foot, for somebody with no workshop there): the My Agent page does
  if (!hosts.size) { if (!prefs.open) setPrefs({ open: true }); go("/agent"); return; }
  let beside = false;
  hosts.forEach(h => { if (h.show) h.show(); else beside = true; });
  if (beside && !prefs.open) setPrefs({ open: true });
}
export function closeBench(session?: string) { if (session) dismissed.add(session); if (prefs.open) setPrefs({ open: false }); }

// ── "show this", from anywhere
// `quiet`: point the workbench at it without opening it (the owner sees it there when they next look).
export function showTab(session: string, tab: BenchTab, quiet = false) { if (!quiet) openBench(session); setBench(session, { tab }); }
/** Open a file in the Files tab. An unsaved edit of another file is never thrown away: then this does nothing and returns false. */
export function openFile(session: string, path: string, { mode = "view", line = null, quiet = false }: { mode?: FileMode; line?: number | null; quiet?: boolean } = {}) {
  const b = benchOf(session), clean = path.replace(/^\/+/, "").replace(/^work\//, "");
  if (b.dirty && b.file !== clean) return false;
  if (!quiet) openBench(session);
  setBench(session, { tab: "files", file: clean, mode: b.dirty ? b.mode : mode, line });
  return true;
}
export function showPreview(session: string, port: number, path = "/", title: string | null = null, quiet = false) {
  if (!quiet) openBench(session);
  setBench(session, { tab: "preview", preview: { port, path, title } });
}
export function showBrowser(session: string, quiet = false) { if (!quiet) openBench(session); setBench(session, { tab: "browser", browserOn: true }); }
export function showTerminal(session: string, which: "agent" | "mine" = "agent", quiet = false) { if (!quiet) openBench(session); setBench(session, { tab: "terminal", terminal: which }); }
export const filesChanged = (session: string) => setBench(session, { rev: benchOf(session).rev + 1 });

const FILE_TOOLS = new Set(["write_file", "edit_file", "manage_files", "run_command", "run_code", "show_files", "browser_take_screenshot", "command_jobs", "organize_skill"]);
/**
 * The agent took a step: let the workbench show where it is working. With `open: false` the workbench is only
 * pointed there and never opened by this (the world's workshop: a drawer must not cover the game by itself).
 * Beside the chat it also stays as it is when the owner turned following off, or closed it in this conversation.
 */
export function followAgent(session: string, e: Ev, { open = true }: { open?: boolean } = {}) {
  if (e.type === "user" && Array.isArray(e.files) && e.files.length) return filesChanged(session); // what the owner attached is in uploads/
  if (e.type !== "tool" || e.parent) return;
  const name = String(e.name), done = e.status === "done", started = e.status === "running", quiet = !open;
  if (done && FILE_TOOLS.has(name)) filesChanged(session);
  // the one step that cannot go on without the owner: always shown
  if (name === "browser_ask_owner" && started) return showBrowser(session, quiet);
  // the browser is running now: its tab may show it without asking first
  if (name.startsWith("browser_") && started && !benchOf(session).browserOn) setBench(session, { browserOn: true });
  if (!prefs.follow || (open && dismissed.has(session))) return;
  const b = benchOf(session), v = e.view as { kind?: string; [k: string]: any } | undefined;
  if (name.startsWith("browser_") && started) { if (b.tab !== "browser" || (open && !prefs.open)) showBrowser(session, quiet); return; }
  if ((name === "run_command" || name === "command_jobs") && started) { if (!b.dirty) showTerminal(session, "agent", quiet); return; }
  if (!done || !v) return;
  if (v.kind === "file-change" && (v.action === "create" || v.action === "overwrite" || v.action === "edit")) openFile(session, v.path, { mode: v.action === "create" ? "view" : "diff", line: v.line ?? null, quiet });
  else if (v.kind === "preview") showPreview(session, v.port, v.path, v.title ?? null, quiet);
  else if (v.kind === "files" && v.files?.[0]) openFile(session, v.files[0].path, { quiet });
  else if (v.kind === "plan" && open && !prefs.open) showTab(session, "overview");
}
