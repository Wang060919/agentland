// Client for the conversational agent (agent/brain.mjs via the agent service).
// The server keeps an append-only event log per session. One connection per tab follows it and folds it
// into a transcript that every view shares (the chat page and the dock at the office's foot), together with
// the half-typed message and the files waiting to be sent, so moving around the site loses nothing.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { agentFetch, agentReady, isCustomer, onAgentAuth, saveArtifact, SignInRequired } from "./agentAuth";
import { AGENT_URL } from "../../shell/lib/config";
import { HOSTED_AGENT } from "../../shell/lib/account";
import { sitePath } from "../../shell/lib/hooks";
import { onTalkingTo, talkingTo, useTalkingTo } from "./hosted";
import { currentViewer } from "../../shell/lib/identity";
import { tr, type Bi } from "../../shell/lib/i18n";
import type { ActionKind, ActionParams, SignedResult } from "./ownerActions";
import { base64, type Dropped } from "../../market/lib/sell";

export type ToolStatus = "preparing" | "running" | "done" | "error";
export type ListingRow = { id: string; name: string; nameEn: string; assetType: string; pricing: string; price: string; unit?: string; stake: string; seller: string; sold: number; caught: number; quality: number | null; audit: string; mine: boolean; hosted?: boolean; stepBudget?: number };
/** Public progress of a task a hosted agent is running for us (gateway GET /tasks/:orderId). */
export type RemoteTask = { /** "intake": the platform organizing the owner's files, not a purchase */ kind?: "intake"; orderId: string; status: "running" | "completed" | "failed" | "cancelled" | "expired"; steps: { at: number; tool: string; label: Bi }[]; maxSteps: number };
export type Artifact = { name: string; bytes: number; sha256?: string; label?: string; mime?: string; url: string; preview: string };
/** An agent the owner connected from elsewhere, as agent/manage.mjs reports it (amounts in RMB ¥). */
export type OutsideAgentRow = { wallet: string; agentId: string; active: boolean; revoked: boolean; left: string; leftToday: string; totalLimit: string; perOrderCap: string; dailyLimit: string; spent: string; validUntil: string | null; categories: string[]; balance: string; needs: string[] };
export type ToolView =
  | { kind: "listings"; query: string; listings: ListingRow[] }
  | { kind: "shop-answer"; listingId: string; name: string; nameEn: string; question: string; answer: string; fit: "yes" | "maybe" | "no"; by: string }
  | { kind: "quote"; name: string; nameEn: string; listingId: string; units: number; amount: string; budgetLeft: string; perOrderCap: string; withinBudget: boolean;
      escrowBalance?: string; enoughBalance?: boolean; alipay?: { outTradeNo?: string; displayAmount?: string; payBefore?: string; checkoutUrl?: string; qrCode?: string; mode?: string } }
  | { kind: "receipt"; listingId: string; name: string; nameEn: string; assetType: string; orderId: string; paid: string; units: number; unit?: string; unitsUsed?: number; status: "settled" | "awaiting-review" | "challenged" | "refunded" | "refund-pending" | "failed"; verified: boolean; output: unknown;
      hosted?: boolean; escrowed?: string; artifacts?: Artifact[]; usage?: { steps: number; maxSteps: number; durationMs: number; model: string; inputTokens: number | null; outputTokens: number | null } | null; reason?: string; message?: string; pendingManual?: boolean; steps?: RemoteTask["steps"] }
  | { kind: "audit"; listingId: string; name: string; nameEn: string; status: string; orderId?: string }
  | { kind: "listing-detail"; listing: ListingRow & { description: string; descriptionEn: string }; active: boolean; online: boolean | null; orders: number }
  | { kind: "orders"; role: "buyer" | "seller" | "any"; total: number; orders: OrderRow[] }
  | { kind: "activity"; listings: number; orders: number; settled: number; volume: string; caught: number; latest: OrderRow[] }
  | { kind: "shop"; listings: { id: string | null; registryId: string; name: string; nameEn: string; assetType: string; price: string; unit: string; stake: string; openOrders: number; status: string }[]; waiting: number; withdrawable: string; balance: string }
  | { kind: "budget"; budget: BudgetView & { totalLimit: string; dailyLimit: string; spent: string; categories: string[] } }
  | { kind: "code-run"; session: string; language: string; code: string; exitCode: number; timedOut: boolean; seconds: number; stdout: string; stderr: string; files: WorkspaceFile[]; sandbox: string; ranAt?: number }
  | { kind: "image-look"; session: string; path: string; answer: string | null }
  | { kind: "outside-agents"; agents: OutsideAgentRow[] }
  | { kind: "listing-changed"; action: string; id: string | null; registryId: string; name: string; nameEn: string; price: string; stake: string; status: string }
  | { kind: "earnings"; amount: string }
  | { kind: "unsigned"; action: string; expired: boolean }
  | { kind: "attachment"; path: string; bytes: number }
  | { kind: "skill-draft"; draft: string; ok: boolean; name: string; nameEn: string; changedByAI: boolean; notes: Bi[]; problems: string[]; references: string[]; scripts: string[] }
  | { kind: "node"; owner: string; needsModel: boolean; nodeId: string | null; status: null | "unknown" | "someone-else" | "offline" | "no-model" | "ready"; info: { isolation?: string; cpus?: number | null; memoryMb?: number | null; sellerModel?: string | null } | null }
  | { kind: "demand-closed"; demandId: string }
  | { kind: "profile"; name: string; lookChanged: boolean }
  | { kind: "suggestion"; title: Bi; accepted: boolean; result: Bi | null; orderId?: string | null }
  | { kind: "diary"; now: Bi; shops: number; entries: { at: number; zh: string; en: string }[] }
  | { kind: "land"; prices: { ring: number; price: string }[]; maxRing: number; balance: string; yours: LandRow[]; home: { x: number; y: number } | null; forSale: (LandRow & { owner: string; listPrice: string })[]; held: number;
      free: { ring: number; price: string; plots: { x: number; y: number }[]; note?: string } | null;
      plot: { x: number; y: number; ring: number; listPrice: string; status: "free" | "yours" | "for-sale" | "held"; owner?: string; holds?: Standing | null; paid?: string; askingPrice?: string } | null }
  | { kind: "land-changed"; action: "bought" | "built" | "cleared" | "offered" | "withdrawn" | "given" | "unchanged"; x: number; y: number; ring: number; holds: Standing | null; price?: string; from?: string | null; askingPrice?: string; to?: string; asked?: string }
  | { kind: "opened"; page: string; path: string }
  | { kind: "settings"; language?: "zh" | "en"; offline_demo?: boolean }
  | { kind: "status"; budget: BudgetView; withdrawable: string; myListings: { id: string; name: string; price: string; sold: number; stake: string }[]; rules: Rule[]; suggestions: Bi[] }
  | { kind: "order"; orderId: string; status: string }
  | { kind: "demand"; demandId: string; description: string; maxPrice: string }
  | { kind: "listing"; listingId: string; name: string; nameEn: string; assetType: string; price: string; unit?: string; stake: string; ledgerListingId: string; hosted?: boolean; stepBudget?: number }
  | { kind: "listing-cancelled"; name: string; nameEn: string }
  | { kind: "withdraw"; amount: string }
  | { kind: "rules"; rules: Rule[]; added?: string }
  // ── the workspace and the computer (agent/coding.mjs)
  | { kind: "file-list"; session: string; path: string; pattern?: string; entries?: { name: string; type: string; bytes: number }[]; files?: string[]; total: number }
  | { kind: "search"; session: string; pattern: string; total: number; files: number; matches: { path: string; line: number; text: string }[] }
  | { kind: "file-read"; session: string; path: string; from?: number; to?: number; total?: number }
  | { kind: "file-change"; session: string; path: string; action: "create" | "overwrite" | "edit" | "move" | "delete" | "mkdir"; added?: number; removed?: number; bytes?: number; preview?: string; line?: number | null; count?: number; hunks?: { old: string; new: string }[]; from?: string; folder?: boolean }
  | { kind: "files"; session: string; files: WorkspaceFile[]; note: string | null }
  | { kind: "plan"; items: PlanItem[] }
  | { kind: "command"; session: string; command: string; cwd: string; output: string; files: WorkspaceFile[]; exitCode?: number; seconds?: number; timedOut?: boolean; stopped?: boolean; background?: boolean; job?: string; running?: boolean }
  | { kind: "jobs"; session: string; jobs: { job: string; command: string; label?: string | null; running: boolean }[]; output?: string; stopped?: string }
  | { kind: "preview"; session: string; token: string; port: number; path: string; title: string | null; answering: boolean }
  | { kind: "browser"; session: string; action: string; url?: string; title?: string; note?: string; image?: string; done?: boolean }
  | { kind: "helper"; report: string }
  | { kind: "error"; message: string };
