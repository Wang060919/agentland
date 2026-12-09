// The owner's side, in two tabs: talk to the agent, and set what it may spend (what it bought is listed under the
// budget). Its name and look are a page of their own, opened from the account menu (#/agent/profile).
// It is about the agent you act as (the account menu picks it, shell/lib/account.tsx). Only the agent this site's
// agent service runs can chat, explore and change its look here; any other agent of yours shows its budgets and orders.
// Beside the chat sits the workbench (agent/workbench/): the agent's cloud computer with its files, terminal,
// browser and web preview. The owner opens and closes it; while it is closed the agent's status stands there instead.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ASSET_TYPES, CNY_ASSET, assetLabel, balanceOf, dateTime, formatAmount, getExchange, isZeroAccount, lname, parseAmount, read, timeAgo, type Address } from "../../shell/lib/ledger";
import { IS_ALIPAY } from "../../shell/lib/config";
import { budgetCreditAuthMessage } from "@trust/receipt.mjs";
import { claimAlipayBudgetCredit, fetchAlipayHealth, isDemoPersonaSession, useAlipaySession } from "../../shell/lib/alipay";
import { count, tr } from "../../shell/lib/i18n";
import { loadOrders } from "../../shell/lib/data";
import { pageHref, useAction, usePoll } from "../../shell/lib/hooks";
import { devSigner, signText, useIdentity, writeExchange } from "../../shell/lib/identity";
import { HOSTED_AGENT, useAccount } from "../../shell/lib/account";
import { loadOutside, sendRmb } from "../lib/external";
import { isRunHere, operatorOf, refreshHosted, useHosted, useTalkingTo } from "../lib/hosted";
import { Empty, Page, Pane, Panes, Tabs } from "../../shell/components/shell";
import { ASSET_COLOR, Amount, Button, Field, Hash, Meter, Notice, StatusSeal, inputCls } from "../../shell/components/ui";
import { AgentChat } from "../components/AgentChat";
import { ConversationList } from "../components/Conversations";
import { useChatStatus, useConversations, useCurrentSession } from "../lib/chat";
import { agentReady, isCustomer, ownerReady, useAgentAuth } from "../lib/agentAuth";
import { Workbench, useWorkbenchFollow } from "../workbench/Workbench";
import { closeBench, setPrefs, usePrefs } from "../workbench/store";
import { AgentProfileCard } from "../components/AgentProfileCard";
import { avatarSrc, useProfile } from "../lib/profile";
import { AlipayCheckoutModal } from "../../market/components/AlipayCheckoutModal";
import { claimAlipayCredits, useModelCredits } from "../lib/credits";

type Mandate = { operator: Address; settleAsset: Address; totalLimit: bigint; perOrderLimit: bigint; dailyLimit: bigint; spent: bigint; validUntil: bigint; allowedAssetTypes: number; revoked: boolean };

/** Two tabs are shown, Chat and Budget. "orders" is the budget page opened at what it bought; "profile" has no tab. */
export type AgentTab = "chat" | "budget" | "orders" | "profile";

/** The edge between the chat and the workbench: drag it to give either more room, double-click to put it back. */
function Divider({ width, onDrag, onDone }: { width: number; onDrag: (w: number) => void; onDone: (w: number | null) => void }) {
  const [dragging, setDragging] = useState(false);
  const at = (e: React.PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.closest(".panes")?.getBoundingClientRect();
    return box ? Math.min(0.74, Math.max(0.32, 1 - (e.clientX - box.left) / box.width)) : width;
  };
  return (
    <div role="separator" aria-orientation="vertical" aria-label={tr("拖动调整对话和工作台的宽度", "Drag to resize the chat and the workbench")} title={tr("拖动调整宽度，双击还原", "Drag to resize, double-click to reset")} data-dragging={dragging}
      onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); setDragging(true); }}
      onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) onDrag(at(e)); }}
      onPointerUp={e => { if (!e.currentTarget.hasPointerCapture(e.pointerId)) return; e.currentTarget.releasePointerCapture(e.pointerId); setDragging(false); onDone(at(e)); }}
      onPointerCancel={() => { setDragging(false); onDone(null); }}
      onDoubleClick={() => onDone(0.58)}
      className="absolute inset-y-0 -left-[11px] z-20 w-2 cursor-col-resize touch-none after:absolute after:inset-y-3 after:left-[3px] after:w-[2px] after:rounded-full after:bg-transparent after:transition-colors hover:after:bg-seal data-[dragging=true]:after:bg-seal stacked-hide" />
  );
}

