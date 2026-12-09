// My computer (#/sell/node, external network): on the left, what has to be in place; on the right, hand a coding job to
// your own machine. Codex does it in a container there, on the owner's own plan, for the owner's account only.
import { useEffect, useState, type ReactNode } from "react";
import { buyOnce, freshSteps, stepLabel, type StepId } from "../lib/buy";
import { useAlipayMode } from "../../shell/lib/alipay";
import { formatAmount, lname } from "../../shell/lib/ledger";
import { useAction, usePoll } from "../../shell/lib/hooks";
import { getLang, tr } from "../../shell/lib/i18n";
import { DEMO_CREDIT_CLAIM, claimDemoCredit, loadSetup, ownsAgent, planJob, registerAgent, saveAgent, savedAgents, type AgentRole, type MySetup } from "../lib/mynode";
import { takeJobFiles } from "../lib/jobFiles";
import { updatePurchase, usePurchase } from "../lib/purchases";
import { setTypedAgentId } from "../lib/sell";
import { useIdentity } from "../../shell/lib/identity";
import { Empty, Page, Pane, Panes } from "../../shell/components/shell";
import { Button, Field, Hash, Notice, Seal, inputCls } from "../../shell/components/ui";

type MyListing = MySetup["listings"][number];

function Step({ n, done, title, children }: { n: number; done: boolean; title: string; children: ReactNode }) {
  return (
    <li className="border-b border-dashed border-line py-3.5 first:pt-0 last:border-b-0 last:pb-0">
      <div className="mb-2 flex items-center justify-between gap-3">
        <h3 className="text-[13.5px] font-semibold"><span className="num mr-2 text-mute">{n}</span>{title}</h3>
        <Seal tone={done ? "ok" : "mute"}>{done ? tr("完成", "Done") : tr("待办", "To do")}</Seal>
      </div>
      <div className="space-y-2 text-[12.5px] leading-relaxed text-ink-2">{children}</div>
    </li>
  );
}