export type PlanItem = { text: string; status: "pending" | "in_progress" | "done" };
/** What stands on a plot of the open world: a home (1) for an agent, or a shop (2) for a listing. */
export type Standing = { kind: 1 | 2; ref: string; name: string; nameEn: string };
export type LandRow = { x: number; y: number; ring: number; holds: Standing | null; paid: string; askingPrice?: string };
export type Rule = { id: string; text: string; at: number };
export type BudgetView = { totalLeft: string; todayLeft: string; perOrderCap: string; validUntil: string; revoked: boolean; active: boolean; balance?: string; hasBalance?: boolean };
export type OrderRow = { orderId: string; listing: string; name: string; nameEn: string; assetType?: string; amount: string; charged: string | null; units: number; status: string; createdAt: string | null; buyer: string; seller: string };
/** `image`: where a picture is in the conversation's workspace, so the page can show it. */
export type SentFile = { path: string; bytes: number; image?: string };
/** A file in the conversation's workspace, as run_code reports it. */
export type WorkspaceFile = { path: string; bytes: number; image?: boolean };

export type ChatItem =
  | { kind: "user"; key: string; text: string; files?: SentFile[]; fileCount?: number; at: number }
  | { kind: "assistant"; key: string; text: string; open: boolean; at: number }
  | { kind: "thinking"; key: string; text: string; open: boolean; at: number; endedAt?: number }
  | { kind: "tool"; key: string; id: string; name: string; title: Bi; status: ToolStatus; input?: Record<string, any>; view?: ToolView | null; task?: RemoteTask; at: number; endedAt?: number;
      /** a step taken by a helper: the id of the step that sent the helper */ parent?: string }
  | { kind: "approval"; key: string; id: string; tool: string; title: Bi; why: Bi; rows: [Bi, string | Bi][]; listingId?: string; status: "waiting" | "approved" | "declined" | "expired"; at: number }
  | { kind: "owner_action"; key: string; id: string; action: ActionKind; params: ActionParams[ActionKind]; status: "waiting" | "signed" | "declined" | "expired"; at: number }
  | { kind: "notice"; key: string; tone: "error" | "mute"; text: string; at: number; code?: string; steps?: number };

