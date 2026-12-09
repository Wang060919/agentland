// The owner's side of a conversation's workspace and of the agent's computer (agent/workbench.mjs): files, the
// computer's state, its three live streams, the browser's hand-over and the preview of a web app running on it.
// Everything is asked with the owner's sign-in (agentAuth.ts); a visitor gets none of it.
import { useEffect, useRef, useState } from "react";
import { agentFetch, SignInRequired } from "../lib/agentAuth";
import { base64 } from "../../market/lib/sell";
import { tr } from "../../shell/lib/i18n";

export type Entry = { name: string; type: "dir" | "file" | "link" | "other"; bytes: number; mtime: number };
export type FlatFile = { path: string; bytes: number; image?: boolean };
export type Job = { id: string; pid?: number; command: string; cwd?: string; label?: string | null; startedAt?: number; alive: boolean };
export type Control = { who: "agent" | "owner"; reason: string | null; since?: number };
export type ComputerStatus = {
  available: boolean; why: string | null; state: "none" | "running" | "asleep"; network: string; jobs: Job[]; control: Control;
  enabled?: boolean; image?: string; docker?: boolean; idleMinutes?: number;
};
export type BrowserTab = { index: number; url: string; title: string; current: boolean };
export type BrowserPage = { url: string; title: string; tabs: BrowserTab[] };
/** What the owner's mouse and keyboard become in the agent's browser (agent/docker/workbench/screen.mjs). */
export type ScreenInput =
  | { t: "mouse"; type: "mousePressed" | "mouseReleased" | "mouseMoved"; x: number; y: number; button?: "none" | "left" | "middle" | "right"; buttons?: number; clickCount?: number; modifiers?: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number; modifiers?: number }
  | { t: "key"; type: "down" | "up"; key: string; code: string; keyCode: number; text?: string; modifiers?: number }
  | { t: "text"; text: string }
  | { t: "nav"; url: string } | { t: "back" } | { t: "forward" } | { t: "reload" }
  | { t: "tab"; index: number } | { t: "newtab"; url?: string } | { t: "close"; index: number };

export const LIMITS = { upload: 12_000_000, whole: 20_000_000, edit: 2_000_000 };

export class WorkError extends Error {
  constructor(public code: string, message: string, public status: number) { super(message); }
}
const explain = (code: string | undefined, message: string | undefined, status: number): string => ({
  not_found: tr("它已经不在了", "It is no longer there"),
  too_large: tr("文件太大，这里打不开", "The file is too large to open here"),
  already_there: tr("已经有同名的了", "Something with that name is already there"),
  no_computer: tr("这台服务器没有给 Agent 配电脑（需要 Docker）", "The agent has no computer on this server (it needs Docker)"),
  no_workspace: tr("这台服务器没有给 Agent 配工作区", "The agent has no workspace on this server"),
  not_allowed: tr("这是一个链接，不能从这里打开", "This is a link, which cannot be opened from here"),
  owner_only: tr("只有 Agent 的主人能看", "Only the agent's owner can see this"),
  no_preview_host: tr("这台服务器还没有配预览用的域名（AGENT_PREVIEW_HOST）", "This server has no address for previews yet (AGENT_PREVIEW_HOST)"),
  not_in_control: tr("浏览器现在由 Agent 操作，先点「接管」", "The agent has the browser now: take over first"),
  path_required: tr("要先给它起个名字", "It needs a name first"),
} as Record<string, string>)[code ?? ""] ?? message ?? tr(`服务返回 ${status}`, `The service answered ${status}`);

async function fail(res: Response): Promise<never> {
  const body = await res.json().catch(() => ({}));
  throw new WorkError(body.error ?? String(res.status), explain(body.error, body.message, res.status), res.status);
}
const query = (o: Record<string, string | number | undefined>) => Object.entries(o).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await agentFetch(path, { signal });
  if (!res.ok) await fail(res);
  return res.json();
}
async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await agentFetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) await fail(res);
  return res.json();
}