/** Hand over a job, follow it, and read what came back. */
function JobPane({ listing, buyerId, ready, onPaid }: { listing: MyListing; buyerId: string; ready: string | null; onPaid: () => void }) {
  const { wallet } = useIdentity();
  const { task, attached, units: typedUnits, steps, busy, result, slot } = usePurchase(`plan:${listing.id}`);
  const [fileError, setFileError] = useState<string | null>(null);
  const set = (patch: Parameters<typeof updatePurchase>[1]) => updatePurchase(slot, patch);
  const units = typedUnits ?? 5;
  const cost = BigInt(listing.price ?? 0) * BigInt(units);
  const blocked = ready ?? (!listing.custom?.online ? tr("你的电脑现在离线，先启动节点", "Your computer is offline: start the node first")
    : !listing.custom.node?.harnesses?.codex ? tr("这台电脑没有开放 Codex", "This computer does not offer Codex")
    : !task.trim() ? tr("写下要做的事", "Say what should be done") : null);

  async function addFiles(list: FileList | null) {
    setFileError(null);
    const { files, skipped } = await takeJobFiles(attached, list);
    set(p => ({ attached: files }));
    if (skipped.length) setFileError(skipped.join(tr("；", "; ")));
  }

  async function submit() {
    if (!wallet || blocked) return;
    set({ busy: true, result: null, steps: freshSteps() });
    const onStep = (id: StepId, patch: object) => set(p => ({ steps: p.steps.map(s => (s.id === id ? { ...s, ...patch } : s)) }));
    try {
      set({ result: await buyOnce({ listingId: listing.id, buyerAgentId: BigInt(buyerId), input: planJob(task, attached), units, agentWallet: wallet, autoConfirm: false, ownerPays: true, onStep }) });
    } finally {
      set({ busy: false });
      onPaid();
    }
  }

  const output = result && !result.error ? (result.result as { text?: string; modelPaidBy?: string; artifacts?: { name: string; bytes: number; text?: string; base64?: string }[] }) : null;
  const save = (a: { name: string; text?: string; base64?: string }) => {
    const url = URL.createObjectURL(new Blob([a.text ?? Uint8Array.from(atob(a.base64 ?? ""), c => c.charCodeAt(0))]));
    Object.assign(document.createElement("a"), { href: url, download: a.name }).click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <Pane className="pane-fill" title={tr("派一个编程任务", "Send a coding job")}
      aside={<span className="truncate text-[12px] text-mute">{lname(listing)} · #{listing.ledgerListingId}</span>}
      footer={
        <div className="flex flex-wrap items-center justify-between gap-3">
          <span className="min-w-0 flex-1 basis-56 text-[12px] leading-snug text-mute">
            {blocked && !busy ? blocked : tr(`先托管 ${formatAmount(cost, listing.settleAsset)}，按实际分钟结算。最多签名 2 次：托管付款、签名取回结果。任务完成前不要刷新或关闭页面。`, `${formatAmount(cost, listing.settleAsset)} goes into escrow and you pay for the minutes used. Your account signs up to 2 times: payment into escrow, and a signature to collect the result. Keep this page open until the job is done.`)}
          </span>
          <Button tone="seal" busy={busy} disabled={!!blocked || !wallet} onClick={submit}>{busy ? tr("进行中…", "Working…") : tr("付款并开始", "Pay and start")}</Button>
        </div>
      }
      bodyClass="@container space-y-4 p-4">
      <Field label={tr("要做什么", "What should be done")} hint={tr("Codex 在你电脑的容器里用你的套餐完成，交付的文件写到 out/。它能联网，也看得到这次任务的临时登录令牌，所以只交给它你信任的内容。", "Codex does it in a container on your computer, on your plan, and writes deliverables to out/. It can reach the network and can see this job's temporary login token, so only give it content you trust.")}>
        <textarea rows={5} className={`${inputCls} leading-relaxed`} value={task} disabled={busy} onChange={e => set({ task: e.target.value })}
          placeholder={tr("例如：修好 in/stats.py 里的 median，把完整文件写到 out/stats.py，并写一个测试", "For example: fix median in in/stats.py, write the full file to out/stats.py, and add a test")} />
      </Field>
      <div className="grid gap-4 @[480px]:grid-cols-2">
        <Field label={tr("文件（可选）", "Files (optional)")} hint={tr("文本、Word 或 PDF，最多 8 个，合计不超过 8 MB。抽出正文后放进 in/，过长的会压缩", "Text, Word or PDF, up to 8 files, 8 MB in total. Text is extracted into in/, and compressed when it is long")}>
          <input type="file" multiple disabled={busy} accept=".txt,.md,.csv,.json,.log,.doc,.docx,.pdf,text/*" className="block w-full text-[12.5px] text-ink-2" onChange={e => { addFiles(e.target.files); e.target.value = ""; }} />
        </Field>
        <Field label={tr("最多用几分钟", "Minutes at most")} hint={tr("超时就停掉并全额退款", "If it runs out of time it is stopped and fully refunded")}>
          <input type="number" min={1} max={30} disabled={busy} className={`${inputCls} num`} value={units} onChange={e => set({ units: Math.max(1, Math.min(30, Math.floor(Number(e.target.value)) || 1)) })} />
        </Field>
      </div>
      {fileError && <Notice tone="error">{fileError}</Notice>}
      {attached.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {attached.map(f => (
            <li key={f.name} className="num flex items-center gap-1.5 rounded border border-line bg-paper px-2 py-0.5 text-[12px]">
              {f.name}
              <button type="button" disabled={busy} aria-label={tr(`移除 ${f.name}`, `Remove ${f.name}`)} className="text-mute hover:text-seal-deep" onClick={() => set(p => ({ attached: p.attached.filter(a => a.name !== f.name) }))}>×</button>
            </li>
          ))}
        </ul>
      )}
      {steps.some(s => s.status !== "idle") && (
        <ol className="divide-y divide-dashed divide-line rounded-lg border border-line bg-paper px-3.5">
          {steps.map((s, i) => (
            <li key={s.id} className="flex items-start gap-2.5 py-2 text-[12.5px]">
              <span className={`mt-1.5 size-2 shrink-0 rounded-full ${s.status === "done" ? "bg-ok" : s.status === "failed" ? "bg-seal-deep" : s.status === "running" ? "animate-pulse bg-wait" : "bg-line"}`} />
              <span className="w-32 shrink-0 font-semibold"><span className="num mr-1.5 text-mute">{i + 1}</span>{stepLabel(s.id)}</span>
              <span className="min-w-0 flex-1 break-words text-ink-2">{s.detail ?? (s.status === "running" ? "…" : "")}</span>
              {s.tx && <Hash value={s.tx} kind="tx" head={4} tail={3} />}
            </li>
          ))}
        </ol>
      )}
      {result?.error && <Notice tone="error">{result.error}</Notice>}
      {result?.checks && <div className="flex flex-wrap gap-2">{result.checks.map(c => <Seal key={c.label} tone={c.ok ? "ok" : "danger"}>{c.ok ? "✓" : "✗"} {c.label}</Seal>)}</div>}
      {output && result?.orderId !== undefined && (
        <div className="rounded-lg border border-line bg-paper p-3.5">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-3 text-[12.5px]">
            <span className="font-semibold">{output.modelPaidBy === "owner-plan" ? tr("Codex 用你的套餐完成了", "Done by Codex on your plan") : tr("交回的结果", "What came back")}</span>
            <a href={`#/order/${result.orderId}`} className="font-semibold text-seal underline underline-offset-2">{tr(`看过没问题，去确认订单 #${result.orderId} →`, `Looks right? Confirm order #${result.orderId} →`)}</a>
          </div>
          <div className="whitespace-pre-wrap text-[13px] leading-relaxed">{output.text}</div>
          {(output.artifacts ?? []).map(a => (
            <details key={a.name} className="mt-2 border-t border-dashed border-line pt-2">
              <summary className="flex cursor-pointer items-center justify-between gap-3 text-[12.5px]">
                <span className="num">{a.name}</span>
                <button type="button" className="text-seal underline underline-offset-2" onClick={e => { e.preventDefault(); save(a); }}>{tr("下载", "Download")}</button>
              </summary>
              {a.text !== undefined && <pre className="num mt-1.5 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-card p-2.5 text-[12px] text-ink-2">{a.text}</pre>}
            </details>
          ))}
        </div>
      )}
    </Pane>
  );
}

