// Developers → Authorize an agent. An agent the owner connects from elsewhere (after reading <gateway>/skill.md) creates
// a session key of its own and hands the owner the account ID. Here the owner signs a budget mandate for that account under
// one of their agent identities (via agent/lib/ownerActions.ts), allocates RMB funds, and sees or revokes authorized agents.
import { useEffect, useState, type ReactNode } from "react";
import { ASSET_TYPES, CNY_ASSET, assetLabel, balanceOf, dateTime, formatAmount, isAccountId, isZeroAccount, parseAmount, sameAccount, type Address } from "../../shell/lib/ledger";
import { loadConnect, loadMandate, loadOutside, sendRmb, type Outside } from "../lib/external";
import { go, refreshData, useAction, usePoll } from "../../shell/lib/hooks";
import { tr } from "../../shell/lib/i18n";
import { ownsAgent, registerAgent, savedAgents } from "../../market/lib/mynode";
import { signAction } from "../lib/ownerActions";
import { useIdentity } from "../../shell/lib/identity";
import { useAccount } from "../../shell/lib/account";
import { Empty, Pane } from "../../shell/components/shell";
import { ASSET_COLOR, Button, Field, Meter, Notice, inputCls } from "../../shell/components/ui";

const ALL = (1 << ASSET_TYPES.length) - 1;
const plain = (v: bigint, asset?: string) => formatAmount(v, asset, false).replace(/,/g, "");
/** A short input inside a row: the usual field, without stretching to the full width. */
const narrow = `${inputCls.replace("w-full", "")} num w-32`;

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="border-t border-dashed border-line pt-4 first:border-0 first:pt-0">
      <h3 className="mb-2.5 flex items-center gap-2 text-[13.5px] font-semibold"><span className="num grid size-5 place-items-center rounded-full bg-ink text-[11px] text-card">{n}</span>{title}</h3>
      {children}
    </section>
  );
}