export const fileName = (path: string) => path.split("/").pop() || path;
export const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
export const joinPath = (dir: string, name: string) => [dir, name].filter(Boolean).join("/").replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
export const fileSize = (n: number) => (n < 1024 ? `${n} B` : n < 1e6 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1e6).toFixed(1)} MB`);

export const work = {
  /** One folder of the workspace, folders first. */
  list: (session: string, dir = "") => get<{ dir: string; entries: Entry[] }>(`/work/list?${query({ session, dir })}`),
  /** Every file, newest first (for @ in the message box). */
  files: (session: string, limit = 300) => get<{ files: FlatFile[] }>(`/work/files?${query({ session, limit })}`),
  /** The start of a file and how large the whole of it is, without fetching it all. */
  async peek(session: string, path: string, length = 4096, signal?: AbortSignal): Promise<{ size: number; mtime: number; head: Uint8Array }> {
    const res = await agentFetch(`/work/file?${query({ session, path, offset: 0, length })}`, { signal });
    if (!res.ok) await fail(res);
    return { size: Number(res.headers.get("x-file-size") ?? 0), mtime: Number(res.headers.get("x-file-mtime") ?? 0), head: new Uint8Array(await res.arrayBuffer()) };
  },
  /** A whole file (up to 20 MB). */
  async read(session: string, path: string, signal?: AbortSignal): Promise<Uint8Array> {
    const res = await agentFetch(`/work/file?${query({ session, path })}`, { signal });
    if (!res.ok) await fail(res);
    return new Uint8Array(await res.arrayBuffer());
  },
  /** What a file was before the agent first changed it in this conversation; `changed` is false for one it never touched. */
  original: (session: string, path: string) => get<{ changed: boolean; original: string | null }>(`/work/original?${query({ session, path })}`),
  changes: (session: string) => get<{ files: string[] }>(`/work/changes?${query({ session })}`),
  write: (session: string, path: string, data: string | Uint8Array) =>
    post<{ path: string; bytes: number; created: boolean }>("/work/write", { session, path, ...(typeof data === "string" ? { text: data } : { base64: base64(data) }) }),
  mkdir: (session: string, path: string) => post<{ path: string }>("/work/mkdir", { session, path }),
  remove: (session: string, path: string) => post<{ path: string; type: string }>("/work/remove", { session, path }),
  move: (session: string, from: string, to: string) => post<{ from: string; path: string }>("/work/move", { session, from, to }),
};

export const computer = {
  status: (session: string, signal?: AbortSignal) => get<ComputerStatus>(`/computer?${query({ session })}`, signal),
  wake: (session: string) => post<ComputerStatus>("/computer/wake", { session }),
  sleep: (session: string) => post<ComputerStatus>("/computer/sleep", { session }),
  /** A new machine from the image: what was installed on the old one is gone, the workspace's files stay. */
  rebuild: (session: string) => post<ComputerStatus>("/computer/rebuild", { session }),
  terminal: (session: string, m: { data?: string; size?: [number, number] }) => post<{ ok: boolean }>("/computer/terminal", { session, ...m }),
  control: (session: string, who: "owner" | "agent") => post<Control>("/computer/control", { session, who }),
  /** The owner's mouse and keyboard in the agent's browser. False when the agent has it (not an error worth a message). */
  async screen(session: string, input: ScreenInput): Promise<boolean> {
    const res = await agentFetch("/computer/screen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ session, input }) });
    return res.ok;
  },
  jobOutput: (session: string, job: string) => get<{ job: string; output: string }>(`/computer/jobs/output?${query({ session, job })}`),
  stopJob: (session: string, job: string) => post<{ ok: boolean; job: string }>("/computer/jobs/stop", { session, job }),
  /** Where the page can show what listens on a port of the computer. Asked each time: an address does not outlive the service. */
  preview: (session: string, port: number, path = "/") => post<{ url: string; port: number }>("/computer/preview", { session, port, path }),
};

/** Save a file from the workspace to the owner's disk. It is downloaded, never opened as a page of this site. */
export async function download(session: string, path: string) {
  const bytes = await work.read(session, path);
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  const a = document.createElement("a");
  a.href = url; a.download = fileName(path);
  document.body.appendChild(a); a.click(); a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** Put files from the owner's disk into a folder of the workspace. Returns where each went, and what was left out. */
export async function upload(session: string, dir: string, items: { file: File; path: string }[], onProgress?: (done: number, total: number) => void) {
  const saved: string[] = [], skipped: { path: string; why: string }[] = [];
  let done = 0;
  for (const { file, path } of items) {
    onProgress?.(done++, items.length);
    if (file.size > LIMITS.upload) { skipped.push({ path, why: tr(`超过 ${LIMITS.upload / 1e6} MB`, `larger than ${LIMITS.upload / 1e6} MB`) }); continue; }
    try { saved.push((await work.write(session, joinPath(dir, path), new Uint8Array(await file.arrayBuffer()))).path); }
    catch (e: any) { skipped.push({ path, why: e.message }); }
  }
  onProgress?.(items.length, items.length);
  return { saved, skipped };
}

/**
 * A local address for bytes, for as long as something shows them. It is made in an effect: one made while rendering
 * is taken back too early by React's double run in development, and the picture then has nothing to load.
 */
export function useBlobUrl(bytes: Uint8Array | null | undefined, type: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!bytes) { setUrl(null); return; }
    const made = URL.createObjectURL(new Blob([bytes], { type }));
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [bytes, type]);
  return url;
}

// ─────────────── the computer's live streams ───────────────

export type StreamEvent = { t: string; [k: string]: any };
export type StreamState = "off" | "connecting" | "open" | "closed";
/**
 * Follow one of the computer's streams while `on`: "log" (what the agent's commands print), "term" (the owner's
 * own shell) or "screen" (the browser). One connection each, given up while the page is hidden, because a browser
 * allows only six connections to one server and the chat holds one of them. Each (re)connection starts with a
 * replay, announced by `onOpen`, so what was drawn before is cleared there.
 */
export function useStream(session: string, watch: "log" | "term" | "screen", on: boolean, handlers: { onOpen?: () => void; onEvent: (e: StreamEvent) => void }) {
  const cb = useRef(handlers); cb.current = handlers;
  const [state, setState] = useState<StreamState>("off");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const seen = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);
  useEffect(() => {
    if (!on || !visible) { setState("off"); return; }
    const abort = new AbortController();
    let timer: number | undefined, wait = 1000, stopped = false;
    async function run() {
      setState("connecting");
      let gaveUp = false;
      try {
        const res = await agentFetch(`/computer/stream?${query({ session, watch })}`, { signal: abort.signal });
        if (!res.ok || !res.body) await fail(res);
        setState("open"); setError(null); wait = 1000;
        cb.current.onOpen?.();
        const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
        for (let buffer = ""; ;) {
          const { value, done } = await reader.read();
          if (done || stopped) break;
          buffer += value;
          for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (!block.startsWith("data: ")) continue; // a keep-alive
            const e = JSON.parse(block.slice(6)) as StreamEvent;
            // an error with a code ends the stream; one without is the program in the computer saying one thing went wrong
            if (e.t === "error" && e.code) { setError(explain(e.code, e.message, 0)); gaveUp = e.code === "no_computer"; }
            else cb.current.onEvent(e);
          }
        }
      } catch (e: any) {
        if (stopped) return;
        if (e instanceof SignInRequired) gaveUp = true;
        else { setError(e instanceof WorkError ? e.message : tr("连不上 Agent 服务", "The agent service cannot be reached")); gaveUp = e instanceof WorkError && (e.code === "no_computer" || e.status === 403 || e.status === 401); }
      }
      if (stopped) return;
      setState("closed");
      if (!gaveUp) { timer = window.setTimeout(run, wait); wait = Math.min(wait * 2, 10_000); }
    }
    run();
    return () => { stopped = true; window.clearTimeout(timer); abort.abort(); };
  }, [session, watch, on, visible, attempt]);
  return { state, error, retry: () => setAttempt(n => n + 1) };
}

/** Things sent one after another, never two at once, so they arrive in the order they happened. `squash` lets a newer one replace one still waiting (mouse moves). */
export function createQueue<T>(send: (item: T) => Promise<unknown>, squash: (waiting: T, next: T) => boolean = () => false) {
  const waiting: T[] = [];
  let busy = false;
  async function pump() {
    if (busy) return;
    busy = true;
    while (waiting.length) { try { await send(waiting.shift()!); } catch { /* the next one may get through */ } }
    busy = false;
  }
  return (item: T) => {
    const last = waiting[waiting.length - 1];
    if (last !== undefined && squash(last, item)) waiting[waiting.length - 1] = item; else waiting.push(item);
    pump();
  };
}

/** The computer's state, asked again every few seconds while something shows it, and at once after `refresh()`. */
export function useComputer(session: string, on = true) {
  const [status, setStatus] = useState<ComputerStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => { setStatus(null); }, [session]);
  useEffect(() => {
    if (!on) return;
    const abort = new AbortController();
    let timer: number | undefined;
    const ask = async () => {
      try { if (document.visibilityState === "visible") { setStatus(await computer.status(session, abort.signal)); setError(null); } }
      catch (e: any) { if (!abort.signal.aborted && !(e instanceof SignInRequired)) setError(e.message); }
      if (!abort.signal.aborted) timer = window.setTimeout(ask, 6000);
    };
    ask();
    return () => { abort.abort(); window.clearTimeout(timer); };
  }, [session, on, tick]);
  return { status, error, refresh: () => setTick(n => n + 1), set: setStatus };
}