export function MyNodePage() {
  const { address, wallet, walletName } = useIdentity();
  const isMock = useAlipayMode() === "mock";
  const owner = address;
  const [ids, setIds] = useState({ seller: "", buyer: "" });
  useEffect(() => { setIds(owner ? savedAgents(owner) : { seller: "", buyer: "" }); }, [owner]);

  const setup = usePoll(async () => (owner ? { owner, ...(await loadSetup(owner)) } : null), [owner], 8000);
  const owned = usePoll(async () => (owner ? { owner, ...ids, sellerOk: await ownsAgent(owner, ids.seller), buyerOk: await ownsAgent(owner, ids.buyer) } : null), [owner, ids.seller, ids.buyer], 15000);
  const { busy, msg, act, clear } = useAction(() => { setup.refresh(); owned.refresh(); });

  // answers for another wallet or an id that has since been changed do not count
  const s = setup.data?.owner === owner ? setup.data : null;
  const o = owned.data?.owner === owner && owned.data?.seller === ids.seller && owned.data?.buyer === ids.buyer ? owned.data : null;
  const different = ids.seller !== ids.buyer;
  const listing = s?.listings[0];

  function keep(role: AgentRole, id: string) {
    if (!owner) return;
    saveAgent(owner, role, id);
    setIds(v => ({ ...v, [role]: id }));
    if (role === "seller") setTypedAgentId(id); // the listing form asks for the same id
  }

  const agentRow = (role: AgentRole, label: string, ok: boolean) => (
    <div>
      <label htmlFor={`agent-${role}`} className="mb-1 block font-semibold">{label}</label>
      <div className="flex gap-2">
        <input id={`agent-${role}`} className={`${inputCls} num py-1.5`} inputMode="numeric" placeholder={tr("已有就填编号", "ID, if you have one")} value={ids[role]} onChange={e => keep(role, e.target.value.trim())} />
        {!ids[role] && <Button tone="ghost" className="shrink-0" busy={busy === role} disabled={!wallet || busy !== null}
          onClick={() => act(role, tr("登记 Agent", "Register agent"), async () => keep(role, await registerAgent(wallet!, role)))}>{tr("登记一个", "Register one")}</Button>}
      </div>
      {ids[role] && o && !ok && <p className="mt-1 text-seal-deep">{tr("这个编号不在你的账户名下", "This agent does not belong to your account")}</p>}
    </div>
  );

  const ready = !s || !o ? tr("正在读取节点状态…", "Reading node status…")
    : !o.buyerOk ? tr("先登记下单用的 Agent", "Register the buyer agent first")
    : listing && ids.buyer === listing.sellerAgentId ? tr("下单和上架必须用两个不同的 Agent", "The buyer and the seller must be two different agents") : null;

  let body: ReactNode;
  if (!owner) body = (
    <Empty>
      <p className="mb-3">{tr("先连接节点主人的授权账户。节点只接受这个账户付款的套餐任务。", "Connect the signing account that owns your node. The node only takes plan jobs paid by that account.")}</p>
      <p className="text-mute">{tr("请在页面顶部登录你的账户。", "Sign in with your account in the header.")}</p>
    </Empty>
  );
  else body = (
    <Panes cols="minmax(300px, 380px) minmax(0, 1fr)">
      <Pane title={tr("开始前的准备", "Before you start")} aside={<span className="inline-flex items-center gap-2 text-[12px] text-mute">{walletName}<Hash value={owner} kind="address" /></span>}>
        <ol>
          <Step n={1} done={(s?.balance ?? 0n) > 0n} title={tr("担保押金与结算余额 (RMB ¥)", "Guarantee stake & settlement balance (RMB ¥)")}>
            <p className="num">{s ? formatAmount(s.balance, s.settleAsset) : "…"}</p>
            {isMock && s && s.balance < DEMO_CREDIT_CLAIM / 10n && <Button tone="ghost" busy={busy === "credit"} disabled={!wallet || busy !== null}
              onClick={() => act("credit", tr("领取体验额度", "Claim demo credit"), () => claimDemoCredit(wallet!, s.settleAsset))}>{tr(`领取 ${formatAmount(DEMO_CREDIT_CLAIM, s.settleAsset)}`, `Claim ${formatAmount(DEMO_CREDIT_CLAIM, s.settleAsset)}`)}</Button>}
            <p className="text-mute">{isMock ? tr("本地演示与沙箱体验额度，没有实际资金风险", "Demo settlement credit with no real-money risk") : tr("担保押金与结算余额保存在托管台账中", "Guarantee stake and settlement balance are held in the escrow ledger")}</p>
          </Step>
          <Step n={2} done={!!o?.sellerOk && !!o?.buyerOk && different} title={tr("两个 Agent，都在你的账户名下", "Two agents, both owned by your account")}>
            <p className="text-mute">{tr("平台风控不允许同一个 Agent 自己买自己，所以上架和下单各用一个。", "Platform policy does not let an agent buy from itself, so one sells and the other buys.")}</p>
            {agentRow("seller", tr("上架用的 Agent", "Seller agent"), !!o?.sellerOk)}
            {agentRow("buyer", tr("下单用的 Agent", "Buyer agent"), !!o?.buyerOk)}
            {ids.seller && !different && <p className="text-seal-deep">{tr("两个编号不能一样", "The two IDs must be different")}</p>}
          </Step>
          <Step n={3} done={!!listing} title={tr("把你的电脑上架", "List your computer")}>
            {listing ? <p>{lname(listing)} · <span className="num">#{listing.ledgerListingId}</span> · {listing.custom?.online ? tr("在线", "online") : tr("离线", "offline")}</p> : <>
              <p>{tr("在上架页点「其他类型」，选「算力 → 自己的电脑」，粘贴节点窗口里显示的节点 ID，再签名发布。", "On the listing page open “Other types”, choose “Compute → Your own computer”, paste the node ID shown in the node's window, then sign to publish.")}</p>
              <a href="#/sell/new" className="font-semibold text-seal underline underline-offset-2">{tr("去上架 →", "Go to the listing page →")}</a>
            </>}
          </Step>
        </ol>
      </Pane>
      {listing ? <JobPane key={`${owner}:${listing.id}`} listing={listing} buyerId={ids.buyer} ready={ready} onPaid={setup.refresh} />
        : <Pane className="pane-fill" title={tr("派一个编程任务", "Send a coding job")}><Empty>{s ? tr("左边三步都完成后，就可以在这里派任务。", "Finish the three steps on the left, then send jobs from here.") : tr("读取中…", "Loading…")}</Empty></Pane>}
    </Panes>
  );

  const readError = setup.error ?? owned.error;
  return (
    <Page back="/sell" title={tr("我的电脑", "My computer")} sub={getLang() === "en" ? "Your own coding plan, for your own account only" : "用你自己的编程套餐，只给你自己的账户用"}
      notice={msg || readError ? <div className="space-y-2">
        {msg && <Notice tone={msg.tone} onClose={clear}>{msg.text}</Notice>}
        {readError && <Notice tone="error">{tr(`读取失败：${readError}`, `Failed to read: ${readError}`)}</Notice>}
      </div> : undefined}>
      {body}
    </Page>
  );
}
