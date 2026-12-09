// What the tools that run the site (agent/manage.mjs) bring back, as compact cards in the conversation.
// Like the rest of the chat, they are drawn from the tool's own result, not from what the model says.
import type { ReactNode } from "react";
import { assetLabel, clock, dateTime, statusLabel, unitLabel, type OrderStatus } from "../../shell/lib/ledger";
import type { LandRow, OrderRow, Standing, ToolView } from "../lib/chat";
import { pageHref, plotHref, showPlot } from "../../shell/lib/hooks";
import { count, getLang, pick, tr } from "../../shell/lib/i18n";
import { useProfile } from "../lib/profile";
import { NodeCommand } from "../../market/components/NodeCommand";
import { WorkspaceImage } from "./WorkspaceImage";
import { ASSET_COLOR } from "../../shell/components/ui";
import { FileTiles, WorkCard } from "../workbench/cards";

type View<K extends ToolView["kind"]> = Extract<ToolView, { kind: K }>;
const nameOf = (v: { name: string; nameEn: string }) => (getLang() === "en" ? v.nameEn || v.name : v.name);
const link = "font-semibold text-seal underline underline-offset-2";
const Line = ({ children }: { children: ReactNode }) => <div className="rise text-[12.5px] leading-relaxed text-ink-2">{children}</div>;
const Dot = ({ type }: { type?: string }) => <span className="size-2 shrink-0 rounded-full" style={{ background: ASSET_COLOR[type ?? ""] ?? "var(--color-mute)" }} />;
const Num = ({ label, value, accent }: { label: string; value: ReactNode; accent?: boolean }) => (
  <div className="min-w-0"><div className="truncate text-[11.5px] text-mute">{label}</div><div className={`num truncate text-[14px] font-bold ${accent ? "text-seal-deep" : "text-ink"}`}>{value}</div></div>
);

const STATUS: Record<string, [string, string, string]> = {
  "on sale": ["在售", "On sale", "text-ok"],
  paused: ["已下架", "Paused", "text-mute"],
  "in the ledger, but not served by this gateway": ["未接入网关", "Not on the gateway", "text-wait"],
};
const ShopStatus = ({ status }: { status: string }) => { const s = STATUS[status]; return <span className={`shrink-0 text-[11.5px] font-semibold ${s?.[2] ?? "text-mute"}`}>{s ? tr(s[0], s[1]) : status}</span>; };
const orderColor = (s: string) => (s === "Settled" ? "text-ok" : s === "Challenged" || s === "Slashed" ? "text-seal-deep" : s === "Refunded" || s === "Rejected" ? "text-mute" : "text-wait");

function Orders({ rows }: { rows: OrderRow[] }) {
  if (!rows.length) return <Line>{tr("没有符合的订单。", "No matching orders.")}</Line>;
  return (
    <div className="rise divide-y divide-dashed divide-line overflow-hidden rounded-lg border border-line bg-paper">
      {rows.map(o => (
        <a key={o.orderId} href={`#/order/${o.orderId}`} className="flex items-center gap-2 px-2.5 py-1.5 text-[12.5px] hover:bg-rule/60">
          <span className="num shrink-0 text-mute">#{o.orderId}</span>
          <Dot type={o.assetType} /><span className="min-w-0 flex-1 truncate">{nameOf(o)}</span>
          <span className="num shrink-0">{o.charged ?? o.amount}</span>
          <span className={`shrink-0 text-[11.5px] font-semibold ${orderColor(o.status)}`}>{statusLabel(o.status as OrderStatus)}</span>
        </a>
      ))}
    </div>
  );
}