export type ChatState = { items: ChatItem[]; busy: boolean; turnAt: number; lastSeq: number; connected: boolean; unavailable: boolean };
const initial: ChatState = { items: [], busy: false, turnAt: 0, lastSeq: -1, connected: false, unavailable: false };

export type Ev = { type: string; seq: number; at: number; [k: string]: any };
type Action = { t: "event"; e: Ev } | { t: "conn"; connected: boolean; unavailable?: boolean };

const close = (items: ChatItem[], at: number): ChatItem[] => items.map(i => ((i.kind === "assistant" || i.kind === "thinking") && i.open ? { ...i, open: false, ...(i.kind === "thinking" && { endedAt: at }) } : i));

function reduce(state: ChatState, action: Action): ChatState {
  if (action.t === "conn") return { ...state, connected: action.connected, unavailable: action.unavailable ?? state.unavailable };
  const e = action.e;
  if (e.type === "reset") return { ...initial, connected: state.connected };
  if (e.seq <= state.lastSeq) return state;
  let items = state.items;
  const base = { key: `e${e.seq}`, at: e.at };
  const upsert = (match: (i: ChatItem) => boolean, patch: Record<string, any>, fresh: ChatItem) => {
    const idx = items.findIndex(match);
    items = idx >= 0 ? items.map((i, k) => (k === idx ? ({ ...i, ...patch } as ChatItem) : i)) : [...close(items, e.at), fresh];
  };
  let { busy, turnAt } = state;
  switch (e.type) {
    case "user": items = [...close(items, e.at), { kind: "user", ...base, text: e.text, files: e.files, fileCount: e.fileCount }]; break;
    case "turn_start": busy = true; turnAt = e.at; break;
    case "thinking": {
      const last = items[items.length - 1];
      if (last?.kind === "thinking" && last.open && !e.start) items = [...items.slice(0, -1), { ...last, text: last.text + e.text }];
      else if (!(last?.kind === "thinking" && last.open)) items = [...close(items, e.at), { kind: "thinking", ...base, text: e.text ?? "", open: true }];
      break;
    }
    case "text": {
      const last = items[items.length - 1];
      if (last?.kind === "assistant" && last.open) items = [...items.slice(0, -1), { ...last, text: last.text + e.text }];
      else items = [...close(items, e.at), { kind: "assistant", ...base, text: e.text, open: true }];
      break;
    }
    case "tool": {
      const patch: Record<string, any> = { status: e.status };
      if (e.input) patch.input = e.input;
      if (e.status === "done" || e.status === "error") { patch.view = e.view ?? null; patch.endedAt = e.at; }
      upsert(i => i.kind === "tool" && i.id === e.id, patch, { kind: "tool", ...base, id: e.id, name: e.name, title: e.title ?? { zh: e.name, en: e.name }, status: e.status, input: e.input, view: e.view, ...(e.parent && { parent: String(e.parent) }) });
      break;
    }
    case "tool_progress": {
      // the hosted agent working for us reported another step: show it on the running card
      let idx = -1;
      for (let k = items.length - 1; k >= 0 && idx < 0; k--) { const i = items[k]; if (i.kind === "tool" && i.name === e.name && (i.status === "running" || i.status === "preparing")) idx = k; }
      if (idx >= 0) items = items.map((i, k) => (k === idx ? ({ ...i, task: e.task } as ChatItem) : i));
      break;
    }
    case "approval":
      upsert(i => i.kind === "approval" && i.id === e.id, { status: e.status }, { kind: "approval", ...base, id: e.id, tool: e.tool, title: e.title, why: e.why, rows: e.rows ?? [], listingId: e.listingId, status: e.status });
      break;
    case "owner_action":
      upsert(i => i.kind === "owner_action" && i.id === e.id, { status: e.status }, { kind: "owner_action", ...base, id: e.id, action: e.kind, params: e.params, status: e.status });
      break;
    case "error": items = [...close(items, e.at), { kind: "notice", ...base, tone: "error", text: String(e.message), ...(e.code && { code: String(e.code), steps: Number(e.steps) || undefined }) }]; break;
    case "turn_end":
      busy = false;
      items = close(items, e.at).map(i => (i.kind === "tool" && (i.status === "running" || i.status === "preparing") ? { ...i, status: "error" as const, endedAt: e.at } : i));
      if (e.error === "stopped" || e.error === "restarted") items = [...items, { kind: "notice", ...base, tone: "mute", text: e.error }];
      break;
  }
  return { ...state, items, busy, turnAt, lastSeq: e.seq };
}

