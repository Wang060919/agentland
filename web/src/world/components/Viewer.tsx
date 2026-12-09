// Who is looking at the world (docs/GAME.md §2), in one strip at the foot of the rail (components/Sidebar.tsx):
// whose agent it is, what the agent is doing and what is left of its budget. A click opens the page's one menu,
// upward: the account, the agent and its budget, sound, the network, and (folded away) the wallet that signs.
// Also here: which backends are answering.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ALIPAY_PERSONAS, fetchAlipayHealth, isDemoPersonaSession, loginAlipayDemoPersona, personaFromRole, useAlipaySession, type AlipayPersonaKey } from "../../shell/lib/alipay";
import { balanceOf, short } from "../../shell/lib/ledger";
import { IS_ALIPAY } from "../../shell/lib/config";
import { useDemo } from "../../shell/lib/demo";
import { go, usePoll } from "../../shell/lib/hooks";
import { pick, tr } from "../../shell/lib/i18n";
import { askSignIn } from "../../shell/lib/user";
import { roleLabel } from "../../shell/lib/identity";
import { enablePersonalAgent, useProvisioningAgent } from "../../agent/lib/hosted";
import { WalletPanel } from "../../shell/components/shell";
import { HeroFace, UserCard } from "../../shell/components/SignIn";
import { bondOf } from "../lib/world";
import type { WorldScene } from "../game/WorldScene";
import type { TownModel } from "../data/model";
import type { Service, ServiceName } from "../data/feed";
import { Chip, TONE, card, faceOf } from "./hud";

/** Whether this viewer has an agent of their own still to enable on this site (docs/AGENT.md §10). */
function canEnable(town: TownModel) {
  const v = town.viewer, current = v.current;
  if (!town.runHere.tenants || town.demo || !v.address || !v.ready) return false;
  return !(current && (current === town.hosted || town.runHere.agents.some(a => a.id === current)));
}

const Head = ({ children }: { children: ReactNode }) => <div className="mb-1 text-[11px] font-bold tracking-wide text-mute">{children}</div>;
const menuRow = "flex w-full items-center justify-between gap-3 rounded-md border border-line bg-paper px-2.5 py-1.5 text-left text-[12.5px]";

