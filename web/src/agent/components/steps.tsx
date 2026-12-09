// A step the agent took, as the chat's cards and the workbench's timeline both show it: its picture, the few words
// that say what it was about (a file's name, a command, an address), and where in the workbench it can be looked at.
import { assetLabel } from "../../shell/lib/ledger";
import { tr } from "../../shell/lib/i18n";
import type { ChatItem } from "../lib/chat";
import { openFile, showBrowser, showPreview, showTab, showTerminal } from "../workbench/store";

export type ToolItem = Extract<ChatItem, { kind: "tool" }>;

// ── tiny icon set (stroke icons, 16px)
const PATHS: Record<string, string> = {
  search_market: "M7 12.5a5.5 5.5 0 1 1 0-11 5.5 5.5 0 0 1 0 11Zm4-1.5 3.5 3.5",
  get_quote: "M2 2h6l6.5 6.5-5.5 5.5L2.5 7.5V2Zm3.2 3.2h.01",
  buy: "M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm0 3v7M10 6.2c-.4-.7-1.1-1-2-1-1.200 0-2 .6-2 1.500 0 2 4 1 4 3 0 .9-.8 1.5-2 1.5-.9 0-1.700-.4-2-1.100",
  request_audit: "M8 1.5 13.500 3.500v4c0 3.200-2.200 5.800-5.500 7-3.300-1.200-5.500-3.800-5.500-7v-4L8 1.500Zm-2.300 6.700 1.700 1.700 3-3.300",
  my_status: "M3 2h10v12H3V2Zm2.500 3.500h5M5.500 8h5M5.500 10.500h3",
  review_order: "M2.500 8.500 6 12l7.500-8",
  post_demand: "M2 6v4l2 .500L11 13V3L4 5.500 2 6Zm9-1c1.500.300 2.500 1.500 2.500 3s-1 2.700-2.500 3",
  publish_listing: "M2 6.500 3.500 2h9L14 6.500M2 6.500V14h12V6.500M2 6.500h12M6.500 14v-4h3v4",
  withdraw: "M2 4h12v9H2V4Zm0 3h12M8 8.500v3m-1.500-1.500L8 11.500 9.500 10",
  remember: "M4 1.500h8V14.500l-4-2.700-4 2.700V1.500Z",
  forget: "M4 1.500h8V14.500l-4-2.700-4 2.700V1.500Zm2 3.500 4 4m0-4-4 4",
  home: "M2 7.500 8 2l6 5.500V14H2V7.500Zm4.500 6.500v-4h3v4",
  clip: "M13 7.200 7.700 12.500a3.200 3.200 0 0 1-4.500-4.500l5.600-5.600a2.100 2.100 0 0 1 3 3L6.300 10.900a1 1 0 0 1-1.500-1.500L9.700 4.500",
  activity: "M1.500 8H4l2-4.500 3.500 9 2-4.500h3",
  budget: "M2 4.500h12M2 8h12M2 11.500h12M5 3v3M11 6.500v3M7 10v3",
  edit: "M3 13l.700-3L11 2.700l2.300 2.300L6 12.300 3 13Zm6.500-8.800 2.300 2.300",
  file: "M4 1.500h5l3.500 3.500v9.500H4v-13ZM9 1.500V5h3.500M6 8.500h4.500M6 11h4.500",
  chip: "M4.500 4.500h7v7h-7v-7ZM6.500 2v2.500M9.500 2v2.500M6.500 11.500V14M9.500 11.500V14M2 6.500h2.500M2 9.500h2.500M11.500 6.500H14M11.500 9.500H14",
  person: "M8 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm-5.500 6c.500-3 2.700-4.500 5.500-4.500s5 1.500 5.500 4.500",
  idea: "M8 1.500a4.500 4.500 0 0 0-2.500 8.200V11.500h5V9.700A4.500 4.500 0 0 0 8 1.500ZM6 14h4",
  book: "M2.500 2.500H7a1 1 0 0 1 1 1V14a1 1 0 0 0-1-1H2.500V2.500Zm11 0H9a1 1 0 0 0-1 1V14a1 1 0 0 1 1-1h4.500V2.500Z",
  open: "M6 3H3v10h10v-3M9 2.500h4.500V7M13.500 2.500 7.500 8.500",
  settings: "M8 10.200a2.200 2.200 0 1 0 0-4.400 2.200 2.200 0 0 0 0 4.400ZM8 1.500v2M8 12.500v2M1.500 8h2M12.500 8h2M3.400 3.400l1.400 1.400M11.200 11.200l1.400 1.400M12.600 3.400l-1.400 1.400M4.800 11.200l-1.400 1.400",
  help: "M8 14.500a6.500 6.500 0 1 0 0-13 6.500 6.500 0 0 0 0 13ZM6.200 6.200c.200-1 .900-1.600 1.900-1.600 1.100 0 1.800.700 1.800 1.600 0 1.400-1.900 1.500-1.900 2.800M8 11.300h.01",
  run_code: "M2 3h12v10H2V3Zm2.500 3 2 2-2 2M8.500 10.500h3",
  look_at_image: "M1.500 8S4 3.500 8 3.500 14.500 8 14.500 8 12 12.500 8 12.500 1.500 8 1.500 8Zm6.500 2a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
  land: "M2 11.500 8 8.500l6 3-6 3-6-3ZM8 8.500V2l4 1.500L8 5",
  folder: "M2 4h4.200l1.500 1.700H14V13H2V4Z",
  globe: "M8 14.500a6.500 6.500 0 1 0 0-13 6.500 6.500 0 0 0 0 13ZM1.500 8h13M8 1.500c1.800 1.800 2.700 4 2.700 6.500S9.800 12.700 8 14.500M8 1.500C6.200 3.300 5.300 5.500 5.300 8s.9 4.700 2.700 6.500",
  window: "M2 3h12v10H2V3Zm0 3h12M4 4.500h.01M6 4.500h.01",
  plan: "M2.500 4.200 3.700 5.400 6 3M2.500 8.700 3.700 9.900 6 7.500M8.500 4.500H14M8.500 9H14M3 13h.01M8.500 13.200H14",
  helper: "M5.500 7a2.500 2.500 0 1 0 0-5 2.500 2.500 0 0 0 0 5ZM1.500 13.500c.300-2.500 1.900-3.800 4-3.800M11 9.500v5M8.500 12h5M11.500 6.500a2 2 0 1 0-1.300-3.500",
  hand: "M5 8V3.200a1 1 0 0 1 2 0V7m0 0V2.500a1 1 0 0 1 2 0V7m0 0V3.300a1 1 0 0 1 2 0V8m0 0V5.500a1 1 0 0 1 2 0V10c0 2.500-1.700 4.500-4.300 4.500-2 0-3-.8-4-2.300L2.700 9.200a1 1 0 0 1 1.600-1.200L5 9",
};
/** Tools that share a picture with another. */
const SAME: Record<string, string> = {
  get_listing: "get_quote", ask_shop: "helper", list_orders: "my_status", get_order: "my_status", market_activity: "activity", my_shop: "publish_listing", set_budget: "budget", revoke_budget: "budget",
  manage_listing: "edit", handle_sale: "review_order", withdraw_earnings: "withdraw", read_attachment: "file", organize_skill: "file", compute_node: "chip", close_demand: "forget",
  update_profile: "person", answer_suggestion: "idea", town_diary: "book", open_page: "open", app_settings: "settings",
  look_at_land: "land", buy_land: "land", manage_land: "land",
  list_files: "folder", find_files: "folder", manage_files: "folder", search_files: "search_market", read_file: "file", show_files: "file", write_file: "edit", edit_file: "edit",
  run_command: "run_code", command_jobs: "my_status", show_preview: "window", update_plan: "plan", browser_ask_owner: "hand", Agent: "helper",
};
export const Icon = ({ name, className = "size-4" }: { name: string; className?: string }) => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
    <path d={PATHS[SAME[name] ?? (name.startsWith("browser_") ? "globe" : name)] ?? "M8 3v10M3 8h10"} />
  </svg>
);