async function post(path: string, body: Record<string, unknown>, agent = talkingTo()) {
  const res = await agentFetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, { agent });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

// ─────────────── one shared conversation per session ───────────────

/** This tab. The agent may only act on the screen of the tab that asked it to (the `ui` event). */
export const clientId = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, "0")).join("");
/** Where the owner is on the site, so "this listing" means something. Only the address is sent. */
const currentPage = () => sitePath();

type Snapshot = ChatState & { draft: string; files: Dropped[]; sending: boolean; sendError: string | null };

/** One conversation with one agent: everything it asks goes to that agent, even after the page has moved on to another. */
function createStore(session: string, agent: string) {
  let snap: Snapshot = { ...initial, draft: "", files: [], sending: false, sendError: null };
  const subscribers = new Set<() => void>(), watchers = new Set<(e: Ev) => void>();
  const set = (patch: Partial<Snapshot>) => { snap = { ...snap, ...patch }; subscribers.forEach(fn => fn()); };

  // The server first replays the whole log, then sends `ready`, then new events. The replay is folded aside
  // and swapped in at once, so a reconnect never shows a half-built conversation. Only what comes after
  // `ready` reaches the watchers: an old event must not make a sound, refresh the page or open one.
  //
  // The stream is read with fetch because EventSource cannot send the Authorization header.
  let conn: AbortController | null = null, retry = 1000, timer: number | undefined, gone = false;
  async function open() {
    if (conn || gone) return;
    window.clearTimeout(timer);
    const mine = (conn = new AbortController());
    let replay: ChatState | null = initial;
    const onEvent = (e: Ev) => {
      if (e.type === "ready") {
        set({ ...(replay ?? initial), connected: true, unavailable: false });
        replay = null; retry = 1000;
      } else if (replay) replay = reduce(replay, { t: "event", e });
      else {
        set(reduce(snap, { t: "event", e }));
        watchers.forEach(fn => fn(e));
        if (e.type === "turn_end") sync();
      }
    };
    let signedOut = false;
    try {
      const res = await agentFetch(`/chat/events?session=${encodeURIComponent(session)}&from=0`, { signal: mine.signal }, { agent });
      if (res.ok && res.body) {
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        for (let buffer = ""; ;) {
          const { value, done } = await reader.read();
          if (done || conn !== mine) break;
          buffer += value;
          for (let end = buffer.indexOf("\n\n"); end >= 0 && conn === mine; end = buffer.indexOf("\n\n")) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (block.startsWith("data: ")) onEvent(JSON.parse(block.slice(6)) as Ev); // the rest are keep-alives
          }
        }
      } else if (res.status === 503) set({ unavailable: (await res.json().catch(() => ({}))).error === "chat_unavailable" });
    } catch (e) { signedOut = e instanceof SignInRequired; }
    if (conn !== mine) return; // closed on purpose
    conn = null;
    set({ connected: false });
    if (signedOut) return; // signing in calls sync()
    timer = window.setTimeout(sync, retry);
    retry = Math.min(retry * 2, 15_000);
  }
  function close() {
    window.clearTimeout(timer);
    const was = conn;
    conn = null;
    was?.abort();
  }
  /**
   * Browsers allow six connections to one server, and this one stays open. A tab nobody is looking at gives
   * its connection up, unless the agent is still working for it, and takes it back when it is shown again.
   */
  function sync() {
    if (!gone && agentReady() && watchers.size > 0 && (document.visibilityState === "visible" || snap.busy)) open();
    else close();
  }
  const stopAuth = onAgentAuth(() => {
    // signed out: the conversation, and what was about to be sent, must not stay on screen or in memory
    if (!agentReady() && (snap.connected || snap.items.length || snap.draft || snap.files.length)) { close(); set({ ...initial, draft: "", files: [], sending: false, sendError: null }); }
    else if (agentReady() && !conn) sync();
  });
  document.addEventListener("visibilitychange", sync);

  return {
    /** The page talks to another agent now: let go of this conversation for good. */
    dispose() { gone = true; close(); stopAuth(); document.removeEventListener("visibilitychange", sync); },
    get: () => snap,
    subscribe: (fn: () => void) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    /** Be told about new events, and keep the connection open meanwhile. */
    watch(fn: (e: Ev) => void) {
      watchers.add(fn);
      sync();
      return () => { watchers.delete(fn); window.setTimeout(sync, 1000); }; // moving between pages must not reconnect
    },
    setDraft: (draft: string) => set({ draft, sendError: null }),
    addFiles(items: Dropped[]) {
      const next = new Map(snap.files.map(f => [f.path, f]));
      for (const f of items) next.set(f.path, f);
      set({ files: [...next.values()].slice(0, 300), sendError: null });
    },
    removeFile: (path?: string) => set({ files: path === undefined ? [] : snap.files.filter(f => f.path !== path), sendError: null }),
    /** Send `text` (default: what is typed) with the waiting files. If it fails, both are kept. */
    async send(text = snap.draft) {
      const files = snap.files;
      const message = text.trim() || (files.length ? tr("看看这些文件", "Take a look at these files") : "");
      if (!message || snap.busy || snap.sending) return false;
      set({ sending: true, sendError: null });
      try {
        const r = await post("/chat", { session, text: message, page: currentPage(), client: clientId, ...(files.length && { files: await encodeChatFiles(files) }) }, agent);
        if (r.status !== 202) throw new Error(r.body.error === "busy" ? tr("它还在办上一件事", "It is still busy with the last request")
          : r.body.error === "credits_exhausted" && isCustomer() ? tr("访客能问的次数用完了。这只 Agent 的主人仍然可以跟它说话。", "You have used the turns a visitor gets. The agent's owner can still talk to it.")
          : r.body.error === "customers_limit" ? tr("它今天回答访客的次数已经到上限，明天再来。", "It has answered as many visitors as it does in a day. Come back tomorrow.")
          : r.body.error === "customers_busy" ? tr("它正在回答别的访客，稍等一下再发。", "It is answering other visitors. Try again in a moment.")
          : r.body.error === "customers_cannot_attach" ? tr("只有它的主人能发文件。", "Only the agent's owner can send files.")
          : r.body.error === "text_too_long" && isCustomer() ? tr("访客一条消息最多 1000 字", "A visitor's message can have up to 1,000 characters")
          : r.body.error === "credits_exhausted" ? tr(`模型积分用完了（剩余 ${r.body.balance ?? 0}）。这只付它思考的费用，买东西仍从授权预算扣。要继续对话，需要再购买积分。`, `Model credits are used up (${r.body.balance ?? 0} left). These pay for it to think. Purchases still come out of the authorized budget. More credits have to be bought before it can talk again.`) : r.body.error === "text_too_long" ? tr("一条消息最多 4000 字，长内容请作为文件添加", "A message can have up to 4,000 characters. Attach longer text as a file.") : r.body.message || r.body.error || tr(`服务返回 ${r.status}`, `The service answered ${r.status}`));
        set({ sending: false, files: [], ...(text === snap.draft && { draft: "" }) });
        refreshConversations(); // a new conversation gets its title, and moves to the top
        return true;
      } catch (e: any) {
        set({ sending: false, sendError: e instanceof TypeError ? tr("没发出去：连不上 Agent 服务", "Not sent: the agent service cannot be reached") : tr(`没发出去：${e.message}`, `Not sent: ${e.message}`) });
        return false;
      }
    },
    answer: (id: string, allow: boolean, result?: SignedResult) => post("/chat/answer", { session, id, allow, result }, agent),
    stop: () => post("/chat/stop", { session }, agent),
    reset: () => post("/chat/reset", { session }, agent),
  };
}
type Store = ReturnType<typeof createStore>;
const stores = new Map<string, Store>();
/** Counts restarts (below): whatever holds a conversation's store takes a new one after each. */
let round = 0;
const roundSubs = new Set<() => void>();
const useRound = () => useSyncExternalStore(fn => { roundSubs.add(fn); return () => { roundSubs.delete(fn); }; }, () => round);
const storeOf = (session: string, agent = talkingTo()) => {
  const key = `${agent}:${session}`;
  let s = stores.get(key);
  if (!s) { s = createStore(session, agent); stores.set(key, s); }
  return s;
};