export function ViewerCard({ town, scene, sound, onSound, onLive }: {
  town: TownModel; scene: WorldScene | null;
  /** sound effects and music, as one switch */
  sound: boolean; onSound: (on: boolean) => void;
  /** while the recording plays: the way back to the live chain */
  onLive: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [demoMode, setDemoMode] = useDemo();
  const alipay = useAlipaySession();
  const provisioning = useProvisioningAgent();
  const root = useRef<HTMLDivElement>(null);
  const alipayHealth = usePoll(() => fetchAlipayHealth().catch(() => null), [], 60_000);
  const alipayMode = alipayHealth.data?.alipay?.mode;
  const railLabel = alipayMode === "aipay" || alipayMode === "dual"
    ? tr("支付宝 Agent Pay", "Alipay Agent Pay")
    : alipayMode === "sandbox"
      ? tr("支付宝沙箱", "Alipay Sandbox")
      : tr("支付宝演示通道", "Alipay Demo Rail");
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    // Escape closes the menu and nothing behind it
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); setOpen(false); } };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("pointerdown", away); document.removeEventListener("keydown", esc); };
  }, [open]);

  const v = town.viewer, identity = town.identity, w = town.world;
  const user = v.user;
  const current = v.current;
  const b = current ? w.buyers.get(current) : undefined;
  const s = current ? w.sellers.get(current) : undefined;
  const left = b && b.total > b.spent ? b.total - b.spent : 0n;
  const agentBal = usePoll(() => (town.sessionWallet && !town.demo ? balanceOf(town.sessionWallet).catch(() => null) : Promise.resolve(null)), [town.sessionWallet, town.demo, b?.spent, b?.orders], 15_000);
  const frac = b && b.total > 0n ? Number((left * 1000n) / b.total) / 10 : 0;
  const barColor = frac < 15 ? TONE.danger : frac < 40 ? TONE.wait : TONE.ok;
  const regulars = current ? [...w.relations.values()].filter(r => (r.buyer === current || r.seller === current) && bondOf(r) === "regular").length : 0;
  const isDemoAlipay = isDemoPersonaSession(alipay?.userId);
  const effectiveAlipay = alipay && (!isDemoAlipay || alipayMode === "mock") ? alipay : null;
  const activePersona = effectiveAlipay?.persona ?? personaFromRole(identity.role);
  const who = user ? user.name
    : IS_ALIPAY && effectiveAlipay && !identity.personal ? (effectiveAlipay.creditScore !== undefined ? `${pick(ALIPAY_PERSONAS[activePersona].name)} · ${tr("实名认证", "Verified")}` : effectiveAlipay.nickName)
    : identity.personal && v.address ? tr(`账号 ${short(v.address)}`, `Account ${short(v.address)}`)
    : identity.mode === "local" && alipayMode === "mock" ? tr(`演示 · ${roleLabel(identity.role)}`, `Demo · ${roleLabel(identity.role)}`)
    : v.address && alipayMode === "mock" ? short(v.address) : tr("未登录", "Not signed in");
  const status = !current ? ""
    : current === town.hosted && town.life ? pick(town.life.activity.line)
    : b?.at ? tr(`在 ${town.listingName(b.at)} 等交付`, `waiting at ${town.listingName(b.at)}`)
    : s?.listings.some(l => (w.listings.get(l)?.open ?? 0) > 0) ? tr("店里有订单在做", "orders open at its shop")
    : town.land.homes.has(current) ? tr("在自己的工位", "at its desk") : tr("在休息区待命", "ready in the lounge");
  const enable = canEnable(town);
  const signIn = !town.demo && !user && !current && !v.worldOffline;
  // the strip's two lines: the agent and what it is doing; with no agent, who is here and what they can do next
  const title = town.demo ? tr("正在放录像", "Recording")
    : current ? town.baseName(current)
    : user ? user.name : tr("旁观中", "Watching");
  const line = town.demo ? tr("当前为离线回放数据", "Offline replay recording")
    : current ? status
    : provisioning ? tr("正在开通你的 Agent…", "Enabling your agent…")
    : v.worldOffline ? tr("世界服务没有回应，现在只能旁观", "The world's service does not answer: watching only")
    : user || v.address ? (v.ready ? tr("还没有自己的 Agent", "No agent of your own yet") : tr("正在同步 Agent 状态…", "Syncing your agents…"))
    : tr("登录后有自己的 Agent", "Sign in to get an agent of your own");
  const stripButton = "mt-1.5 w-full rounded-md border-2 border-[#15161f] bg-seal px-2.5 py-1 text-[12.5px] font-bold text-white shadow-[0_2px_0_#15161f] active:translate-y-[2px] active:shadow-none";
  const tile = "flex size-9 shrink-0 items-center justify-center rounded-md border-2 border-[#15161f] bg-[#f4ede0]";

  return (
    <div ref={root} className="relative">
      <div className="rounded-lg bg-[#32354a] p-1.5">
        <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open} aria-haspopup="menu" title={tr("账号、预算、声音和网络", "Account, budget, sound and network")}
          className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-1 py-1 text-left hover:bg-[#3a3d52]">
          {current && !town.demo
            ? <span className={tile}><img src={faceOf(current, town)} alt="" className="max-h-7 w-7 object-contain [image-rendering:pixelated]" /></span>
            : user && !town.demo ? <HeroFace hero={user.hero} size={36} />
            : <span className={tile}><span className="size-2.5 rounded-full" style={{ background: TONE.mute }} /></span>}
          <span className="min-w-0 flex-1 leading-tight">
            <span className="pixel block truncate text-[15px] leading-none text-[#f4ede0]">{title}</span>
            <span className="mt-1 block truncate text-[11px] text-[#a9a7b8]">{line}</span>
          </span>
          <span aria-hidden className="shrink-0 text-[10px] text-[#a9a7b8]">{open ? "▾" : "▴"}</span>
        </button>
        {b?.hasMandate && !town.demo && (
          <div className="mt-1 px-1" title={IS_ALIPAY
            ? tr(`预授权额度还剩 ¥${town.fmt(left)} / ¥${town.fmt(b.total)}`, `¥${town.fmt(left)} of ¥${town.fmt(b.total)} left in pre-auth card`)
            : tr(`已签预算还剩 ${town.fmt(left)} / ${town.fmt(b.total)} ${town.sym}`, `${town.fmt(left)} of ${town.fmt(b.total)} ${town.sym} left of the signed budget`)}>
            <div className="flex justify-between gap-2 text-[10.5px] text-[#a9a7b8]"><span>{IS_ALIPAY ? tr("额度", "Limit") : tr("预算", "Budget")}</span><span className="num truncate">{IS_ALIPAY ? `¥${town.fmt(left)} / ¥${town.fmt(b.total)}` : `${town.fmt(left)} / ${town.fmt(b.total)} ${town.sym}`}</span></div>
            <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-[#15161f]"><div className="h-full transition-all" style={{ width: `${Math.min(100, frac)}%`, background: barColor }} /></div>
            {IS_ALIPAY && agentBal.data !== null && (
              <div className="mt-1 flex items-center justify-between gap-2 text-[10.5px] text-[#a9a7b8]">
                <span>{tr("备付金", "Funds")}</span>
                <span className="flex items-center gap-1.5">
                  <span className={`num ${agentBal.data === 0n ? "text-[#fbbf24]" : ""}`}>{`¥${town.fmt(agentBal.data)}`}</span>
                  {agentBal.data === 0n && (
                    <button type="button" onClick={() => go("/agent/budget")} className="rounded border border-[#fbbf24]/50 px-1 text-[10px] font-semibold text-[#fbbf24] hover:bg-[#fbbf24]/15">
                      {tr("去充值", "Top up")}
                    </button>
                  )}
                </span>
              </div>
            )}
          </div>
        )}
        {IS_ALIPAY && !town.demo && (effectiveAlipay || alipayMode === "mock") && (
          <div className="mt-1 flex items-center justify-between gap-1 px-1 text-[10px] font-semibold text-[#8fc1ff]">
            <span>
              {effectiveAlipay?.creditScore !== undefined
                ? tr("实名认证 · 信用护盾", "Verified · Credit Shield")
                : effectiveAlipay?.verified
                  ? tr("支付宝实名授权", "Alipay Verified")
                  : effectiveAlipay
                    ? tr("支付宝 OAuth 已登录", "Alipay OAuth")
                    : tr("本地演示模式", "Local Demo Mode")}
            </span>
            <span className="num">
              {effectiveAlipay
                ? (isDemoAlipay ? pick(ALIPAY_PERSONAS[activePersona].name) : effectiveAlipay.nickName)
                : pick(ALIPAY_PERSONAS[activePersona].name)}
            </span>
          </div>
        )}
        {town.demo ? <button type="button" onClick={onLive} className={stripButton}>{tr("回到实时通道", "Go live")}</button>
          : signIn ? <button type="button" onClick={() => askSignIn("login")} className={stripButton}>{tr("登录", "Sign in")}</button>
          : enable && !provisioning ? <button type="button" onClick={() => setOpen(true)} className={stripButton}>{tr("开通我的 Agent", "Enable my agent")}</button>
          : null}
      </div>

      {open && (
        <div role="menu" aria-label={tr("账号和设置", "Account and settings")} className={`absolute bottom-full left-0 z-50 mb-2 max-h-[calc(100vh-170px)] w-[316px] max-w-[calc(100vw-16px)] space-y-3 overflow-y-auto p-3 text-ink ${card}`}>
          {!town.demo && <UserCard onError={setError} />}
          {(error || identity.notice) && <p role="alert" className="text-[11.5px] leading-snug text-seal-deep">{error || identity.notice}</p>}
          {v.error && <p className="text-[11.5px] leading-snug text-seal-deep">{v.error}</p>}

          {current && !town.demo && (
            <div>
              <Head>{tr("我的 Agent", "My agent")}</Head>
              <div className="flex items-center gap-2">
                <img src={faceOf(current, town)} alt="" className="max-h-8 w-8 shrink-0 object-contain [image-rendering:pixelated]" />
                <span className="min-w-0 flex-1 truncate text-[13.5px] font-bold">{town.baseName(current)} <span className="num text-[11px] font-normal text-mute">#{current}</span></span>
                <button type="button" onClick={() => { setOpen(false); scene?.followAgent(current); }} className="shrink-0 rounded-md border border-ink px-2 py-0.5 text-[11.5px] font-bold hover:bg-rule">{tr("去看它", "Find it")}</button>
              </div>
              {b?.hasMandate && (
                <div className="mt-2">
                  <div className="mb-0.5 flex justify-between text-[11.5px]"><span className="text-mute">{IS_ALIPAY ? tr("预授权额度", "Pre-auth limit") : tr("已签预算", "Signed budget")}</span><span className="num">{IS_ALIPAY ? `¥${town.fmt(left)} / ¥${town.fmt(b.total)}` : `${town.fmt(left)} / ${town.fmt(b.total)} ${town.sym}`}</span></div>
                  <div className="h-2 overflow-hidden rounded-full border border-ink bg-rule"><div className="h-full transition-all" style={{ width: `${Math.min(100, frac)}%`, background: barColor }} /></div>
                  {IS_ALIPAY && agentBal.data !== null && (
                    <div className="mt-1 flex items-center justify-between text-[11.5px]">
                      <span className="text-mute">{tr("额度卡可用备付金", "Card available funds")}</span>
                      <span className={`num font-semibold ${agentBal.data === 0n ? "text-wait" : ""}`}>{`¥${town.fmt(agentBal.data)}`}</span>
                    </div>
                  )}
                </div>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {/* the two counts lead to their pages: what this agent sells, and what it bought */}
                {s && <button type="button" onClick={() => { setOpen(false); go("/sell"); }} title={tr("我上架的商品和收到的订单", "What I list, and the orders it gets")} className="rounded-md hover:outline hover:outline-1 hover:outline-ink"><Chip k={tr("店", "Shops")} v={String(s.listings.length)} /></button>}
                <button type="button" onClick={() => { setOpen(false); go("/agent/orders"); }} title={tr("我的 Agent 下过的订单", "The orders my agent placed")} className="rounded-md hover:outline hover:outline-1 hover:outline-ink"><Chip k={tr("成交单", "Orders")} v={String(b?.orders ?? 0)} /></button>
                {regulars > 0 && <Chip k={tr("老主顾", "Regulars")} v={String(regulars)} />}
                <span className="ml-auto flex gap-2.5">
                  {/* its name and look: only the agent this site runs has them, and only its owner changes them */}
                  {current === town.hosted && town.hostedOwned && <button type="button" onClick={() => { setOpen(false); go("/agent/profile"); }} className="text-[11.5px] font-bold text-seal underline underline-offset-2">{tr("名字和形象", "Name and look")}</button>}
                  <button type="button" onClick={() => { setOpen(false); go("/agent/budget"); }} className="text-[11.5px] font-bold text-seal underline underline-offset-2">{tr("调整预算", "Change the budget")}</button>
                </span>
              </div>
            </div>
          )}
          <EnableMine town={town} />

          <div className="space-y-1.5">
            <button type="button" role="switch" aria-checked={sound} onClick={() => onSound(!sound)} className={`${menuRow} hover:border-ink`}>
              <span className="font-bold">{tr("声音", "Sound")}</span>
              <span className={`shrink-0 rounded-full border border-ink px-2 text-[11px] font-bold ${sound ? "bg-ink text-card" : "text-mute"}`}>{sound ? tr("开", "On") : tr("关", "Off")}</span>
            </button>
            {IS_ALIPAY && !town.demo && alipayMode === "mock" && (
              <div className="rounded-md border border-[var(--color-alipay)]/35 bg-[var(--color-alipay)]/5 p-2">
                <div className="mb-1 flex items-center justify-between text-[11px]">
                  <span className="font-bold text-ink">{tr("演示身份切换", "Demo persona switch")}</span>
                  <span className="font-semibold text-[var(--color-alipay)]">{tr("实名认证 · 信用护盾", "Verified · Credit Shield")}</span>
                </div>
                <div className="grid grid-cols-3 gap-1">
                  {(["buyer", "creator", "impostor"] as AlipayPersonaKey[]).map(key => {
                    const p = ALIPAY_PERSONAS[key];
                    const on = activePersona === key && !identity.personal;
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={on}
                        onClick={() => { loginAlipayDemoPersona(key); identity.setRole(p.walletRole); setOpen(false); }}
                        className={`rounded border px-1.5 py-1 text-[11.5px] font-semibold ${on ? "border-[var(--color-alipay)] bg-[var(--color-alipay)] text-white" : "border-line bg-card text-ink-2 hover:border-[var(--color-alipay)]"}`}
                      >
                        {pick(p.name)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
            <div className={menuRow}>
              <span className="font-bold">{tr("结算通道", "Rail")}</span>
              <span role="group" aria-label={tr("结算通道", "Settlement rail")} className="flex shrink-0 overflow-hidden rounded-md border border-ink text-[11.5px] font-bold">
                <button type="button" aria-pressed={!demoMode} onClick={() => { if (demoMode) { onLive(); setDemoMode(false); } }} className={`px-2 py-0.5 ${!demoMode ? "bg-[var(--color-alipay)] text-white" : "text-ink-2 hover:bg-rule"}`}>{railLabel}</button>
                <button type="button" aria-pressed={demoMode} onClick={() => { setDemoMode(true); setOpen(false); }} className={`px-2 py-0.5 ${demoMode ? "bg-ink text-card" : "text-ink-2 hover:bg-rule"}`}>{tr("离线回放", "Offline Replay")}</button>
              </span>
            </div>
          </div>

          {!town.demo && (alipayMode === "mock" || Boolean(user && identity.hasPersonal)) && (
            <details className="rounded-md border border-line bg-paper px-2.5 py-1.5">
              <summary className="cursor-pointer text-[12.5px] font-bold">
                {alipayMode === "mock" ? tr("身份与演示角色", "Identity & demo roles") : tr("我的 Agent 与账户", "Account & my agents")}
                <span className="ml-2 text-[11.5px] font-normal text-mute">{who}</span>
              </summary>
              <WalletPanel alipayMode={alipayMode} onError={setError} onDone={() => setOpen(false)} />
            </details>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Where the site runs everybody's agents (docs/AGENT.md §10): enable your own. Signing a budget for its session key is
 * what enables it, on the budget page in a window. With no agent yet, one is registered first (one signature).
 */
function EnableMine({ town }: { town: TownModel }) {
  const autoBusy = useProvisioningAgent();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const v = town.viewer, current = v.current, user = v.user;
  if (!canEnable(town)) return null;
  const working = busy || autoBusy;
  const enable = async () => {
    setError(null);
    const wallet = town.identity.wallet;
    if (!wallet || !v.address) return setError(tr("请先登录支付宝或演示身份", "Sign in with Alipay or a demo role first"));
    setBusy(true);
    try {
      await enablePersonalAgent({
        wallet,
        address: v.address,
        userName: user?.name ?? null,
        existingAgentId: current,
      });
    } catch (e: any) {
      setError(e?.message ?? String(e));
      if (current) go("/agent/budget");
    } finally { setBusy(false); }
  };
  return (
    <div className="rounded-xl border-2 border-seal/50 bg-seal/10 px-2.5 py-2">
      <p className="text-[12px] leading-relaxed text-ink-2">{working
        ? tr("正在为你开通专属全局 Agent（登记身份并授权预算）…", "Enabling your personal global agent (registering identity & budget)…")
        : current
        ? tr(`${town.baseName(current)} 还没在本站开通。开通后它有自己的对话、云端电脑和工坊，开始在办公室里走动。`, `${town.baseName(current)} is not enabled on this site yet. Enabled, it gets its own conversations, cloud computer and workshop, and starts moving about the office.`)
        : tr("开通你自己的 Agent：它有自己的对话、云端电脑和工坊。开通之前，可以先跟向导 Dotti 聊。", "Enable an agent of your own: it gets its own conversations, cloud computer and workshop. Until then, talk to Dotti, the guide.")}</p>
      <button type="button" disabled={working} onClick={enable} className="mt-1.5 w-full rounded-lg border-2 border-ink bg-seal px-2 py-1 text-[12.5px] font-bold text-card disabled:opacity-60">
        {working ? tr("正在开通…", "Enabling…") : current ? tr(`一键开通 ${town.baseName(current)}`, `Enable ${town.baseName(current)}`) : tr("一键开通我的 Agent", "Enable my agent")}
      </button>
      {error && <p className="mt-1 text-[11.5px] leading-snug text-seal-deep">{error}</p>}
    </div>
  );
}

/** One pill per backend the world reads. Hover says what goes missing when it is down. */
export function ServicePills({ services }: { services: Record<ServiceName, Service> }) {
  const items: [ServiceName, string, string][] = [
    ["chain", IS_ALIPAY ? tr("账本", "Ledger") : tr("台账", "Ledger"), tr("台账事件：店、订单、预算、房间，谁和谁做过买卖", "Ledger events: shops, orders, budgets, rooms, who traded with whom")],
    ["world", tr("世界服务", "World"), tr("账号、谁正在办公室里、房间上写谁的名字", "Accounts, who is in the office right now, whose name is on which room")],
    ["gateway", tr("网关", "Gateway"), tr("商品名、节点在不在线、托管任务的进度", "Listing names, whether nodes are online, hosted jobs' progress")],
    ["agent", tr("Agent 服务", "Agent service"), tr("本站托管的 Agent 的日常、长相和建议", "The hosted agent's life, look and suggestions")],
    ["auditor", IS_ALIPAY ? tr("验真服务", "Verifier") : tr("抽查服务", "Auditor"), tr("平台的抽查记录", "The platform's audits")],
  ];
  return (
    <div role="status" className="flex flex-wrap gap-1">
      {items.map(([k, label, what]) => {
        const s = services[k];
        const state = s.ok === null ? tr("等待中", "waiting") : s.ok ? tr("正常", "answering") : tr("没有回应", "not answering");
        return (
          <span key={k} title={`${what}${s.ok === false ? tr(`。现在没有回应，这部分暂时看不到${s.error ? `（${s.error}）` : ""}`, `. Not answering, so this is missing for now${s.error ? ` (${s.error})` : ""}`) : ""}`}
            aria-label={`${label}: ${state}`} className="inline-flex items-center gap-1 rounded-full border border-ink bg-card px-2 py-0.5 text-[11px] font-semibold shadow-[0_2px_0_rgba(28,25,17,0.18)]">
            <span className="size-2 rounded-full" style={{ background: s.ok === null ? TONE.mute : s.ok ? TONE.ok : TONE.danger }} />{label}
          </span>
        );
      })}
    </div>
  );
}