// ledger_map is a page that no longer exists: old conversations still name it, and its address opens the world.
const PAGE_NAME: Record<string, [string, string]> = {
  market: ["市场", "the market"], town: ["办公室", "the office"], ledger_map: ["办公室", "the office"], live: ["实时", "the live page"], projection: ["投屏", "projection mode"], developers: ["开发者", "the developers page"], outside_agents: ["授权外部 Agent", "Authorize an agent"], authorize_wallet: ["授权外部 Agent", "Authorize an agent"],
  chat: ["对话", "the chat"], budget: ["预算", "the budget"], my_orders: ["我的订单", "your orders"], profile: ["名字和形象", "your agent's profile"],
  my_shop: ["我的上架", "your listings"], shop_orders: ["收到的订单", "orders on your listings"], new_listing: ["上架新能力", "the new listing page"], my_computer: ["我的电脑", "My computer"],
  listing: ["商品页", "the listing"], listing_buy: ["购买", "the buy page"], listing_orders: ["商品订单", "the listing's orders"], order: ["订单", "the order"], shop_listing: ["上架详情", "your listing"],
};
const NOT_SIGNED: Record<string, [string, string]> = { publish: ["没有上架", "It was not listed"], set_budget: ["预算没有改动", "The budget was not changed"], revoke_budget: ["授权没有撤销", "The budget was not revoked"], authorize_agent: ["外部 Agent 的授权没有改动", "The outside agent's budget was not changed"], revoke_agent: ["外部 Agent 的授权没有撤销", "The outside agent was not revoked"],
  land_buy: ["房间没有买", "The room was not bought"], land_build: ["房间里没有改动", "Nothing was put in or cleared"], land_offer: ["挂牌没有改动", "The offer was not changed"], land_give: ["房间没有送出", "The room was not given away"] };
function needLabel(need: string): string {
  if (need === "CNY balance / Alipay pre-auth funds" || need.endsWith("to pay with")) {
    return tr("待补充 RMB 预授权额度", "RMB pre-auth balance");
  }
  return need;
}