/** New events only, never the replayed ones. For things that react to the conversation without showing it. */
export function useChatEvents(session: string, onEvent: (e: Ev) => void) {
  const cb = useRef(onEvent); cb.current = onEvent;
  const agent = useTalkingTo();
  const round = useRound();
  useEffect(() => storeOf(session, agent).watch(e => cb.current(e)), [session, agent, round]);
}

/**
 * The conversation with the owner's agent: the one open now (useCurrentSession) unless `session` says which. The same
 * session is the same thread, draft and files everywhere.
 */
export function useChat(session?: string, onEvent?: (e: Ev, replay: boolean) => void) {
  const open = useCurrentSession();
  const agent = useTalkingTo();
  useRound();
  session ??= open;
  const store = storeOf(session, agent);
  const snap = useSyncExternalStore(store.subscribe, store.get);
  useChatEvents(session, e => onEvent?.(e, false));
  const { send, answer, stop, reset, setDraft, addFiles, removeFile } = store;
  return { ...snap, send, answer, stop, reset, setDraft, addFiles, removeFile };
}

export type ChatStatus = "idle" | "busy" | "waiting";
const isWaiting = (items: ChatItem[]) => items.some(i => (i.kind === "approval" || i.kind === "owner_action") && i.status === "waiting");
/** "waiting" = the agent needs the owner to approve or sign something. */
export function useChatStatus(session?: string): ChatStatus {
  const open = useCurrentSession();
  useRound();
  const store = storeOf(session ?? open, useTalkingTo());
  return useSyncExternalStore(store.subscribe, () => { const s = store.get(); return isWaiting(s.items) ? "waiting" : s.busy ? "busy" : "idle"; });
}