const short = (s: unknown, n = 120) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
/** A few words on what a step is about, from what the agent passed to the tool. */
export function stepHint(item: ToolItem): string | null {
  const a = item.input;
  if (!a) return null;
  const n = item.name;
  if (n === "search_market") return [a.query, a.asset_type && assetLabel(a.asset_type), a.max_price != null && `≤ ${a.max_price}`].filter(Boolean).join(" · ") || tr("全部", "everything");
  if (n === "buy") return typeof a.input?.prompt === "string" ? a.input.prompt : a.listing_id;
  if (n === "run_code") return a.language ?? "python";
  if (n === "run_command") return short(a.command, 160);
  if (n === "search_files") return [a.pattern, a.path || a.glob].filter(Boolean).join(" · ");
  if (n === "find_files") return [a.pattern, a.path].filter(Boolean).join(" · ");
  if (n === "manage_files") return [a.action, a.path, a.to && `→ ${a.to}`].filter(Boolean).join(" ");
  if (n === "show_preview") return `:${a.port}${a.path && a.path !== "/" ? a.path : ""}`;
  if (n === "show_files") return Array.isArray(a.paths) ? a.paths.join(", ") : null;
  if (n === "update_plan") return Array.isArray(a.items) ? tr(`${a.items.filter((i: any) => i.status === "done").length}/${a.items.length} 项完成`, `${a.items.filter((i: any) => i.status === "done").length}/${a.items.length} done`) : null;
  if (n === "command_jobs") return [a.action, a.job].filter(Boolean).join(" ");
  if (n === "Agent") return short(a.description ?? a.prompt, 100);
  if (n.startsWith("browser_")) return short(a.url ?? a.element ?? a.text ?? a.target ?? a.key ?? a.reason ?? a.what ?? a.action ?? "", 120) || null;
  if (a.path) return String(a.path);
  if (a.listing_id) return a.listing_id;
  if (a.order_id) return `#${String(a.order_id).replace(/^#/, "")}`;
  if (a.file) return a.file;
  if (a.rule) return a.rule;
  if (a.description) return a.description;
  if (a.name) return a.name;
  return null;
}