export function AuthorizeAgent({ wallet: fromUrl }: { wallet?: string }) {
  const id = useIdentity();
  const account = useAccount();
  const local = id.mode === "local";
  // whoever is looking signs as themselves: a demo role locally, or the signed-in account in external mode
  const signer = id.wallet;
  const owner = id.address as Address | null;

  const [walletText, setWalletText] = useState(fromUrl ?? "");
  useEffect(() => { if (fromUrl !== undefined) setWalletText(fromUrl); }, [fromUrl]);
  const wallet = isAccountId(walletText) ? (walletText.trim().toLowerCase() as Address) : null;

  const info = usePoll(loadConnect, [], 0);
  const asset: Address = info.data?.settleAsset || CNY_ASSET;
  const list = usePoll(() => (owner ? loadOutside(owner, id.agentAddress) : Promise.resolve([] as Outside[])), [owner, id.agentAddress], 8000);
  const rows = list.data ?? [];

  // which of the owner's identities it acts as: the one it already has, else the owner's own agent (local) or a saved one
  const [agentId, setAgentId] = useState("");
  useEffect(() => {
    const known = wallet && rows.find(r => sameAccount(r.wallet, wallet));
    if (known) setAgentId(known.agentId);
    else if (!agentId) setAgentId(account.current ?? (owner ? savedAgents(owner).buyer : ""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wallet, list.data, owner, account.current]);
  const owns = usePoll(async () => (owner && /^\d{1,30}$/.test(agentId) ? ownsAgent(owner, agentId) : null), [owner, agentId], 0);

  const current = usePoll(async () => {
    if (!wallet) return null;
    if (/^\d{1,30}$/.test(agentId)) return loadMandate(agentId, wallet);
    return { funds: await balanceOf(wallet), active: false } as Partial<Outside> & { funds: bigint };
  }, [wallet, agentId], 6000);
  const m = current.data?.mandate && !isZeroAccount(current.data.mandate.operator) ? current.data.mandate : null;

  const [form, setForm] = useState({ total: "2", perOrder: "0.2", daily: "1", days: "7", types: ALL });
  useEffect(() => {
    if (m && asset) setForm({ total: plain(m.totalLimit, asset), perOrder: plain(m.perOrderLimit, asset), daily: plain(m.dailyLimit, asset), days: String(Math.max(1, Math.round((Number(m.validUntil) - Date.now() / 1000) / 86400))), types: Number(m.allowedAssetTypes) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m?.validUntil, m?.totalLimit, wallet, asset]);
  const [fundAmount, setFundAmount] = useState("1");

  const { busy, msg, act, clear } = useAction(() => { list.refresh(); current.refresh(); owns.refresh(); refreshData(); });

  const problems: string[] = [];
  if (!wallet) problems.push(tr("先填外部 Agent 的托管账户 ID", "Enter the outside agent account ID first"));
  else if (sameAccount(wallet, owner)) problems.push(tr("这是你自己的身份账户。外部 Agent 需要独立的预授权托管账户", "That is your own account. The outside agent needs a dedicated pre-auth escrow account"));
  else if (sameAccount(wallet, id.agentAddress)) problems.push(tr("这是你自己的 Agent 托管账户，它的预算在「我的 Agent → 预授权额度卡」里改", "That is your own agent's escrow account; its budget is under My Agent → Pre-Auth Card"));
  if (owns.data === false) problems.push(tr(`Agent #${agentId} 不归当前账号所有`, `Agent #${agentId} does not belong to your account`));
  if (!/^\d{1,30}$/.test(agentId)) problems.push(tr("选一个你的 Agent 身份", "Choose one of your agent identities"));

  const sign = () => act("sign", tr("签名授权", "Sign the budget"), async () => {
    if (problems.length) throw new Error(problems[0]);
    if (!signer || !owner || !asset || !wallet) throw new Error(tr("授权身份或结算方式尚未就绪", "The account or settlement mode is not ready"));
    const total = parseAmount(form.total, asset), perOrder = parseAmount(form.perOrder, asset), daily = parseAmount(form.daily, asset);
    if (total <= 0n || perOrder <= 0n || daily <= 0n) throw new Error(tr("三个额度都要大于 0", "All three limits must be above 0"));
    if (perOrder > total || daily > total) throw new Error(tr("单笔和每日上限都不能超过总额", "The per-order and daily caps cannot be above the total"));
    if (m && total < m.spent) throw new Error(tr(`已经花了 ${formatAmount(m.spent, asset)}，总额不能比它少`, `${formatAmount(m.spent, asset)} is already spent, so the total cannot be lower`));
    const days = Math.max(1, Math.min(365, Math.round(Number(form.days) || 7)));
    await signAction({ action: "authorize_agent", params: {
      owner, buyerAgentId: agentId, operator: wallet, settleAsset: asset, totalLimit: String(total), perOrderLimit: String(perOrder), dailyLimit: String(daily),
      validUntil: Math.floor(Date.now() / 1000) + days * 86400, allowedAssetTypes: form.types, spent: String(m?.spent ?? 0n), before: null,
    } }, signer);
  });
  const revoke = () => act("revoke", tr("撤销授权", "Revoke"), async () => {
    if (!signer || !owner || !wallet || !m) throw new Error(tr("没有可以撤销的授权", "There is no budget to revoke"));
    await signAction({ action: "revoke_agent", params: { owner, buyerAgentId: agentId, operator: wallet, settleAsset: m.settleAsset, left: String(current.data?.left ?? 0n) } }, signer);
  });
  const send = () => act("fund", tr("转入人民币额度", "Send RMB funds"), async () => {
    if (!signer || !wallet) throw new Error(tr("先连接授权身份，再填外部 Agent 账户 ID", "Connect your account and enter the outside agent account ID first"));
    if (sameAccount(wallet, owner)) throw new Error(problems[0]);
    const amount = fundAmount.trim() ? parseAmount(fundAmount, asset) : 0n;
    if (amount <= 0n) throw new Error(tr("填要转入的金额", "Enter how much to send"));
    await sendRmb(signer, wallet, amount);
  });
  const register = () => act("register", tr("登记新身份", "Register an identity"), async () => {
    if (!signer) throw new Error(tr("先连接授权身份", "Connect your account first"));
    setAgentId(await registerAgent(signer, "buyer", { name: "My outside agent", description: "An agent its owner connected from elsewhere" }));
  });

  const money = (v?: bigint) => formatAmount(v ?? 0n, asset ?? undefined);
  const cantSign = !id.wallet || owns.data === false;
  const signHint = !id.wallet ? tr("先在左下角切换或登录你的身份账号", "Switch or sign in at the bottom left first")
    : owns.data === false ? (local ? tr(`这个演示身份不是 Agent #${agentId} 的主人。点左下角换成它的主人再签`, `This demo role does not own Agent #${agentId}. Switch to its owner at the bottom left to sign`) : tr(`当前账号不是 Agent #${agentId} 的主人`, `This account does not own Agent #${agentId}`))
    : local ? tr("本地演示：用这个演示身份的密钥确认授权", "Local demo: signed with this demo role's key") : tr("每一步都由你在客户端确认授权", "You confirm every step in your account");
  const state = !m ? null : current.data?.active ? <span className="stamp text-ok">{tr("授权生效中", "Active")}</span> : m.revoked ? <span className="stamp text-mute">{tr("已撤销", "Revoked")}</span> : <span className="stamp text-mute">{tr("已过期", "Expired")}</span>;

  return (
    <>
      <Pane title={tr("授权外部 Agent", "Authorize an agent")} aside={state} bodyClass="@container space-y-5 p-5"
        footer={
          <div className="space-y-2.5">
            {msg && <Notice tone={msg.tone} onClose={clear}>{msg.text}</Notice>}
            <div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2">
              <span className="min-w-0 flex-1 basis-60 text-[12px] text-mute">{signHint}</span>
              {m && <Button tone="danger" onClick={revoke} busy={busy === "revoke"} disabled={busy !== null || cantSign || !current.data?.active}>{tr("撤销授权", "Revoke")}</Button>}
              <Button tone="ink" onClick={sign} busy={busy === "sign"} disabled={busy !== null || cantSign || problems.length > 0 || !asset}>{m ? tr("签名修改授权", "Sign the change") : tr("签名授权", "Sign the budget")}</Button>
            </div>
          </div>
        }>
        <p className="max-w-2xl text-[13.5px] leading-relaxed text-ink-2">{tr("外部 Agent（Claude Code、Codex 等）读完 skill.md 会生成独立 Ed25519 身份并把账户 ID 交给你。给这个预授权托管账户签发预算、划拨人民币额度，它就能自己下单。风控规则严格限制上限，随时可撤销。", "An outside agent (Claude Code, Codex and the like) generates its own Ed25519 identity after reading skill.md and gives you its account ID. Authorize a budget and fund RMB for this pre-auth escrow account so it can order within your limits, revocable at any time.")}</p>

        <Step n={1} title={tr("托管账户", "Escrow account")}>
          <input className={`${inputCls} num max-w-xl`} placeholder="al_…" spellCheck={false} value={walletText} onChange={e => setWalletText(e.target.value)}
            onBlur={() => { if (wallet && wallet.toLowerCase() !== fromUrl?.toLowerCase()) go(`/dev/authorize/${wallet.toLowerCase()}`); }} aria-label={tr("外部 Agent 账户 ID", "Outside agent account ID")} />
          {wallet && current.data && (
            <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-[12.5px] text-ink-2">
              <span>{tr("账户余额", "Balance")} <b className="num">{money(current.data.funds)}</b></span>
              {m && <span>{tr("还能花", "Left to spend")} <b className="num">{money(current.data.left)}</b>{tr("（今天 ", " (")}<span className="num">{money(current.data.today)}</span>{tr("）", " today)")}</span>}
              {m && <span>{tr("已花", "Spent")} <span className="num">{money(m.spent)}</span> · {tr("有效期至", "until")} <span className="num">{dateTime(Number(m.validUntil) * 1000)}</span></span>}
            </div>
          )}
          {walletText.trim() && !wallet && <p className="mt-1.5 text-[12px] text-seal-deep">{tr("账户 ID 是 al_ 开头的 43 个字符", "An account ID is al_ followed by 40 hex characters")}</p>}
        </Step>

        <Step n={2} title={tr("它代表你的哪个 Agent 身份", "Which of your agent identities it acts as")}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[13px] text-mute">Agent #</span>
            <input className={narrow} inputMode="numeric" value={agentId} onChange={e => setAgentId(e.target.value.trim().replace(/^#/, ""))} aria-label={tr("Agent 编号", "Agent ID")} />
            {owns.data === true && <span className="stamp text-ok">{tr("归你所有", "Yours")}</span>}
            {owns.data === false && <span className="stamp text-seal-deep">{tr("不是你的", "Not yours")}</span>}
            {!local && <Button tone="ghost" onClick={register} busy={busy === "register"} disabled={busy !== null || !id.wallet}>{tr("登记一个新身份", "Register a new one")}</Button>}
          </div>
          {account.agents.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label={tr("你的 Agent", "Your agents")}>
              {account.agents.map(a => <button key={a} type="button" aria-pressed={a === agentId} onClick={() => setAgentId(a)} className={`num rounded-full border px-2.5 py-0.5 text-[12px] ${a === agentId ? "border-ink bg-ink text-card" : "border-line hover:border-ink-2"}`}>#{a}</button>)}
            </div>
          )}
          <p className="mt-1.5 max-w-2xl text-[12px] leading-relaxed text-mute">{local
            ? tr("本地演示模式下暂不支持登记新身份，请使用演示身份已有的 Agent。它买的东西会算在这个身份名下，预算单独统计。", "Local demo mode cannot register new identities, so use an agent the demo role already owns. What it buys counts under that identity with its own separate budget.")
            : tr("建议给它登记一个单独的身份，它的订单和信誉就和你自己的 Agent 分开。", "Registering a separate identity for it keeps its orders and record apart from your own agent's.")}</p>
        </Step>

        <Step n={3} title={tr("它能花多少", "What it may spend")}>
          <div className="grid max-w-2xl grid-cols-2 gap-3 @lg:grid-cols-4">
            <Field label={tr("总额", "Total")}><input className={`${inputCls} num`} inputMode="decimal" value={form.total} onChange={e => setForm({ ...form, total: e.target.value })} /></Field>
            <Field label={tr("单笔上限", "Per order")}><input className={`${inputCls} num`} inputMode="decimal" value={form.perOrder} onChange={e => setForm({ ...form, perOrder: e.target.value })} /></Field>
            <Field label={tr("每日上限", "Per day")}><input className={`${inputCls} num`} inputMode="decimal" value={form.daily} onChange={e => setForm({ ...form, daily: e.target.value })} /></Field>
            <Field label={tr("有效天数", "Days")}><input className={`${inputCls} num`} inputMode="numeric" value={form.days} onChange={e => setForm({ ...form, days: e.target.value })} /></Field>
          </div>
          <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label={tr("可以买的品类", "Categories it may buy")}>
            {ASSET_TYPES.map((t, i) => {
              const on = (form.types & (1 << i)) !== 0;
              return (
                <button key={t} type="button" aria-pressed={on} onClick={() => setForm({ ...form, types: form.types ^ (1 << i) || form.types })} className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[13px] ${on ? "border-ink bg-ink text-card" : "border-line text-mute"}`}>
                  <span className="size-2 rounded-full" style={{ background: ASSET_COLOR[t], opacity: on ? 1 : 0.4 }} />{assetLabel(t)}
                </button>
              );
            })}
          </div>
          <p className="mt-2 text-[12px] text-mute">{tr("金额单位均为人民币（¥ RMB）。超出任何一项上限，风控系统将自动拦截它的订单。", "Amounts are in RMB (¥). Any order exceeding a limit is automatically blocked.")}</p>
        </Step>

        <Step n={4} title={tr("给它转入人民币额度", "Fund its RMB balance")}>
          <p className="mb-2.5 max-w-2xl text-[12.5px] leading-relaxed text-ink-2">{tr("外部 Agent 下单时会从它自己的托管余额里扣款（受上方预授权额度卡上限约束）。只转入你愿意让它支配的 RMB 金额。", "The outside agent pays from its own escrow balance (bounded by your pre-auth card limits above). Only send what you are willing to let it spend.")}</p>
          <div className="flex flex-wrap items-end gap-3">
            <Field label={tr("转入金额（¥ RMB）", "Amount (¥ RMB)")}><input className={narrow} inputMode="decimal" value={fundAmount} onChange={e => setFundAmount(e.target.value)} /></Field>
            <Button tone="ghost" onClick={send} busy={busy === "fund"} disabled={busy !== null || cantSign || !wallet}>{tr("转入", "Send")}</Button>
          </div>
        </Step>
      </Pane>

      <Pane title={tr("已接入的外部 Agent", "Connected agents")} aside={<span className="num text-[12px] text-mute">{rows.length}</span>} bodyClass="p-0">
        {!owner ? <Empty>{tr("请先登录或切换身份，查看已授权的外部 Agent。", "Sign in or switch account to see the outside agents you have authorized.")}</Empty>
          : !list.data ? <Empty>{list.error ? tr(`读取失败：${list.error}`, `Could not read them: ${list.error}`) : tr("读取中…", "Loading…")}</Empty>
          : !rows.length ? <Empty>{tr("还没有。把「一句话接入」发给你的 Agent，它接入后会把托管账户 ID 交给你。", "None yet. Send your agent the one-line prompt under Connect; once connected it gives you its account ID.")}</Empty>
          : rows.map(r => (
            <button key={`${r.agentId}:${r.wallet}`} type="button" onClick={() => go(`/dev/authorize/${r.wallet.toLowerCase()}`)}
              className={`ledger-row block w-full px-4 py-3 text-left text-[12.5px] hover:bg-rule/60 ${sameAccount(r.wallet, wallet) ? "bg-rule/70" : ""}`}>
              <div className="flex items-center justify-between gap-2">
                <span className="num" title={r.wallet}>{r.wallet.slice(0, 8)}…{r.wallet.slice(-6)}</span>
                <span className={`stamp ${r.active ? "text-ok" : "text-mute"}`}>{r.active ? tr("生效中", "Active") : r.mandate.revoked ? tr("已撤销", "Revoked") : tr("已过期", "Expired")}</span>
              </div>
              <div className="mt-1.5 text-mute">Agent #{r.agentId} · {tr("人民币余额", "RMB balance")} <span className="num">{formatAmount(r.funds, r.mandate.settleAsset)}</span></div>
              {r.active && <div className="mt-2"><Meter label={tr("还能花", "Left")} remaining={r.left} total={r.mandate.totalLimit} asset={r.mandate.settleAsset} /></div>}
            </button>
          ))}
      </Pane>
    </>
  );
}