// ── the open world's land (agent/manage.mjs: look_at_land, buy_land, manage_land)
const standing = (s?: Standing | null) => (!s ? tr("空房间", "nothing in it") : s.kind === 1 ? tr(`${nameOf(s)} 的工位`, `${nameOf(s)}'s desk`) : tr(`「${nameOf(s)}」的店`, `the shop of “${nameOf(s)}”`));
const shortWallet = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** A plot by its coordinates: on the world's page the camera goes there, anywhere else the link opens the world at it. */
const PlotLink = ({ x, y }: { x: number; y: number }) => (
  <a className={`num ${link}`} href={plotHref(x, y)} title={tr("在办公室里看这间房间", "See this room in the office")} onClick={e => { e.preventDefault(); showPlot(x, y); }}>({x}, {y})</a>
);
function LandRows({ rows, owner }: { rows: (LandRow & { owner?: string; listPrice?: string })[]; owner?: boolean }) {
  return (
    <div className="divide-y divide-dashed divide-line overflow-hidden rounded-lg border border-line bg-paper">
      {rows.map(p => (
        <div key={`${p.x},${p.y}`} className="flex items-center gap-2 px-2.5 py-1.5 text-[12.5px]">
          <PlotLink x={p.x} y={p.y} />
          <span className="shrink-0 text-mute">{tr(`第 ${p.ring} 环`, `ring ${p.ring}`)}</span>
          <span className="min-w-0 flex-1 truncate">{owner && p.owner ? <span className="num text-mute">{shortWallet(p.owner)} · </span> : null}{standing(p.holds)}</span>
          {p.askingPrice
            ? <span className="shrink-0 font-semibold text-wait">{tr("要价 ", "asks ")}<span className="num">{p.askingPrice}</span></span>
            : <span className="shrink-0 text-mute">{tr("买入 ", "paid ")}<span className="num">{p.paid}</span></span>}
        </div>
      ))}
    </div>
  );
}
function Land({ view }: { view: View<"land"> }) {
  const first = view.prices[0], floor = view.prices[view.prices.length - 1], p = view.plot;
  const status = p && ({
    free: ["text-ok", tr("还没有主人", "Nobody holds it yet")], yours: ["text-seal-deep", tr("是你的", "Yours")],
    "for-sale": ["text-wait", tr("主人在卖", "Its owner is selling")], held: ["text-mute", tr("有主人，不卖", "Held, not for sale")],
  } as const)[p.status];
  return (
    <div className="rise space-y-2">
      <div className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border border-line bg-paper px-3 py-2 @md:grid-cols-4">
        <Num label={tr(`最贵 · 第 ${first.ring} 环`, `Dearest · ring ${first.ring}`)} value={first.price} />
        <Num label={floor.ring < view.maxRing ? tr(`最便宜 · 第 ${floor.ring} 环往外`, `Cheapest · ring ${floor.ring} and out`) : tr(`最便宜 · 第 ${floor.ring} 环`, `Cheapest · ring ${floor.ring}`)} value={floor.price} />
        <Num label={tr("可用余额 (RMB)", "Balance (RMB)")} value={view.balance} />
        <Num label={tr("你名下的房间", "Your rooms")} value={view.yours.length} accent={view.yours.length > 0} />
      </div>
      {p && status && (
        <div className="rounded-lg border border-line bg-paper px-3 py-2 text-[12.5px] text-ink-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <PlotLink x={p.x} y={p.y} /><span className="text-mute">{tr(`第 ${p.ring} 环`, `ring ${p.ring}`)}</span>
            <span className={`stamp ${status[0]}`}>{status[1]}</span>
          </div>
          <div className="mt-1">
            {p.status === "free"
              ? <>{tr("向物业买：¥", "From the building: ¥")}<span className="num font-semibold text-ink">{p.listPrice}</span></>
              : <>{standing(p.holds)}{p.owner && p.status !== "yours" ? <span className="text-mute"> · <span className="num">{shortWallet(p.owner)}</span></span> : null}{p.askingPrice ? <> · {tr("要价 ¥", "asks ¥")}<span className="num font-semibold text-ink">{p.askingPrice}</span></> : null}<span className="text-mute"> · {tr("这一环原价 ¥", "this ring costs ¥")}<span className="num">{p.listPrice}</span></span></>}
          </div>
        </div>
      )}
      {view.free && (
        <div className="rounded-lg border border-line bg-paper px-3 py-2 text-[12.5px] text-ink-2">
          <div>{tr(`第 ${view.free.ring} 环，每块 ¥`, `Ring ${view.free.ring}, ¥`)}<span className="num font-semibold text-ink">{view.free.price}</span>{tr("，还空着：", " a plot, still free:")}</div>
          <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1">{view.free.plots.map(f => <PlotLink key={`${f.x},${f.y}`} x={f.x} y={f.y} />)}{!view.free.plots.length && <span className="text-mute">{tr("没有了", "none left")}</span>}</div>
        </div>
      )}
      {view.yours.length > 0 && <div className="space-y-1"><div className="text-[11.5px] text-mute">{tr("你名下的房间", "Your rooms")}</div><LandRows rows={view.yours} /></div>}
      {view.forSale.length > 0 && <div className="space-y-1"><div className="text-[11.5px] text-mute">{tr("别的主人在卖", "Offered by other owners")}</div><LandRows rows={view.forSale} owner /></div>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-mute">
        <span>{tr(`整个办公室已有 ${view.held} 间房间有主人`, `${count(view.held, "room")} in the office ${view.held === 1 ? "has" : "have"} an owner`)}</span>
        <a className={link} href={pageHref("/world")}>{tr("到办公室里看", "See the office")}</a>
      </div>
    </div>
  );
}
function LandChanged({ view }: { view: View<"land-changed"> }) {
  const at = <PlotLink x={view.x} y={view.y} />, ring = <span className="text-mute">{tr(`（第 ${view.ring} 环）`, ` (ring ${view.ring})`)}</span>;
  switch (view.action) {
    case "bought": return <Line>{tr("已买下房间 ", "Bought room ")}{at}{ring}{tr("，花了 ¥", " for ¥")}<span className="num">{view.price}</span>{view.from ? <>{tr("，卖家 ", ", from ")}<span className="num">{shortWallet(view.from)}</span></> : tr("，向物业买的", ", from the building")}{tr("。房间里：", ". In it: ")}{standing(view.holds)}{tr("。", ".")}</Line>;
    case "built": return <Line>{at}{ring}{tr(" 上现在是", " now carries ")}{standing(view.holds)}{tr("。", ".")}</Line>;
    case "cleared": return <Line>{at}{ring}{tr(" 已清空，房间还是你的。", " is cleared. The room is still yours.")}</Line>;
    case "offered": return <Line>{at}{ring}{tr(" 已挂牌出售，要价 ¥", " is offered for ¥")}<span className="num">{view.askingPrice}</span>{tr("。", ".")}</Line>;
    case "withdrawn": return <Line>{at}{ring}{tr(" 不卖了，已撤下挂牌。", " is off the market.")}</Line>;
    case "given": return <Line>{at}{ring}{tr(" 已送给 ", " now belongs to ")}<span className="num">{view.to ? shortWallet(view.to) : ""}</span>{tr("。", ".")}</Line>;
    default: return <Line>{at}{ring}{tr(" 本来就是这样，没有改动。", " was already like that. Nothing changed.")}</Line>;
  }
}

function Outside({ view }: { view: View<"outside-agents"> }) {
  if (!view.agents.length) return <Line>{tr("还没有接入外部 Agent。让它读一遍开发者页里的 skill.md 就能接入。", "No outside agent is connected yet. One connects by reading the skill.md on the Developers page.")} <a className={link} href="#/dev">{tr("打开开发者页", "Open Developers")}</a></Line>;
  return (
    <div className="rise divide-y divide-dashed divide-line overflow-hidden rounded-lg border border-line bg-paper">
      {view.agents.map(a => (
        <a key={`${a.agentId}:${a.wallet}`} href={`#/dev/authorize/${a.wallet.toLowerCase()}`} className="block px-2.5 py-2 text-[12.5px] hover:bg-rule/60">
          <div className="flex items-center gap-2">
            <span className="num min-w-0 flex-1 truncate">{a.wallet.slice(0, 8)}…{a.wallet.slice(-6)}</span>
            <span className="shrink-0 text-mute">Agent #{a.agentId}</span>
            <span className={`shrink-0 text-[11.5px] font-semibold ${a.active ? "text-ok" : "text-mute"}`}>{a.active ? tr("授权生效中", "Active") : a.revoked ? tr("已撤销", "Revoked") : tr("已过期", "Expired")}</span>
          </div>
          <div className="mt-0.5 text-[11.5px] text-mute">{tr(`还能花 ¥${a.left}（今天 ¥${a.leftToday}），单笔 ≤ ¥${a.perOrderCap}`, `¥${a.left} left (¥${a.leftToday} today), ≤ ¥${a.perOrderCap} per order`)} · {tr(`备付金 ¥${a.balance}`, `balance ¥${a.balance}`)}</div>
          {a.active && a.needs.length > 0 && <div className="mt-0.5 text-[11.5px] font-semibold text-wait">{tr("还缺：", "Still needs: ")}{a.needs.map(needLabel).join(tr("、", ", "))}</div>}
        </a>
      ))}
    </div>
  );
}

function Node({ view }: { view: View<"node"> }) {
  const i = view.info;
  const status = view.status && ({
    ready: ["text-ok", tr("电脑在线，归你所有，可以上架了。", "Your computer is online and ready to sell.")],
    unknown: ["text-wait", tr("网关还没见过这个节点。先在那台电脑上运行下面的命令。", "The gateway has not seen this node yet. Run the command below on that computer first.")],
    "someone-else": ["text-seal-deep", tr("这个节点是为另一个账户工作的。用下面的命令重新启动它。", "This node works for another account. Restart it with the command below.")],
    offline: ["text-wait", tr("这个节点现在离线。用下面的命令重新启动它。", "This node is offline. Start it again with the command below.")],
    "no-model": ["text-wait", tr("节点在线，但没有带模型。用下面的命令重新启动。", "The node is online but offers no model. Restart it with the command below.")],
  } as const)[view.status];
  return (
    <div className="rise space-y-2 text-[12.5px] text-ink-2">
      {status && <div className={`font-semibold ${status[0]}`}>{status[1]}</div>}
      {i && <div className="text-mute">{i.isolation === "container" ? tr("容器隔离", "Container isolation") : tr("系统沙箱隔离", "OS-sandbox isolation")}{i.cpus ? ` · ${tr(`${i.cpus} 核`, count(i.cpus, "core"))}` : ""}{i.sellerModel ? ` · ${i.sellerModel}` : ""}</div>}
      {view.status !== "ready" && (
        <>
          {!view.status && <div>{tr("在要挂上来的电脑上，进入项目目录运行这条命令，再把它显示的节点 ID 发给我：", "On the computer you want to connect, run this in the project folder, then send me the node ID it prints:")}</div>}
          <NodeCommand owner={view.owner} needsModel={view.needsModel} />
          <div className="text-[11.5px] leading-snug text-mute">{view.needsModel && tr("把模型地址和名称换成那台电脑上实际在用的。", "Replace the model address and name with the ones that computer really uses. ")}{tr("命令里只有你的账户地址，那台电脑无需手动管理密钥。", "The command only holds your account ID. That computer needs no manual key management.")}</div>
        </>
      )}
    </div>
  );
}

/** Code the agent ran in its workspace: how it went, what it printed, and what it made. */
function CodeRun({ view }: { view: View<"code-run"> }) {
  const ok = view.exitCode === 0 && !view.timedOut;
  return (
    <div className="rise space-y-2 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11.5px] text-mute">
        <span className={`stamp ${ok ? "text-ok" : "text-seal-deep"}`}>{view.timedOut ? tr("超时停止", "Timed out") : ok ? tr("运行成功", "Ran fine") : tr(`退出码 ${view.exitCode}`, `Exit code ${view.exitCode}`)}</span>
        <span className="num">{view.language} · {view.seconds}s</span>
        <span>{view.sandbox === "computer" ? tr("在它的云端电脑上", "On its cloud computer") : view.sandbox === "container" ? tr("隔离容器 · 不联网", "Isolated container · offline") : tr("系统沙箱 · 不联网", "OS sandbox · offline")}</span>
      </div>
      <details className="rounded-lg border border-line bg-paper">
        <summary className="cursor-pointer px-2.5 py-1.5 text-[12px] font-semibold text-ink-2">{tr("看代码", "Show the code")}</summary>
        <pre className="num max-h-72 overflow-auto border-t border-line px-2.5 py-2 text-[11.5px] leading-relaxed text-ink">{view.code}</pre>
      </details>
      {view.stdout.trim() && <pre className="num max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-stage px-2.5 py-2 text-[11.5px] leading-relaxed text-cream">{view.stdout}</pre>}
      {view.stderr.trim() && <pre className="num max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-seal-deep/30 bg-seal/5 px-2.5 py-2 text-[11.5px] leading-relaxed text-seal-deep">{view.stderr}</pre>}
      <FileTiles session={view.session} files={view.files} version={`${view.ranAt ?? ""}`} />
    </div>
  );
}

/** A picture the agent looked at, and what it saw (when another model did the seeing). */
function ImageLook({ view }: { view: View<"image-look"> }) {
  return (
    <div className="rise flex items-start gap-2.5">
      <WorkspaceImage session={view.session} path={view.path} className="max-h-24 max-w-[120px]" />
      {view.answer && <p className="line-clamp-6 min-w-0 flex-1 whitespace-pre-wrap text-[12px] leading-relaxed text-ink-2">{view.answer}</p>}
    </div>
  );
}

function Draft({ view }: { view: View<"skill-draft"> }) {
  return (
    <div className="rise rounded-lg border border-line bg-paper px-3 py-2.5 text-[12.5px] text-ink-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13.5px] font-bold text-ink">{nameOf(view)}</span>
        <span className={`stamp ${view.ok ? "text-ok" : "text-seal-deep"}`}>{view.ok ? tr("可以上架", "Ready to list") : tr("还有问题", "Needs work")}</span>
      </div>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        <span className="stamp text-ink">SKILL.md</span>
        {view.references.map(n => <span key={n} className="stamp text-mute">references/{n}</span>)}
        {view.scripts.map(n => <span key={n} className="stamp text-skill">scripts/{n}</span>)}
      </div>
      <div className={`mt-2 font-semibold ${view.changedByAI ? "text-wait" : "text-ok"}`}>{view.changedByAI ? tr("AI 改动了内容，签名前请核对", "The AI changed the content. Check it before you sign.") : tr("内容没有被改动", "The content was not changed")}</div>
      {view.notes.length > 0 && <ul className="mt-1 space-y-0.5">{view.notes.map((n, i) => <li key={i} className="break-words">· {pick(n)}</li>)}</ul>}
      {view.problems.map((p, i) => <div key={i} className="mt-1 break-words text-seal-deep">· {p}</div>)}
    </div>
  );
}

/** The card for a site-management result, or null when there is nothing to show (or it is drawn elsewhere). */
export function SiteView({ view }: { view: ToolView }) {
  const me = useProfile();
  switch (view.kind) {
    case "listing-detail": {
      const l = view.listing;
      return (
        <div className="rise rounded-lg border border-line bg-paper px-3 py-2.5">
          <div className="flex items-start justify-between gap-3">
            <div className="flex min-w-0 items-center gap-1.5 text-[13.5px] font-bold"><Dot type={l.assetType} /><span className="min-w-0 break-words">{nameOf(l)}</span></div>
            <ShopStatus status={view.active ? "on sale" : "paused"} />
          </div>
          <div className="mt-1 text-[12px] leading-snug text-ink-2">{getLang() === "en" ? l.descriptionEn || l.description : l.description}</div>
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 @md:grid-cols-4">
            <Num label={tr(`每${unitLabel(l.unit)}`, `Per ${unitLabel(l.unit)}`)} value={l.price} />
            <Num label={tr("押金", "Stake")} value={l.stake} />
            <Num label={tr("信誉", "Reputation")} value={l.quality === null ? "—" : `${l.quality}%`} accent={l.caught > 0} />
            <Num label={tr("订单", "Orders")} value={view.orders} />
          </div>
          <a href={`#/listing/${encodeURIComponent(l.id)}`} className={`mt-2 inline-block text-[12px] ${link}`}>{tr("打开商品页", "Open the listing")}</a>
        </div>
      );
    }
    case "orders": return (
      <div className="space-y-1.5">
        <Orders rows={view.orders} />
        {view.total > view.orders.length && <a href={view.role === "seller" ? "#/sell/orders" : "#/agent/orders"} className={`inline-block text-[12px] ${link}`}>{tr(`看全部 ${view.total} 笔`, `See all ${view.total}`)}</a>}
      </div>
    );
    case "activity": return (
      <div className="rise space-y-2">
        <div className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border border-line bg-paper px-3 py-2 @md:grid-cols-4">
          <Num label={tr("在售", "Listings")} value={view.listings} /><Num label={tr("订单", "Orders")} value={view.orders} />
          <Num label={tr("已结算 (RMB)", "Settled (RMB)")} value={view.volume} /><Num label={tr("抓到作假", "Fraud caught")} value={view.caught} accent={view.caught > 0} />
        </div>
        {view.latest.length > 0 && <Orders rows={view.latest} />}
      </div>
    );
    case "shop": return (
      <div className="rise space-y-2">
        <div className="grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border border-line bg-paper px-3 py-2 @md:grid-cols-4">
          <Num label={tr("待提取收入", "Earnings to withdraw")} value={view.withdrawable} /><Num label={tr("账户余额", "Account balance")} value={view.balance} />
          <Num label={tr("在售", "On sale")} value={view.listings.filter(l => l.status === "on sale").length} /><Num label={tr("等你处理", "Waiting for you")} value={view.waiting} accent={view.waiting > 0} />
        </div>
        {view.listings.length > 0 ? (
          <div className="divide-y divide-dashed divide-line overflow-hidden rounded-lg border border-line bg-paper">
            {view.listings.slice(0, 8).map(l => (
              <a key={l.registryId} href={`#/sell/listings/${l.registryId}`} className="flex items-center gap-2 px-2.5 py-1.5 text-[12.5px] hover:bg-rule/60">
                <Dot type={l.assetType} /><span className="min-w-0 flex-1 truncate">{nameOf(l)}</span><span className="num shrink-0">{l.price}</span><ShopStatus status={l.status} />
              </a>
            ))}
          </div>
        ) : <Line>{tr("你还没有上架任何东西。", "You have nothing on sale yet.")}</Line>}
      </div>
    );
    case "budget": {
      const b = view.budget;
      return (
        <div className="rise rounded-lg border border-line bg-paper px-3 py-2.5">
          <span className={`stamp ${b.active ? "text-ok" : "text-mute"}`}>{b.active ? tr("授权生效中", "Budget active") : tr("没有生效的授权", "No active budget")}</span>
          <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 @md:grid-cols-4">
            <Num label={tr("总额", "Total")} value={b.totalLimit} /><Num label={tr("已花", "Spent")} value={b.spent} />
            <Num label={tr("单笔上限", "Per order")} value={b.perOrderCap} /><Num label={tr("每日上限", "Per day")} value={b.dailyLimit} />
          </div>
          {b.active && <div className="mt-2 text-[11.5px] text-mute">{b.categories.map(assetLabel).join(tr("、", ", "))} · {tr("有效期至", "until")} <span className="num">{dateTime(Date.parse(b.validUntil))}</span></div>}
        </div>
      );
    }
    case "listing-changed": return <Line><a className={link} href={`#/sell/listings/${view.registryId}`}>{nameOf(view)}</a>{tr("：¥", ": ¥")}<span className="num">{view.price}</span>{tr("，押金 ¥", ", stake ¥")}<span className="num">{view.stake}</span>{tr("，", ", ")}<ShopStatus status={view.status} /></Line>;
    case "outside-agents": return <Outside view={view} />;
    case "land": return <Land view={view} />;
    case "land-changed": return <LandChanged view={view} />;
    case "code-run": return <CodeRun view={view} />;
    case "image-look": return <ImageLook view={view} />;
    case "earnings": return <Line>{Number(view.amount) > 0 ? tr(`已从待提取台账结算 ¥${view.amount} RMB 到你的托管账户余额；如需打款至支付宝，请前往「卖家中心」发起支付宝提现。`, `Settled ¥${view.amount} RMB from pending earnings into your escrow ledger balance; to transfer to Alipay, withdraw from the Seller Center.`) : tr("现在没有可提取的收入。", "There are no earnings to withdraw.")}</Line>;
    case "unsigned": { const t = NOT_SIGNED[view.action]; const what = t ? tr(t[0], t[1]) : tr("没有任何改动", "Nothing changed"); return <Line>{view.expired ? tr(`${what}：等签名超时了。`, `${what}: the card timed out.`) : tr(`${what}：你没有签名。`, `${what}: you did not sign.`)}</Line>; }
    case "attachment": return <Line><span className="num">{view.path}</span> <span className="text-mute">{(view.bytes / 1024).toFixed(1)} KB</span></Line>;
    case "skill-draft": return <Draft view={view} />;
    case "node": return <Node view={view} />;
    case "demand-closed": return <Line>{tr(`需求单 #${view.demandId} 已撤下。`, `Demand #${view.demandId} is closed.`)}</Line>;
    case "profile": return <Line>{tr("我现在叫", "I am now called")} <b className="text-ink">{view.name}</b>{view.lookChanged ? tr("，形象也换好了。", ", and I have a new look.") : tr("。", ".")}</Line>;
    case "suggestion": return <Line>{view.accepted ? view.result ? pick(view.result) : tr("已办好。", "Done.") : tr("已忽略：", "Dismissed: ")}{!view.accepted && pick(view.title)}{view.orderId && <> <a className={link} href={`#/order/${view.orderId}`}>{tr("订单", "Order")} #{view.orderId}</a></>}</Line>;
    case "diary": return (
      <div className="rise text-[12.5px] text-ink-2">
        <div>{pick(view.now)} <span className="text-mute">· {tr(`认识 ${view.shops} 家店`, `knows ${count(view.shops, "shop")}`)}</span></div>
        <ul className="mt-1 space-y-0.5">{view.entries.map((e, i) => <li key={i} className="flex gap-2"><span className="num shrink-0 text-mute">{clock(e.at).slice(0, 5)}</span><span className="min-w-0 break-words">{tr(e.zh, e.en)}</span></li>)}</ul>
      </div>
    );
    case "opened": { const n = PAGE_NAME[view.page]; return <Line>{tr("已打开", "Opened")} <a className={link} href={`#${view.path}`}>{n ? tr(n[0], n[1]) : view.path}</a></Line>; }
    case "settings": return <Line>{[
      view.language && tr(`界面语言：${view.language === "en" ? "英文" : "中文"}`, `Language: ${view.language === "en" ? "English" : "Chinese"}`),
      view.offline_demo !== undefined && (view.offline_demo ? tr(`正在放录像，${me.name} 的操作仍同步至实时账本`, `Playing the recording. What ${me.name} does is still synced to the live ledger.`) : tr("已回到实时通道", "Back to live rail")),
    ].filter(Boolean).join(tr("；", "; "))}</Line>;
    default: return <WorkCard view={view} />; // the workspace's and the computer's tools (agent/workbench/cards.tsx)
  }
}