/** Show what a step was about in the workbench; null when there is nothing there to show for it. */
export function stepOpen(session: string, item: ToolItem): (() => void) | null {
  const v = item.view, a = item.input ?? {};
  if (v) switch (v.kind) {
    case "file-read": return () => openFile(session, v.path, { line: v.from ?? null });
    case "file-change": return v.action === "delete" || v.folder ? () => showTab(session, "files") : () => openFile(session, v.path, { mode: v.action === "edit" || v.action === "overwrite" ? "diff" : "view", line: v.line ?? null });
    case "file-list": case "search": return () => showTab(session, "files");
    case "files": return v.files[0] ? () => openFile(session, v.files[0].path) : null;
    case "image-look": return () => openFile(session, v.path);
    case "command": case "jobs": case "code-run": return () => showTerminal(session, "agent");
    case "preview": return () => showPreview(session, v.port, v.path, v.title);
    case "browser": return v.image ? () => openFile(session, v.image!) : () => showBrowser(session);
    case "plan": return () => showTab(session, "overview");
    default: return null;
  }
  if (item.name.startsWith("browser_")) return () => showBrowser(session);
  if (item.name === "run_command" || item.name === "command_jobs") return () => showTerminal(session, "agent");
  if ((item.name === "read_file" || item.name === "write_file" || item.name === "edit_file") && typeof a.path === "string" && item.status === "done") return () => openFile(session, a.path);
  return null;
}
