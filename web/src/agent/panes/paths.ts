// Which of the site's pages open over the office's floor (all but the front page and the projection screen), and
// what each is called. Only the addresses: the pages themselves are in SitePage.tsx, which the office loads the
// first time one opens.
import { tr } from "../../shell/lib/i18n";
import type { ListingTab } from "../../market/pages/Listing";
import type { AgentTab } from "../pages/Agent";

export type SiteRoute =
  | { kind: "market"; id?: string; tab: ListingTab }
  | { kind: "order"; id: string }
  | { kind: "agent"; tab: AgentTab }
  | { kind: "sell"; tab: "listings" | "orders"; selected?: string }
  | { kind: "new-listing" }
  | { kind: "node" }
  | { kind: "live" }
  | { kind: "dev"; section?: string; sub?: string };

/** One of `allowed`, or the first of them: an unknown sub-page opens the page itself. */
const oneOf = <T extends string>(value: string | undefined, allowed: readonly T[]): T => allowed.find(a => a === value) ?? allowed[0];
/** A hand-edited address can hold a broken escape; that is an unknown listing, not a crash. */
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

/**
 * The page at this address, when it is one the office shows: the market and its listings, orders, the seller's
 * pages, My Agent, the live screen and the developers' pages. Null for the rest: the front page and the projection
 * screen, which stand alone (shell/lib/hooks.ts standsAlone), and addresses that lead nowhere.
 */
export function siteRoute(path: string): SiteRoute | null {
  const [, seg, param, sub] = path.split("/");
  if (seg === "order") return /^\d+$/.test(param ?? "") ? { kind: "order", id: param } : null;
  if (seg === "agent") return { kind: "agent", tab: oneOf<AgentTab>(param, ["chat", "budget", "orders", "profile"]) };
  if (seg === "sell" && param === "new") return { kind: "new-listing" };
  if (seg === "sell" && param === "node") return { kind: "node" };
  if (seg === "sell") return { kind: "sell", tab: oneOf(param, ["listings", "orders"] as const), selected: /^\d+$/.test(sub ?? "") ? sub : undefined };
  // the list and a listing are one page, so the list keeps its place while you look around
  if (seg === "market" || seg === "listing") return { kind: "market", id: seg === "listing" && param ? decode(param) : undefined, tab: oneOf<ListingTab>(sub, ["overview", "buy", "orders"]) };
  if (seg === "live") return param === "tv" ? null : { kind: "live" };
  if (seg === "dev") return { kind: "dev", section: param, sub };
  return null;
}

/** What a page is called, for the title of a window that shows it (or offers to open it in a tab). */
export function pageName(path: string): string {
  const r = siteRoute(path);
  if (r?.kind === "market") return !r.id ? tr("交易所", "Exchange") : r.tab === "buy" ? tr("下单", "Order it") : r.tab === "orders" ? tr("商品的订单", "Its orders") : tr("商品", "Listing");
  if (r?.kind === "order") return tr(`订单 #${r.id}`, `Order #${r.id}`);
  if (r?.kind === "agent") return { chat: tr("我的 Agent", "My Agent"), budget: tr("我的 Agent · 预授权额度卡", "My Agent · Pre-Auth Card"), orders: tr("我的 Agent · 订单", "My Agent · Orders"), profile: tr("我的 Agent · 名字和形象", "My Agent · Name and look") }[r.tab];
  if (r?.kind === "new-listing") return tr("上架新能力", "New listing");
  if (r?.kind === "node") return tr("我的电脑", "My computer");
  if (r?.kind === "sell") return r.tab === "orders" ? tr("卖家 · 收到的订单", "Sell · Orders") : tr("卖家", "Sell");
  if (r?.kind === "dev") return r.section === "authorize" ? tr("授权外部 Agent", "Authorize an agent") : tr("开发者", "Developers");
  if (r?.kind === "live") return tr("实时", "Live");
  const [, seg] = path.split("/");
  if (seg === "live") return tr("投屏", "Projection");
  if (seg === "world") return tr("办公室", "Office");
  return tr("首页", "The front page");
}

/**
 * Things worth asking the agent about the page that lies over the floor, offered above the message box under it.
 * They are sent as they are, so they read as complete requests ("this" is the page: the agent is told which one).
 */
export function asksFor(path: string): string[] {
  const [, page, param, tab] = path.split("/");
  if (page === "listing" && param) return [tr("这个靠谱吗？", "Can I trust this one?"), tr("帮我买一次这个", "Buy this once for me")];
  if (page === "order") return [tr("这一单怎么样了？", "How is this order going?")];
  if (page === "sell" && param === "new") return [tr("我该选哪种卖法？", "Which way of selling fits me?"), tr("我有技能文件，怎么上架？", "I have skill files. How do I list them?")];
  if (page === "sell" && param === "node") return [tr("我的电脑在线吗？", "Is my computer online?"), tr("这一页怎么用？", "How does this page work?")];
  if (page === "sell" && param === "listings" && tab) return [tr("这个卖得怎么样？", "How is this one selling?"), tr("把它下架", "Pause this one")];
  if (page === "sell") return [tr("店里有什么要我处理的？", "Does my shop need anything from me?"), tr("把收入提到我的账户", "Withdraw my earnings")];
  if (page === "agent" && param === "budget") return [tr("预算还剩多少？", "How much budget is left?"), tr("把每日上限改成 ¥10.00", "Set my daily cap to ¥10.00")];
  if (page === "agent" && param === "orders") return [tr("最近都买了什么？", "What have you bought lately?")];
  if (page === "agent" && param === "profile") return [tr("给你换个形象", "Give yourself a new look")];
  if (page === "live") return [tr("最近有人作假吗？", "Has anyone cheated lately?"), tr("市场最近怎么样？", "How is the market doing?")];
  if (page === "dev" && param?.startsWith("authorize")) return [tr("我接入了哪些外部 Agent？", "Which outside agents have I connected?"), tr("这一页怎么用？", "How does this page work?")];
  if (page === "dev") return [tr("怎么接入我自己的 Agent？", "How do I connect my own agent?"), tr("我接入了哪些外部 Agent？", "Which outside agents have I connected?")];
  return [tr("市场上有什么值得买的？", "What on the market is worth buying?"), tr("我的预算还剩多少？", "How much budget is left?")];
}

/** My Agent's chat tab: the conversation, with the workbench beside it. A window showing it is that conversation too. */
export function isAgentChat(path: string | null): boolean {
  const r = path ? siteRoute(path) : null;
  return r?.kind === "agent" && r.tab === "chat";
}