export async function chatModel(): Promise<string | null> {
  try { return (await (await fetch(`${AGENT_URL}/health`)).json()).chat?.model ?? null; } catch { return null; }
}

// ─────────────── several conversations ───────────────

const isId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);
const CURRENT = "al.chat.current";
/** Each agent's conversations are its own: which one was open last is kept per agent (Dotti's where it always was). */
const currentKey = (agent: string) => (agent === HOSTED_AGENT ? CURRENT : `${CURRENT}.${agent}`);
const openedLast = (agent: string) => { try { const v = localStorage.getItem(currentKey(agent)) ?? ""; return isId(v) ? v : "owner"; } catch { return "owner"; } };
/** The conversation this tab has open. A new tab opens the one used last. */
let current = openedLast(talkingTo());
const currentSubs = new Set<() => void>();
export const currentSession = () => current;
export function switchSession(id: string) {
  if (!isId(id) || id === current) return;
  current = id;
  try { localStorage.setItem(currentKey(talkingTo()), id); } catch { /* storage blocked: this tab still switches */ }
  currentSubs.forEach(fn => fn());
}
export const useCurrentSession = () => useSyncExternalStore(fn => { currentSubs.add(fn); return () => { currentSubs.delete(fn); }; }, () => current);
/**
 * Start a new conversation. It exists on the agent's side from its first message, so pressing this several
 * times leaves no empty conversations behind.
 */