export function AgentPage({ tab }: { tab: AgentTab }) {
  const chat = useChatStatus();
  const credits = useModelCredits();
  const identity = useIdentity();
  const alipaySession = useAlipaySession();
  const account = useAccount();
  const profile = useProfile();
  // the agent this page is about: the one you act as; with none of your own, the one this site runs (to look at)
  const agentId = account.current ?? HOSTED_AGENT;
  const AGENT = BigInt(agentId);
  const { tenants } = useHosted();
  const talking = useTalkingTo();
  // run by this site's agent service: Dotti, and with AGENT_TENANTS on every agent its owner enabled (docs/AGENT.md §10)
  const hosted = agentId === HOSTED_AGENT || isRunHere(agentId);
  const mine = account.mine(agentId);
  // yours, and the service would run it as soon as you sign a budget for its session key
  const canEnable = tenants && mine && !hosted;
  // the workbench: only the owner has one, and only where the agent has a workspace
  const session = useCurrentSession();
  const agentAuth = useAgentAuth(); // signing in or out changes who may see it
  const alipayHealth = usePoll(() => (IS_ALIPAY ? fetchAlipayHealth().catch(() => null) : Promise.resolve(null)), [], 60_000);
  const isMockAlipay = alipayHealth.data?.alipay?.mode === "mock";
  const effectiveAlipaySession = alipaySession && (!isDemoPersonaSession(alipaySession.userId) || isMockAlipay) ? alipaySession : null;
  const prefs = usePrefs();
  const hasWork = !!useConversations().workspace;
  const canBench = hosted && ownerReady() && hasWork;
  useWorkbenchFollow(session, { on: canBench && tab === "chat" });
  const benchOn = canBench && prefs.open;
  const [dragged, setDragged] = useState<number | null>(null);
  const benchWidth = Math.round((dragged ?? prefs.width) * 100);
  const name = hosted ? profile.name : `Agent #${agentId}`;
  // the session wallet: Dotti's the page knows; the service derives one for every other agent it can run.
  // An agent that is not run here spends through other wallets, listed under Budget.
  const key = usePoll(async () => (tenants && agentId !== HOSTED_AGENT ? operatorOf(agentId) : null), [tenants, agentId], 0);
  const agent = agentId === HOSTED_AGENT ? identity.agentAddress : (hosted || canEnable) ? key.data?.operator ?? null : null;
  const asset: Address = CNY_ASSET;

  const budget = usePoll(async () => {
    if (!agent) return null;
    const [m, [total, today]] = await Promise.all([
      read<Mandate>("getMandate", [AGENT, agent]),
      read<[bigint, bigint]>("remainingBudget", [AGENT, agent]),
    ]);
    return { m, total, today };
  }, [agent, agentId], 4000);
  const orders = usePoll(() => loadOrders(e => BigInt(e.args.buyerAgentId) === AGENT), [agentId], 5000);
  const pending = usePoll(async () => {
    if (!asset) return null;
    const [agentPending, ownerPending] = await Promise.all([
      agent ? read<bigint>("pendingWithdrawal", [agent, asset]) : Promise.resolve(0n),
      identity.address ? read<bigint>("pendingWithdrawal", [identity.address, asset]) : Promise.resolve(0n),
    ]);
    return { agentPending, ownerPending };
  }, [asset, agent, identity.address], 5000);
  // every budget this agent has handed out, wallet by wallet (an agent that is not run here spends through them)
  const budgets = usePoll(async () => (!hosted && mine && identity.address ? (await loadOutside(identity.address, null)).filter(r => r.agentId === agentId) : []), [hosted, mine, identity.address, agentId], 8000);

  // mandate form
  const [form, setForm] = useState({ total: "5", perOrder: "0.5", daily: "2", days: "7", types: (1 << ASSET_TYPES.length) - 1 });
  const m = budget.data?.m;
  useEffect(() => {
    if (asset && m && !isZeroAccount(m.operator)) {
      setForm({
        total: formatAmount(m.totalLimit, asset, false).replace(/,/g, ""),
        perOrder: formatAmount(m.perOrderLimit, asset, false).replace(/,/g, ""),
        daily: formatAmount(m.dailyLimit, asset, false).replace(/,/g, ""),
        days: String(Math.max(1, Math.round((Number(m.validUntil) - Date.now() / 1000) / 86400))),
        types: m.allowedAssetTypes,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m?.validUntil, m?.totalLimit, asset]);

  const funds = usePoll(async () => (agent ? balanceOf(agent) : null), [agent], 5000);
  const [topUp, setTopUp] = useState("5.00");
  const [alipayTopUpOpen, setAlipayTopUpOpen] = useState(false);
  const [creditsTopUpOpen, setCreditsTopUpOpen] = useState(false);
  const [creditsAmountYuan, setCreditsAmountYuan] = useState("1.00");
  const [alipayTopUpNote, setAlipayTopUpNote] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const creditTargetAccount = agentAuth.session?.address || identity.address || "";
  const creditsAmountFen = Math.max(10, Math.round((Number(creditsAmountYuan) || 1) * 100));
  const creditsCountEstimate = Math.max(1, Math.floor(creditsAmountFen / 10));
  // a budget signed for an agent that is not run here yet enables it: the service wakes it within seconds
  const { busy, msg, act, clear } = useAction(() => { budget.refresh(); pending.refresh(); orders.refresh(); funds.refresh(); refreshHosted(); window.setTimeout(refreshHosted, 3000); });
  // whoever is looking signs as themselves; the ledger accepts it only from the agent's owner
  const ownerWallet = identity.wallet;
  const sign = () => act("sign", tr("签名授权", "Sign mandate"), async () => {
    if (!agent || !ownerWallet) throw new Error(tr("账户或结算币种未就绪", "Account or settlement asset not ready"));
    const total = parseAmount(form.total || "0", asset);
    const perOrder = parseAmount(form.perOrder || "0", asset);
    const daily = parseAmount(form.daily || "0", asset);
    if (total < 0n || perOrder < 0n || daily < 0n) throw new Error(tr("额度不能为负数", "Limits cannot be negative"));
    const days = Number(form.days);
    if (!Number.isFinite(days) || days <= 0) throw new Error(tr("有效天数必须大于 0", "Valid days must be above 0"));
    const validUntil = BigInt(Math.floor(Date.now() / 1000) + Math.round(days * 86400));
    return writeExchange(ownerWallet, "setMandate", [AGENT, agent, asset, total, perOrder, daily, validUntil, form.types]);
  });
  const revoke = () => act("revoke", tr("撤销授权", "Revoke mandate"), () => writeExchange(ownerWallet!, "revokeMandate", [AGENT, agent]));
  // locally the page holds the session account's demo key too; on external mode only the agent service does
  // it pays for its orders out of its own account (the ledger takes the money from whoever places the order)
  const fund = () => act("fund", tr("充入额度卡余额", "Fund pre-auth card"), () => sendRmb(ownerWallet!, agent!, parseAmount(topUp, asset)));
  const withdraw = (who: "agent" | "owner") => act("withdraw", tr("提现", "Withdraw"), () => writeExchange(who === "agent" && identity.mode === "local" ? devSigner("agent") : identity.wallet!, "withdraw", [asset]));

  const active = m && !isZeroAccount(m.operator) && !m.revoked && Number(m.validUntil) > Date.now() / 1000;
  const rows = orders.data?.rows ?? [];
  const boughtAt = useRef<HTMLDivElement>(null);
  useEffect(() => { if (tab === "orders") boughtAt.current?.scrollIntoView({ block: "start" }); }, [tab, rows.length > 0]);

  // only the agent's owner, as the ledger says now, may sign or revoke its budget
  const notOwner = !identity.address || !mine;
  const ownerHint = !identity.address ? tr("先连接账户：只有 Agent 的主人能改授权", "Connect an account first: only the agent's owner can change the mandate")
    : account.error ? tr(`没能核对主人：${account.error}`, `Could not check the owner: ${account.error}`)
    : !account.ready ? tr("正在核对这个账户是不是主人…", "Checking whether this account is the owner…")
    : identity.mode === "local" ? tr(`这个演示身份不是 Agent #${agentId} 的主人。点左下角的身份，换成「主人」才能改授权`, `This demo role does not own Agent #${agentId}. Use the role button at the bottom left to switch to “Owner” to change the mandate`)
    : tr(`这个账户不是 Agent #${agentId} 的主人，不能改它的授权`, `This account does not own Agent #${agentId}, so it cannot change the mandate`);
  const status = active
    ? <span className="stamp text-ok">{tr("额度卡生效中", "Card active")}</span>
    : <span className="stamp text-mute">{tr("未开通或已冻结", "Inactive or frozen")}</span>;
  const meters = budget.data && (
    <div className="space-y-3.5">
      <Meter label={tr("总预算剩余", "Total budget left")} remaining={budget.data.total} total={m?.totalLimit ?? 0n} asset={asset} />
      <Meter label={tr("今日剩余", "Left today")} remaining={budget.data.today} total={m?.dailyLimit ?? 0n} asset={asset} />
    </div>
  );
  const row = (k: string, v: ReactNode) => <div className="flex justify-between gap-3 py-1"><span className="shrink-0 text-mute">{k}</span><span className="text-right">{v}</span></div>;
  const wallet = (
    <div className="text-[12.5px]">
      {row(tr("托管结算账户", "Escrow account"), <Hash value={agent ?? undefined} kind="address" />)}
      {row(tr("已花费", "Spent"), <Amount value={m?.spent ?? 0n} asset={asset} />)}
      {row(tr("有效期至", "Valid until"), <span className="num">{m && m.validUntil > 0n ? dateTime(Number(m.validUntil) * 1000) : "—"}</span>)}
    </div>
  );
  const orderRows = (list: typeof rows) => list.map(o => (
    <a key={String(o.id)} href={`#/order/${o.id}`} className="ledger-row grid grid-cols-[44px_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 px-4 py-3 text-[13.5px] @xl:grid-cols-[44px_minmax(0,1fr)_auto_130px]">
      <span className="num text-mute">#{String(o.id)}</span>
      <span className="flex min-w-0 items-center gap-2"><span className="size-2 shrink-0 rounded-full" style={{ background: ASSET_COLOR[o.listing?.assetType ?? ""] }} /><span className="truncate">{o.listing ? lname(o.listing) : tr(`商品 #${o.listingId}`, `Listing #${o.listingId}`)}</span><span className="shrink-0 text-[12px] text-mute">{timeAgo(o.createdTs)}</span></span>
      <span className="text-right">
        <Amount value={o.statusName === "Settled" && o.unitsUsed > 0 ? (o.amount * BigInt(o.unitsUsed)) / BigInt(o.units) : o.amount} asset={o.settleAsset} />
        {o.statusName === "Settled" && o.unitsUsed > 0 && o.unitsUsed < o.units && <span className="block text-[11px] text-mute">{tr(`托管 ${formatAmount(o.amount, o.settleAsset, false)}，退回未用`, `escrowed ${formatAmount(o.amount, o.settleAsset, false)}, unused refunded`)}</span>}
        {(o.statusName === "Rejected" || o.statusName === "Refunded" || o.statusName === "Slashed") && <span className="block text-[11px] text-mute">{tr("全额退回待提取", "Fully refunded, pending withdrawal")}</span>}
      </span>
      <span className="col-start-2 @xl:col-start-auto @xl:justify-self-end"><StatusSeal status={o.statusName} /></span>
    </a>
  ));

  // what it bought sits under its budget; the old Orders address opens the budget page there
  const showBudget = tab === "budget" || tab === "orders";
  const bought = (
    <div ref={boughtAt} className="max-w-3xl">
      <div className="mb-2 flex items-baseline justify-between gap-3">
        <h3 className="text-[13.5px] font-semibold">{tr(`${name} 买过的东西`, `What ${name} has bought`)}</h3>
        <span className="text-[12px] text-mute">{tr(`${rows.length} 笔`, count(rows.length, "order"))}</span>
      </div>
      {rows.length
        ? <div className="overflow-hidden rounded-lg border border-line">{orderRows(rows)}</div>
        : <p className="text-[12.5px] text-mute">{orders.error ? tr(`读取失败：${orders.error}`, `Failed to read: ${orders.error}`) : !orders.data ? tr("读取中…", "Loading…") : tr(`还没有订单。去市场让 ${name} 买一次。`, `No orders yet. Go to the market and let ${name} buy something.`)}</p>}
    </div>
  );

  return (
    <Page
      title={tr("我的 Agent", "My Agent")}
      tabs={<Tabs label={tr("我的 Agent", "My Agent")} items={[
        { href: "/agent", label: tr("对话", "Chat"), active: tab === "chat", dot: tab === "chat" || chat === "idle" ? null : chat === "waiting" ? "seal" : "wait" },
        { href: "/agent/budget", label: tr("预授权额度卡", "Pre-Auth Card"), active: showBudget },
      ]} />}
      notice={msg || alipayTopUpNote ? <div className="space-y-2">{alipayTopUpNote && <Notice tone={alipayTopUpNote.tone} onClose={() => setAlipayTopUpNote(null)}>{alipayTopUpNote.text}</Notice>}{msg && <Notice tone={msg.tone} onClose={clear}>{msg.text}</Notice>}</div> : undefined}
      actions={<div className="flex items-center gap-2">
        {account.agents.length > 1 && (
          <select value={agentId} onChange={e => account.choose(e.target.value)} aria-label={tr("当前 Agent", "Current agent")} className="num rounded-md border border-line bg-card px-2 py-1.5 text-[12.5px]">
            {account.agents.map(a => <option key={a} value={a}>Agent #{a}{a === HOSTED_AGENT ? tr("（本站运行）", " (run here)") : ""}</option>)}
          </select>
        )}
        <a href={pageHref("/world")} className="rounded-md border border-line px-3 py-1.5 text-[12.5px] font-semibold hover:border-ink">{tr("去办公室看它办事", "Watch it in the office")}</a>
      </div>}>
      {!mine && account.ready && (
        <div className="mb-3 rounded-lg border border-line bg-paper px-4 py-2.5 text-[12.5px] leading-relaxed text-ink-2">{identity.address
          ? tr(`这个账户名下没有 Agent，下面是本站运行的 Agent #${agentId}，只能看。可以在左下角的账户菜单里加入你的 Agent，或去「卖家 → 我的电脑」注册一个。`, `This account owns no agent, so below is Agent #${agentId}, the one this site runs, to look at only. Add one of yours in the account menu at the bottom left, or register one under Sell → My computer.`)
          : tr(`还没连接账户，下面是本站运行的 Agent #${agentId}，只能看。`, `No account is connected, so below is Agent #${agentId}, the one this site runs, to look at only.`)}</div>
      )}

      {/* On the other tabs the conversation is the one at the foot of the office's floor; draft and files are shared (agent/lib/chat.ts). */}
      {(tab === "chat" || tab === "profile") && canEnable && (
        <Panes cols="minmax(0, 1fr)">
          <Pane title={tab === "chat" ? tr("对话", "Chat") : tr("名字和形象", "Name and look")} bodyClass="p-5">
            <div className="max-w-2xl space-y-2 text-[13.5px] leading-relaxed text-ink-2">
              <p>{tr(`Agent #${agentId} 还没在本站开通。给它的会话钥匙签一张预算授权就开通：它会醒来，有自己的对话、云端电脑和工坊，开始在办公室里走动。总额可以填 0，只聊天不花钱。`, `Agent #${agentId} is not enabled on this site yet. Sign a budget mandate for its session key and it is: it wakes up with its own conversations, cloud computer and workshop, and starts moving about the office. The total can be 0, to only chat and spend nothing.`)}</p>
              <div className="flex flex-wrap gap-2 pt-1"><a href="#/agent/budget" className="rounded-md bg-seal px-3 py-1.5 text-[12.5px] font-semibold text-card hover:bg-seal-deep">{tr("去开通", "Enable it")}</a></div>
            </div>
          </Pane>
        </Panes>
      )}
      {(tab === "chat" || tab === "profile") && !hosted && !canEnable && (
        <Panes cols="minmax(0, 1fr)">
          <Pane title={tab === "chat" ? tr("对话", "Chat") : tr("名字和形象", "Name and look")} bodyClass="p-5">
            <div className="max-w-2xl space-y-2 text-[13.5px] leading-relaxed text-ink-2">
              <p>{tr(`Agent #${agentId} 不在本站的 Agent 服务里运行，所以这里没法跟它对话、给它换形象，它也不会在办公室里自己逛和提建议。本站的 Agent 服务现在只运行 Agent #${HOSTED_AGENT}。`, `Agent #${agentId} is not run by this site's agent service, so you cannot chat with it or change its look here, and it does not explore the office or make suggestions. This site's agent service runs Agent #${HOSTED_AGENT} only.`)}</p>
              <p>{tr("它的全部授权与交易记录照样算数：预算、订单、店铺都在办公室里和其他标签页里。外部 Agent（Claude Code、Codex 等）可以用它的身份下单。", "All of its authorizations and records still count: its budgets, orders and shops show in the office and on the other tabs. An outside agent (Claude Code, Codex and the like) can order under its identity.")}</p>
              <div className="flex flex-wrap gap-2 pt-1">
                <a href="#/agent/budget" className="rounded-md border border-ink px-3 py-1.5 text-[12.5px] font-semibold">{tr("看它的预算", "See its budgets")}</a>
                <a href="#/dev/authorize" className="rounded-md border border-line px-3 py-1.5 text-[12.5px] font-semibold hover:border-ink">{tr("授权外部 Agent", "Authorize an outside agent")}</a>
              </div>
            </div>
          </Pane>
        </Panes>
      )}

      {tab === "chat" && hosted && (
        <Panes cols={benchOn ? `minmax(340px, ${100 - benchWidth}fr) minmax(0, ${benchWidth}fr)` : "minmax(0, 1fr) 300px"}>
          {/* the conversations down the side, like any chat app; folded into a menu where they do not fit */}
          <div className="pane pane-fill @container flex min-h-0 overflow-hidden rounded-xl border border-line bg-card">
            <ConversationList className="hidden w-[230px] shrink-0 border-r border-line bg-paper/50 @[760px]:flex" />
            <AgentChat key={talking} className="min-w-0 flex-1 !rounded-none !border-0" menu="narrow" bench={canBench}
              onEvent={(e, replay) => { if (!replay && (e.type === "turn_end" || (e.type === "tool" && e.status === "done"))) { budget.refresh(); orders.refresh(); pending.refresh(); credits.refresh(); } }} />
          </div>
          {benchOn ? (
            <div className="pane relative flex min-h-0 min-w-0 stacked-tall">
              <Divider width={prefs.width} onDrag={setDragged} onDone={w => { setDragged(null); if (w !== null) setPrefs({ width: w }); }} />
              <Workbench key={talking} session={session} className="min-w-0 flex-1" onClose={() => closeBench(session)} top={
                <div className="rounded-lg border border-line bg-paper px-3 py-2.5">
                  <div className="flex items-center gap-3">
                    <img src={avatarSrc(profile)} alt="" className={`size-10 shrink-0 rounded-lg bg-rule object-contain p-0.5 ${profile.avatar ? "" : "[image-rendering:pixelated]"}`} />
                    <div className="min-w-0 flex-1">
                      <div className="pixel truncate text-[16px] leading-none">{name}</div>
                      <div className="mt-1 text-[11.5px] text-mute">{IS_ALIPAY ? tr(`支付宝智能体 #${agentId}`, `Alipay Agent #${agentId}`) : tr(`智能体 #${agentId}`, `Agent #${agentId}`)}</div>
                    </div>
                    {status}
                  </div>
                  <div className="mt-3">{meters}</div>
                  <div className="mt-2 border-t border-dashed border-line pt-1.5">{wallet}</div>
                  <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-[11.5px] text-mute">
                    <span>{credits.data ? tr(`模型积分 ${credits.data.balance} / ${credits.data.opening}（只付它思考）`, `Model credits ${credits.data.balance} / ${credits.data.opening} (for thinking only)`) : tr("买东西走支付预算，思考走模型积分", "Purchases use the spending budget; thinking uses model credits")}</span>
                    <a href="#/agent/budget" className="font-semibold text-seal underline underline-offset-2">{tr("调整预算", "Change the budget")}</a>
                  </div>
                </div>
              } />
            </div>
          ) : (
            <Pane footer={<a href="#/agent/budget" className="text-[13px] font-semibold text-seal underline underline-offset-2">{tr("调整预算", "Change the budget")}</a>}>
              <div className="flex items-center gap-3">
                <img src={avatarSrc(profile)} alt="" className={`size-14 shrink-0 rounded-lg bg-rule object-contain p-1 ${profile.avatar ? "" : "[image-rendering:pixelated]"}`} />
                <div className="min-w-0">
                  <div className="pixel truncate text-[19px] leading-none">{name}</div>
                  <div className="mt-1 text-[12px] text-mute">{IS_ALIPAY ? tr(`支付宝智能体 #${agentId}`, `Alipay Agent #${agentId}`) : tr(`智能体 #${agentId}`, `Agent #${agentId}`)}</div>
                </div>
              </div>
              <div className="mt-3">{status}</div>
              <div className="mt-4">{meters}</div>
              <div className="mt-3 border-t border-dashed border-line pt-2">{wallet}</div>
              <p className="mt-3 text-[12px] leading-relaxed text-mute">{tr("Agent 在你签发的预授权额度卡内消费，不会接触主人的登录凭证。每一笔订单都要经过风控额度校验。", "The agent orders within your pre-auth card and never accesses your credentials. Every order is checked against your budget limits.")}</p>
              <p className="mt-2 text-[12px] leading-relaxed text-mute">{credits.data ? tr(`模型积分 ${credits.data.balance} / ${credits.data.opening}。只付它思考，不付商品。用完需要再购买。`, `Model credits ${credits.data.balance} / ${credits.data.opening}. These pay for it to think, not for the goods. More have to be bought when they run out.`) : tr("模型积分和上面的预算是两笔账。积分只付它思考，买东西仍走支付预算。", "Model credits are a second balance, separate from the budget above. Credits pay for it to think. Purchases still come out of the spending budget.")}</p>
              {canBench && (
                <button type="button" onClick={() => setPrefs({ open: true })} className="mt-3 w-full rounded-lg border border-line bg-paper px-3 py-2 text-left text-[12px] leading-relaxed text-ink-2 hover:border-ink">
                  <b className="text-ink">{tr("打开工作台 →", "Open the workbench →")}</b><br />{tr("它的云端电脑：文件、终端、浏览器和网页预览，文档、表格、幻灯片和图片都在那里打开。", "Its cloud computer: files, terminal, browser and web preview. Documents, spreadsheets, slides and pictures open there.")}
                </button>
              )}
            </Pane>
          )}
        </Panes>
      )}

      {showBudget && !hosted && !canEnable && (
        <Panes cols="minmax(0, 1fr)">
          <Pane title={tr(`Agent #${agentId} 发出的预算`, `Budgets Agent #${agentId} has handed out`)} bodyClass="@container p-5"
            footer={<div className="flex items-center justify-end gap-3"><span className="min-w-0 flex-1 text-[12px] text-mute">{tr("预算按账户分开：每个替它下单的账户各有一份，由主人签名。", "Budgets are per account: every account that orders for it has its own, signed by the owner.")}</span><a href="#/dev/authorize" className="rounded-md border border-ink px-3 py-1.5 text-[12.5px] font-semibold">{tr("给一个账户签预算", "Sign a budget for an account")}</a></div>}>
            {!mine ? <Empty>{ownerHint}</Empty>
              : budgets.data?.length ? (
                <div className="max-w-3xl space-y-2">
                  {budgets.data.map(b => (
                    <a key={b.wallet} href={`#/dev/authorize/${b.wallet.toLowerCase()}`} className="block rounded-lg border border-line px-4 py-3 hover:border-ink-2">
                      <div className="flex items-center justify-between gap-3 text-[13px]"><Hash value={b.wallet} kind="address" />{b.active ? <span className="stamp text-ok">{tr("生效中", "Active")}</span> : <span className="stamp text-mute">{b.mandate.revoked ? tr("已撤销", "Revoked") : tr("已过期", "Expired")}</span>}</div>
                      <div className="mt-2"><Meter label={tr("还能花", "Left to spend")} remaining={b.left} total={b.mandate.totalLimit} asset={b.mandate.settleAsset} /></div>
                    </a>
                  ))}
                </div>
              ) : <Empty>{budgets.error ? tr(`读取失败：${budgets.error}`, `Failed to read: ${budgets.error}`) : !budgets.data ? tr("读取中…", "Loading…") : tr("还没有给任何账户签过预算。", "No account has a budget from it yet.")}</Empty>}
            <div className="mt-6 border-t border-dashed border-line pt-5">{bought}</div>
          </Pane>
        </Panes>
      )}

      {showBudget && (hosted || canEnable) && (
        <>
        <Panes cols="minmax(0, 1fr) 340px">
          <Pane title={canEnable ? tr("开通：支付宝智能体预授权额度卡", "Enable: Alipay Agent Pre-Auth Card") : tr("支付宝智能体预授权额度卡", "Alipay Agent Pre-Auth Card")} bodyClass="@container space-y-6 p-5" footer={
            <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
              <span className="min-w-0 flex-1 basis-60 text-[12px] text-mute">{notOwner ? ownerHint : tr("主人确认后生效，超出任一风控上限即自动拦截，可一键冻结", "Takes effect after owner confirmation; orders exceeding any limit are blocked and can be frozen in one click")}</span>
              <Button tone="danger" onClick={revoke} busy={busy === "revoke"} disabled={busy !== null || !active || notOwner}>{tr("一键冻结", "Freeze Card")}</Button>
              <Button tone="ink" onClick={sign} busy={busy === "sign"} disabled={busy !== null || notOwner}>{tr("保存并签发额度卡", "Save & Authorize Card")}</Button>
            </div>
          }>
            {IS_ALIPAY && (
              <div className="max-w-2xl overflow-hidden rounded-2xl border-2 border-ink bg-card shadow-[4px_4px_0_rgba(28,25,17,0.85)]">
                <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--color-alipay)] px-4 py-3 text-white">
                  <div>
                    <div className="text-[11px] font-bold tracking-wider text-white/80">{tr("PAYATHON 2026 · 支付宝智能体预授权", "PAYATHON 2026 · ALIPAY AGENT PRE-AUTH")}</div>
                    <div className="text-[16px] font-extrabold">{tr("支付宝智能体预授权额度卡", "Alipay Agent Pre-Auth Credit Card")}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-white/15 px-2.5 py-0.5 text-[11px] font-bold">
                      {effectiveAlipaySession?.verified && effectiveAlipaySession?.creditScore !== undefined
                        ? tr("实名认证 · 信用护盾", "Verified · Credit Shield")
                        : effectiveAlipaySession?.verified
                          ? tr("支付宝实名认证", "Alipay Verified")
                          : effectiveAlipaySession
                            ? tr("支付宝 OAuth 已登录", "Alipay OAuth signed in")
                            : tr("未登录支付宝 OAuth", "Alipay OAuth not signed in")}
                    </span>
                    <button
                      type="button"
                      disabled={busy !== null || notOwner || !active}
                      onClick={revoke}
                      className="rounded-md border border-white/50 bg-black/20 px-2.5 py-1 text-[11.5px] font-bold text-white hover:bg-seal-deep disabled:opacity-45"
                    >
                      {active ? tr("一键冻结开关", "Freeze Switch") : tr("已冻结", "Frozen")}
                    </button>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 bg-paper p-4 sm:grid-cols-4">
                  <div>
                    <div className="text-[11px] text-mute">{tr("预授权总额", "Total Limit")}</div>
                    <div className="num mt-0.5 text-[18px] font-extrabold text-ink">¥{form.total || "0.00"}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-mute">{tr("单笔免密上限", "Per-Order Auto")}</div>
                    <div className="num mt-0.5 text-[18px] font-extrabold text-ink">¥{form.perOrder || "0.00"}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-mute">{tr("每日限额", "Daily Cap")}</div>
                    <div className="num mt-0.5 text-[18px] font-extrabold text-ink">¥{form.daily || "0.00"}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-mute">{tr("品类锁", "Category Lock")}</div>
                    <div className="num mt-0.5 text-[15px] font-bold text-[var(--color-alipay)]">
                      {ASSET_TYPES.filter((_, i) => (form.types & (1 << i)) !== 0).length} / {ASSET_TYPES.length} {tr("品类", "types")}
                    </div>
                  </div>
                </div>
                {effectiveAlipaySession && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-line bg-card px-4 py-2 text-[11.5px] text-mute">
                    <span>{tr("绑定支付宝身份：", "Linked Alipay account: ")}<b className="text-ink">{effectiveAlipaySession.alipayAccount}</b></span>
                    {effectiveAlipaySession.creditScore !== undefined && <span className="num">{tr("信用分", "Credit")} {effectiveAlipaySession.creditScore}</span>}
                  </div>
                )}
              </div>
            )}
            {canEnable && (
              <div className="max-w-xl rounded-lg border border-seal/40 bg-seal/10 px-4 py-3 text-[13px] leading-relaxed text-ink-2">
                <b className="text-ink">{tr("签了就开通。", "Signing enables it.")}</b>{" "}{tr(`本站的 Agent 服务用右边这把会话钥匙让 Agent #${agentId} 醒来：它有自己的对话、云端电脑和工坊，开始在办公室里走动。总额可以先填 0，只聊天不花钱；以后随时改，撤销授权它就停下。`, `This site's agent service wakes Agent #${agentId} with the session key on the right: it gets its own conversations, cloud computer and workshop, and starts moving about the office. The total can start at 0, to only chat and spend nothing; change it any time, and revoking it stops the agent.`)}
              </div>
            )}
            <p className="max-w-xl text-[13.5px] leading-relaxed text-ink-2">{IS_ALIPAY ? tr("智能体只能在以下支付宝预授权规则内免密下单，超出任一上限即自动阻断并提醒主人确认。", "Your agent can only spend autonomously within these Alipay pre-auth bounds. Any excess is blocked until you approve.") : tr("Agent 只能在这些上限内花钱。超出任何一项，系统直接拦截它的订单。", "Your agent can only spend within these limits. The system rejects any order that goes over one of them.")}</p>
            <div className="grid max-w-2xl grid-cols-1 gap-4 @md:grid-cols-2">
              <Field label={tr("总额（¥ RMB）", "Total (¥ RMB)")}><input className={`${inputCls} num`} inputMode="decimal" value={form.total} onChange={e => setForm({ ...form, total: e.target.value })} /></Field>
              <Field label={tr("单笔免密上限（¥ RMB）", "Per-order auto-pay cap (¥ RMB)")}><input className={`${inputCls} num`} inputMode="decimal" value={form.perOrder} onChange={e => setForm({ ...form, perOrder: e.target.value })} /></Field>
              <Field label={tr("每日限额（¥ RMB）", "Daily cap (¥ RMB)")}><input className={`${inputCls} num`} inputMode="decimal" value={form.daily} onChange={e => setForm({ ...form, daily: e.target.value })} /></Field>
              <Field label={tr("有效天数", "Valid for (days)")}><input className={`${inputCls} num`} inputMode="numeric" value={form.days} onChange={e => setForm({ ...form, days: e.target.value })} /></Field>
            </div>
            <div>
              <div className="mb-1.5 text-[12.5px] font-semibold text-ink-2">{IS_ALIPAY ? tr("品类锁（允许购买的品类）", "Category lock (allowed categories)") : tr("允许购买的品类", "Categories the agent may buy")}</div>
              <div className="flex flex-wrap gap-2" role="group" aria-label={tr("允许购买的品类", "Categories the agent may buy")}>
                {ASSET_TYPES.map((t, i) => {
                  const on = (form.types & (1 << i)) !== 0;
                  return (
                    <button key={t} type="button" aria-pressed={on} onClick={() => setForm({ ...form, types: form.types ^ (1 << i) })} className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[13px] ${on ? "border-ink bg-ink text-card" : "border-line text-mute"}`}>
                      <span className="size-2 rounded-full" style={{ background: ASSET_COLOR[t], opacity: on ? 1 : 0.4 }} />{assetLabel(t)}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="border-t border-dashed border-line pt-5">{bought}</div>
          </Pane>
          <Pane title={IS_ALIPAY ? tr("当前额度与支付宝充值", "Current Limits & Funding") : tr("当前额度", "Current limits")} aside={status}>
            {meters}
            <div className="mt-4 border-t border-dashed border-line pt-2">{wallet}</div>
            <div className="mt-3 border-t border-dashed border-line pt-3">
              <div className="flex items-baseline justify-between gap-3 text-[13px]"><span className="font-semibold">{tr("额度卡可用备付金", "Card available funds")}</span><Amount value={funds.data ?? 0n} asset={asset} className="font-semibold" /></div>
              <p className="mt-1 text-[12px] leading-relaxed text-mute">{tr("通过支付宝收银台或扫码为智能体预授权额度卡补充 RMB 资金；充入后由智能体在预授权限额内托管消费，单笔订单未用部分按结算规则退回托管台账。", "Fund your agent's pre-auth card in RMB via Alipay Checkout or QR code; once funded, the agent spends from escrow within your pre-auth limits, and unused amounts from individual orders return to the escrow ledger per settlement rules.")}</p>
              <div className="mt-2 flex gap-2">
                <input className={`${inputCls} num min-w-0 flex-1`} inputMode="decimal" value={topUp} onChange={e => setTopUp(e.target.value)} aria-label={tr("充值金额（¥）", "Top-up amount (¥)")} />
                {IS_ALIPAY ? (
                  <button
                    type="button"
                    disabled={busy !== null || notOwner || !agent || !asset || !(Number(topUp) > 0)}
                    title={notOwner ? ownerHint : undefined}
                    onClick={() => setAlipayTopUpOpen(true)}
                    className="shrink-0 rounded-md bg-[var(--color-alipay)] px-3 py-2 text-[13px] font-bold text-white hover:opacity-95 disabled:opacity-45"
                  >
                    {tr("支付宝充值", "Alipay Top-Up")}
                  </button>
                ) : (
                  <Button tone="ghost" onClick={fund} busy={busy === "fund"} disabled={busy !== null || notOwner || !agent || !asset || !(Number(topUp) > 0)}>{tr("转入", "Send")}</Button>
                )}
              </div>
              {IS_ALIPAY && isMockAlipay && !notOwner && agent && asset && (
                <button type="button" onClick={fund} disabled={busy !== null || !(Number(topUp) > 0)} className="mt-1.5 text-[11.5px] text-mute underline underline-offset-2 hover:text-ink disabled:opacity-40">
                  {busy === "fund" ? tr("同步中…", "Syncing…") : tr("本地演示快捷充入额度", "Quick local demo top-up")}
                </button>
              )}
            </div>
            <div className="mt-3 space-y-2 text-[12px] leading-relaxed text-mute">
              <p>{credits.data ? tr(`模型积分 ${credits.data.balance} / ${credits.data.opening}，和这笔预算无关。`, `Model credits ${credits.data.balance} / ${credits.data.opening}, separate from this budget.`) : tr("模型积分不在这笔预算里。它只限制模型还能想多少轮。", "Model credits are not part of this budget. They only limit how many more turns the model can think.")}</p>
              {IS_ALIPAY && agentReady() && !isCustomer() && Boolean(creditTargetAccount) && (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    className={`${inputCls} num !w-20 !py-1 !text-[12px]`}
                    inputMode="decimal"
                    value={creditsAmountYuan}
                    onChange={e => setCreditsAmountYuan(e.target.value)}
                    aria-label={tr("模型积分充值金额（¥）", "Credits top-up amount (RMB)")}
                  />
                  <button
                    type="button"
                    onClick={() => setCreditsTopUpOpen(true)}
                    className="rounded-md border border-[var(--color-alipay)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--color-alipay)] hover:bg-[var(--color-alipay)]/5"
                  >
                    {tr(`支付宝充值积分 (+${creditsCountEstimate})`, `Top up credits (+${creditsCountEstimate})`)}
                  </button>
                </div>
              )}
            </div>
            <div className="mt-4 border-t border-dashed border-line pt-4">
              <div className="flex items-baseline justify-between gap-3 text-[13px]"><span className="font-semibold">{tr("待领取的原路退款 / 赔付", "Refunds & payouts to claim")}</span><Amount value={pending.data?.agentPending ?? 0n} asset={asset} className="font-semibold" /></div>
              <p className="mt-1 text-[12px] leading-relaxed text-mute">{tr("来自拒单、超时、按量没用完，以及挑战成立的退款和赔付", "From rejected or timed-out orders, unused units, and challenges you won")}</p>
              {identity.mode === "local" && agentId === HOSTED_AGENT
                ? <Button tone="ghost" className="mt-2.5 w-full" disabled={busy !== null || !pending.data?.agentPending} busy={busy === "withdraw"} onClick={() => withdraw("agent")}>{tr("领回额度卡余额", "Collect to card balance")}</Button>
                : <p className="mt-2.5 text-[12px] leading-relaxed text-mute">{tr("该账户由 Agent 服务托管管理，当前页面暂不支持手动领回：请在对话里让 Agent 自动领回退款。", "Only the agent service manages this escrow account, so this page cannot collect it directly: ask the agent in chat.")}</p>}
            </div>
          </Pane>
        </Panes>
        <AlipayCheckoutModal
          open={alipayTopUpOpen}
          onClose={() => setAlipayTopUpOpen(false)}
          title={tr("支付宝预授权额度卡充值", "Alipay Pre-Auth Card Funding")}
          subtitle={tr(`为 Agent #${agentId} 补充人民币消费额度`, `Fund RMB spending limit for Agent #${agentId}`)}
          request={alipayTopUpOpen ? {
            kind: "budget",
            amountFen: Math.max(1, Math.round((Number(topUp) || 0) * 100)),
            subject: tr(`Agent #${agentId} 预授权额度卡充值`, `Agent #${agentId} Pre-Auth Card Top-Up`),
            meta: { agentId, operator: agent },
            channel: "auto",
          } : null}
          onPaid={async s => {
            const paidFen = s.paidFen || Math.round((Number(topUp) || 0) * 100);
            const yuan = (paidFen / 100).toFixed(2);
            const tradeRef = s.tradeNo || s.outTradeNo;
            if (!ownerWallet || !asset || !agent || notOwner) {
              const reason = notOwner
                ? tr("当前身份不是该 Agent 的主人，无法划转额度", "Current identity does not own this agent; cannot fund pre-auth card")
                : tr("账户或结算配置未就绪，无法划转额度", "Account or settlement config not ready; cannot fund pre-auth card");
              const errText = tr(
                `支付宝已付款（¥${yuan} · ${tradeRef}），但额度卡入账失败：${reason}`,
                `Alipay payment received (¥${yuan} · ${tradeRef}), but pre-auth card funding failed: ${reason}`,
              );
              setAlipayTopUpNote({ tone: "error", text: errText });
              throw new Error(errText);
            }
            try {
              const ledgerId = await getExchange();
              const signature = await signText(ownerWallet, budgetCreditAuthMessage(ledgerId, s.outTradeNo, agent));
              try {
                await claimAlipayBudgetCredit({
                  outTradeNo: s.outTradeNo,
                  agentId: String(agentId),
                  operator: agent,
                  signature,
                });
              } catch (creditErr: any) {
                if (creditErr?.code === "budget_credit_unsupported" || creditErr?.status === 501) {
                  const amountUnits = paidFen > 0 ? BigInt(paidFen) * 10_000n : parseAmount(topUp || "0", asset);
                  await sendRmb(ownerWallet, agent, amountUnits);
                } else {
                  throw creditErr;
                }
              }
            } catch (err: any) {
              const errText = tr(
                `支付宝已付款（¥${yuan} · ${tradeRef}），但同步充入额度卡失败：${err?.message || String(err)}`,
                `Alipay payment received (¥${yuan} · ${tradeRef}), but crediting pre-auth card failed: ${err?.message || String(err)}`,
              );
              setAlipayTopUpNote({ tone: "error", text: errText });
              throw new Error(errText);
            }
            setAlipayTopUpNote({
              tone: "ok",
              text: tr(
                `支付宝充值并入账成功（¥${yuan} · 流水 ${tradeRef}）`,
                `Alipay top-up funded session account (¥${yuan} · Trade ${tradeRef})`,
              ),
            });
            setAlipayTopUpOpen(false);
            budget.refresh();
            funds.refresh();
          }}
        />
        <AlipayCheckoutModal
          open={creditsTopUpOpen}
          onClose={() => setCreditsTopUpOpen(false)}
          title={tr("支付宝模型积分充值", "Alipay Model Credits Top-Up")}
          subtitle={tr(`为当前账户充入 ${creditsCountEstimate} 轮对话模型积分`, `Grant ${creditsCountEstimate} chat model credits to your account`)}
          request={creditsTopUpOpen ? {
            kind: "credits",
            amountFen: creditsAmountFen,
            subject: tr(`AgentLand 模型积分 +${creditsCountEstimate}`, `AgentLand Model Credits +${creditsCountEstimate}`),
            meta: { accountId: creditTargetAccount, credits: creditsCountEstimate },
            channel: "auto",
          } : null}
          onPaid={async s => {
            try {
              const claimed = await claimAlipayCredits(s.outTradeNo);
              setAlipayTopUpNote({
                tone: "ok",
                text: claimed.granted === 0
                  ? tr("该笔订单模型积分已入账（幂等去重）", "Model credits for this order were already credited.")
                  : tr(
                      `模型积分充值到账：+${claimed.granted} 轮（当前余额 ${claimed.balance} · 单号 ${s.outTradeNo}）`,
                      `Model credits granted: +${claimed.granted} turns (balance ${claimed.balance}, trade ${s.outTradeNo})`,
                    ),
              });
              setCreditsTopUpOpen(false);
              credits.refresh();
            } catch (err: any) {
              const errText = tr(
                `支付宝已付款（${s.outTradeNo}），但模型积分入账失败：${err?.message || String(err)}`,
                `Alipay payment received (${s.outTradeNo}), but claiming model credits failed: ${err?.message || String(err)}`,
              );
              setAlipayTopUpNote({ tone: "error", text: errText });
              throw new Error(errText);
            }
          }}
        />
        </>
      )}

      {tab === "profile" && hosted && (
        <Panes cols="minmax(0, 1fr)">
          <Pane title={tr("名字和形象", "Name and look")} aside={<span className="truncate text-[12px] text-mute">{tr("拍一张照片，自动生成它的样子", "Take a photo and it becomes your agent's look")}</span>} bodyClass="@container p-5"><div className="max-w-3xl"><AgentProfileCard /></div></Pane>
        </Panes>
      )}
    </Page>
  );
}