export function newConversation() {
  switchSession(`c-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
}

export type Conversation = { id: string; title: string; createdAt: number; updatedAt: number; busy: boolean; waiting: boolean };
type Conversations = { list: Conversation[]; loaded: boolean; error: string | null; workspace: { runtime: string; python: string } | null; vision: { native: boolean; available: boolean; model: string | null } | null;
  /** the agent's computer on this server (null for a visitor, or where there is none) and how long a turn may get */
  computer: { enabled: boolean; network: string; image: string; docker: boolean; idleMinutes: number } | null; limits: { maxSteps: number; helpers: boolean } | null };
let convos: Conversations = { list: [], loaded: false, error: null, workspace: null, vision: null, computer: null, limits: null };
const convoSubs = new Set<() => void>();
const setConvos = (patch: Partial<Conversations>) => { convos = { ...convos, ...patch }; convoSubs.forEach(fn => fn()); };
export async function refreshConversations() {
  if (!agentReady()) return;
  const agent = talkingTo();
  try {
    const res = await agentFetch("/chat/sessions", {}, { agent });
    const body = await res.json().catch(() => ({}));
    if (agent !== talkingTo()) return; // the page has moved on to another agent meanwhile
    if (!res.ok) throw new Error(body.error === "chat_unavailable" ? tr("对话需要先给 Agent 配模型密钥：在 .env 里设 ANTHROPIC_API_KEY（或 LLM_API_KEY），再重启 npm run local。", "Chat needs a model key first: set ANTHROPIC_API_KEY (or LLM_API_KEY) in .env, then restart npm run local.") : body.message || tr(`服务返回 ${res.status}`, `The service answered ${res.status}`));
    setConvos({ list: body.conversations ?? [], workspace: body.workspace ?? null, vision: body.vision ?? null, computer: body.computer ?? null, limits: body.limits ?? null, loaded: true, error: null });
  } catch (e: any) { setConvos({ loaded: true, error: e instanceof SignInRequired ? null : e.message }); }
}
// Another agent, or somebody else looking: their own conversations, with the one open last. Every connection made
// for the one before closes, so nobody goes on seeing a conversation that was opened with somebody else's sign-in.
function restart() {
  for (const s of stores.values()) s.dispose();
  stores.clear();
  current = openedLast(talkingTo());
  currentSubs.forEach(fn => fn());
  round++;
  roundSubs.forEach(fn => fn());
  setConvos({ list: [], loaded: false, error: null, workspace: null, vision: null, computer: null, limits: null });
  refreshConversations();
}
let viewer = currentViewer().address?.toLowerCase() ?? null;
onAgentAuth(() => {
  const now = currentViewer().address?.toLowerCase() ?? null;
  if (now !== viewer) { viewer = now; restart(); return; }
  if (agentReady()) refreshConversations(); else setConvos({ list: [], loaded: false, error: null });
});
onTalkingTo(restart);
/** The owner's conversations, newest first, kept up to date while something shows them. */
export function useConversations() {
  const snap = useSyncExternalStore(fn => { convoSubs.add(fn); return () => { convoSubs.delete(fn); }; }, () => convos);
  useEffect(() => { refreshConversations(); const t = window.setInterval(refreshConversations, 15_000); return () => window.clearInterval(t); }, []);
  return snap;
}
export async function renameConversation(id: string, title: string) {
  const r = await post("/chat/sessions/rename", { session: id, title });
  await refreshConversations();
  if (r.status !== 200) throw new Error(r.body.message || r.body.error || tr("改名失败", "Could not rename it"));
}
/** Delete a conversation with its files and workspace, and move to the next one. */
export async function deleteConversation(id: string) {
  const r = await post("/chat/sessions/delete", { session: id });
  if (r.status !== 200 && r.status !== 404) throw new Error(r.body.message || r.body.error || tr("删除失败", "Could not delete it"));
  await refreshConversations();
  if (current === id) {
    const next = convos.list.find(c => c.id !== id);
    if (next) switchSession(next.id); else newConversation();
  }
}

// ─────────────── files ───────────────

export const CHAT_UPLOAD_LIMIT = 12_000_000;
const BINARY = /\.(png|jpe?g|gif|webp|bmp|ico|heic|pdf|zip|gz|tgz|7z|rar|docx?|xlsx?|pptx?|key|numbers|pages|mp3|wav|m4a|mp4|mov|bin|exe|dmg|sqlite|db|parquet|onnx|pt)$/i;
/** Files as the agent service takes them: text as text, anything else with its bytes. */
async function encodeChatFiles(items: Dropped[]) {
  const total = items.reduce((n, i) => n + i.file.size, 0);
  if (total > CHAT_UPLOAD_LIMIT) throw new Error(tr(`一条消息最多附 12 MB（这次是 ${(total / 1e6).toFixed(1)} MB）`, `A message can carry up to 12 MB of files (this one is ${(total / 1e6).toFixed(1)} MB)`));
  return Promise.all(items.map(async ({ file, path }) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!BINARY.test(path) && !bytes.includes(0)) { try { return { path, text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) }; } catch { /* not text */ } }
    return { path, base64: base64(bytes) };
  }));
}

const fileUrls = new Map<string, Promise<string>>();
/**
 * A picture from a conversation's workspace, as a local address the page can show. It is fetched with the
 * owner's sign-in (a plain <img src> could not carry it); `version` tells one run's chart.png from the next one's.
 */
export function workspaceImage(session: string, path: string, version = ""): Promise<string> {
  const key = `${session}\n${path}\n${version}`;
  if (!fileUrls.has(key)) {
    fileUrls.set(key, (async () => {
      const res = await agentFetch(`/chat/files?session=${encodeURIComponent(session)}&path=${encodeURIComponent(path)}`);
      if (!res.ok) throw new Error(res.status === 404 ? tr("文件已不在了", "The file is gone") : tr(`读不到（${res.status}）`, `Could not load it (${res.status})`));
      const blob = await res.blob();
      if (!/^image\/(png|jpeg|gif|webp)$/.test(blob.type)) throw new Error(tr("不是图片", "Not a picture"));
      return URL.createObjectURL(blob);
    })().catch(e => { fileUrls.delete(key); throw e; }));
  }
  return fileUrls.get(key)!;
}
/** Save a file from a conversation's workspace. It is downloaded, never opened as a page of this site. */
export const saveWorkspaceFile = (session: string, path: string) => saveArtifact(`/chat/files?session=${encodeURIComponent(session)}&path=${encodeURIComponent(path)}`, path.split("/").pop() || "file");

const artifactUrls = new Map<string, Promise<string>>();
/** Fetch an order artifact image with the owner/customer Bearer token so `<img src>` can display it inline. */
export function artifactImage(url: string): Promise<string> {
  if (!artifactUrls.has(url)) {
    artifactUrls.set(url, (async () => {
      const res = await agentFetch(url);
      if (!res.ok) throw new Error(res.status === 404 ? tr("图纸文件已不在了", "The image is gone") : tr(`读取失败（${res.status}）`, `Could not load (${res.status})`));
      const raw = await res.blob();
      const mime = /^image\/(png|jpeg|gif|webp|svg\+xml)$/.test(raw.type) ? raw.type
        : /\.svg$/i.test(url) ? "image/svg+xml" : /\.png$/i.test(url) ? "image/png" : /\.jpe?g$/i.test(url) ? "image/jpeg" : /\.webp$/i.test(url) ? "image/webp" : "image/png";
      const blob = raw.type === mime ? raw : new Blob([await raw.arrayBuffer()], { type: mime });
      return URL.createObjectURL(blob);
    })().catch(e => { artifactUrls.delete(url); throw e; }));
  }
  return artifactUrls.get(url)!;
}
