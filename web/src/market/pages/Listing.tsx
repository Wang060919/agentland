// The right-hand side of the market: one listing, on one page. What it is, the form that orders it, why it can
// be trusted and its technical details (both folded), and its orders at the foot. The purchase itself lives in
// market/lib/purchases.ts, so it survives looking at another listing and coming back.
import { useEffect, useRef, useState } from "react";
import { taskAuthMessage } from "@trust/receipt.mjs";
import { getOrderToken, requestAlipayRefund, type AlipayCheckoutResponse, type AlipayTradeStatus } from "../../shell/lib/alipay";
import { assetLabel, billingLabel, clock, formatAmount, getExchange, isZeroHash, ldesc, lname, read, unitOf, type CatalogItem } from "../../shell/lib/ledger";
import { demoListings, useDemo } from "../../shell/lib/demo";
import { loadCatalog, loadOrders } from "../../shell/lib/data";
import { usePoll } from "../../shell/lib/hooks";
import { count, getLang, pick, tr } from "../../shell/lib/i18n";
import { updatePurchase, usePurchase } from "../lib/purchases";
import { devSigner, signText, useIdentity } from "../../shell/lib/identity";
import { HOSTED_AGENT, useAccount } from "../../shell/lib/account";
import { buyerAgentFor, ownsAgent } from "../lib/mynode";
import { buyOnce, buyWithAlipay, freshSteps, stepLabel, type PaidResume, type StepId, type StepState } from "../lib/buy";
import { AlipayCheckoutModal } from "../components/AlipayCheckoutModal";
import { Empty, Pane } from "../../shell/components/shell";
import { Amount, AssetChip, Button, Hash, Notice, Seal, StatusSeal, inputCls } from "../../shell/components/ui";
import { AUDITOR_AGENT_ID, auditLabel, listAudits, runAudit } from "../../shell/lib/auditor";
import { ListingPicture } from "../components/ListingPicture";
import { ChatComposer, ComputeJob, InkworkComposer, ResultView, chatInput, computeInput, freshChat, freshCompute, freshInkwork, harnessLabel, inkworkInput, type ChatForm, type ComputeForm, type InkworkForm, type JobFile } from "../components/BuyForms";
import { PackageInput, packageInput } from "../components/CloudUpload";
import { PoseWorkout, freshPose, poseWorkoutInput, type PoseForm } from "../components/PoseWorkout";
import { fmtBytes, modelSummary, plainExample } from "../lib/cloud";
import { fileNote, jobFilePayload, takeJobFiles } from "../lib/jobFiles";

const HOSTED_SAMPLE = () => tr('{ "task": "帮我体检这份简历，目标岗位是产品经理", "files": [{ "name": "resume.txt", "text": "把简历全文贴在这里" }] }', '{ "task": "Check this resume for a product manager role", "files": [{ "name": "resume.txt", "text": "paste the resume here" }] }');
/** What a job on a seller's compute node looks like: a script with files, or a chat call to its own model. */
const NODE_SAMPLE = (jobs: string[] = []) => (jobs.includes("chat")
  ? tr('{ "kind": "chat", "messages": [{ "role": "user", "content": "用一句话介绍你自己" }] }', '{ "kind": "chat", "messages": [{ "role": "user", "content": "Introduce yourself in one sentence" }] }')
  : `{ "kind": "run", "runtime": "python", "code": "import csv\\nrows = list(csv.DictReader(open('in/sales.csv')))\\nprint(sum(int(r['amount']) for r in rows))", "files": [{ "name": "sales.csv", "text": "region,amount\\nEast,120\\nSouth,80" }] }`);
const sampleInput = (type?: string) => ({
  Model: tr('{ "prompt": "用 ubiquitous 造一个句子" }', '{ "prompt": "Write one example sentence with ubiquitous" }'),
  Physical: '{ "exercise": "squat", "reps": 12 }',
  Compute: '{ "job": "fine-tune", "minutes": 3 }',
  Data: tr('{ "query": "最近 7 天的世界事件" }', '{ "query": "world events in the last 7 days" }'),
  Skill: '{ "payload": {} }',
}[type ?? "Skill"] ?? "{}");
/** How much a metered order's own input asks for (reps to count, minutes to run), so the escrow can cover it. */
function askedUnits(unit: string | undefined, text: string): number | null {
  const field = unit === "verified-rep" ? "reps" : unit === "minute" ? "minutes" : null;
  if (!field) return null;
  try {
    const n = Number(JSON.parse(text)?.[field]);
    return Number.isInteger(n) && n >= 1 ? n : null;
  } catch { return null; }
}

/** The pose listing's orders only record a count. The camera session is a separate page, and it needs HTTPS. */
function PoseCoach() {
  const href = `https://${location.hostname}/coach`;
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-seal/40 bg-paper px-4 py-3">
      <div className="min-w-0">
        <div className="text-[13.5px] font-semibold">{tr("用摄像头做动作", "Use it with your camera")}</div>
        <p className="mt-1 max-w-xl text-[12.5px] leading-relaxed text-mute">{tr("订单只把次数记上账，不会打开镜头。到这里选一个动作，允许摄像头，对着做就行。", "An order only records a count. It does not open a camera. Pick an exercise here, allow the camera, and move.")}</p>
      </div>
      <a href={href} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center rounded-md bg-seal px-3.5 py-2 text-[13.5px] font-semibold text-card hover:bg-seal-deep">{tr("打开摄像头", "Open the camera")}</a>
    </div>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-dashed border-line py-2.5 text-[13.5px] last:border-0">
      <span className="shrink-0 text-mute">{k}</span>
      <span className="text-right">{children}</span>
    </div>
  );
}

function Pipeline({ steps }: { steps: StepState[] }) {
  return (
    <ol className="grid grid-cols-2 gap-2 @[440px]:grid-cols-3 @[840px]:grid-cols-6">
      {steps.map((s, i) => {
        const color = { idle: "var(--color-line)", running: "var(--color-wait)", done: "var(--color-ok)", failed: "var(--color-seal-deep)" }[s.status];
        return (
          <li key={s.id} className={`rounded-lg border bg-paper p-2.5 ${s.status === "running" ? "step-running" : ""}`} style={{ borderColor: s.status === "idle" ? "var(--color-line)" : color }}>
            <div className="flex items-center gap-1.5 text-[12.5px] font-semibold">
              <span className="dot size-2 rounded-full" style={{ background: color }} />
              <span className="num text-mute">{i + 1}</span>{stepLabel(s.id)}
            </div>
            <div className="mt-1 min-h-[2.4em] text-[11.5px] leading-snug text-ink-2">{s.detail ?? (s.status === "idle" ? tr("等待", "Waiting") : "")}</div>
            {(s.ms !== undefined || s.tx) && (
              <div className="mt-1 flex items-center justify-between text-[11px] text-mute">
                {s.ms !== undefined && <span className="num">{s.ms} ms</span>}
                {s.tx && <Hash value={s.tx} kind="tx" head={4} tail={3} />}
              </div>
            )}
          </li>
        );
      })}
    </ol>
  );
}

function RecordedListing({ listing }: { listing: CatalogItem }) {
  const sold = Number(listing.reputation?.totalSold ?? 0);
  const lost = Number(listing.reputation?.challengesLost ?? 0);
  const quality = listing.reputation ? listing.reputation.qualityScoreBps / 100 : null;
  return (
    <Pane title={lname(listing)} aside={<AssetChip type={listing.assetType} />} bodyClass="space-y-4 p-5">
      <Notice>
        {tr("这是录好的商品，不能在这里真下单。", "This listing is from the recording. It cannot be bought from this page.")}
        {" "}
        <a href="#/world" className="font-semibold text-seal underline underline-offset-2">{tr("去办公室把这一幕放完", "Play the scene in the office")}</a>
      </Notice>
      <p className="max-w-xl text-[14px] leading-relaxed text-ink-2">{ldesc(listing)}</p>
      <div className="rounded-lg border border-line px-4">
        <Row k={tr("价格", "Price")}><Amount value={listing.price} asset={listing.settleAsset} /> / {unitOf(listing)}</Row>
        <Row k={tr("押金", "Stake")}><Amount value={listing.stake} asset={listing.settleAsset} /></Row>
        <Row k={tr("卖家信誉", "Seller reputation")}>{sold + lost > 0 ? `${quality}%` : tr("暂无成交", "No sales yet")}{lost > 0 ? tr("，被抓过作假", ", caught cheating") : ""}</Row>
      </div>
    </Pane>
  );
}

/** The page is one page now. The old addresses still open it: /buy at the order form, /orders at its orders. */
export type ListingTab = "overview" | "buy" | "orders";

export function ListingDetail({ id, tab, initialListing }: { id: string; tab: ListingTab; initialListing?: CatalogItem }) {
  const [demo] = useDemo();
  const recorded = demo ? demoListings().find(l => l.id === id) : undefined;
  const identity = useIdentity();
  const account = useAccount();
  const catalog = usePoll(loadCatalog, [id], 6000);
  const listing = catalog.data?.listings.find(l => l.id === id) ?? initialListing;
  const canary = usePoll(async () => (listing?.ledgerListingId ? read<string>("canaryRoot", [BigInt(listing.ledgerListingId)]) : null), [listing?.ledgerListingId]);
  const orders = usePoll(() => loadOrders(), [id], 6000);
  const audits = usePoll(() => listAudits(), [id], 4000);
  const myAudits = (audits.data?.audits ?? []).filter(a => a.listingId === id).slice(0, 4);
  const probeSet = audits.data?.sets.find(s => s.listingId === id);
  const [auditing, setAuditing] = useState(false);
  const [auditMsg, setAuditMsg] = useState<string | null>(null);
  const mine = (orders.data?.rows ?? []).filter(o => listing && String(o.listingId) === listing.ledgerListingId);

  const { input, task, attached, units: unitsRaw, autoConfirm, form, steps, busy, result, slot } = usePurchase(id);
  const set = (patch: Parameters<typeof updatePurchase>[1]) => updatePurchase(slot, patch);
  const [attachNote, setAttachNote] = useState<string | null>(null);
  const attachInput = useRef<HTMLInputElement>(null);
  // the buyer's own model key, for an agent job on a computer: kept in this page only, sent with the paid request once
  const [apiKey, setApiKey] = useState("");
  const [packageFiles, setPackageFiles] = useState<Record<string, File | null>>({});
  const [poseVideo, setPoseVideo] = useState<File | null>(null);
  const [alipayPrompt, setAlipayPrompt] = useState<{
    checkout: Partial<AlipayCheckoutResponse>;
    resolve: (s: AlipayTradeStatus) => void;
    reject: (e: Error) => void;
  } | null>(null);
  const alipayPromptRef = useRef<typeof alipayPrompt>(null);
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  useEffect(() => {
    const activeSlot = slot;
    return () => {
      const pending = alipayPromptRef.current;
      if (pending) {
        alipayPromptRef.current = null;
        pending.reject(new Error(tr("离开页面，已取消支付宝付款", "Navigated away; Alipay payment cancelled")));
        updatePurchase(activeSlot, { busy: false });
        if (mountedRef.current) setAlipayPrompt(null);
      }
    };
  }, [slot]);
  const buyAt = useRef<HTMLDivElement>(null), ordersAt = useRef<HTMLDivElement>(null);
  const shown = !!listing && !recorded;
  useEffect(() => {
    if (!shown || tab === "overview") return;
    (tab === "buy" ? buyAt : ordersAt).current?.scrollIntoView({ block: "start" });
  }, [tab, shown]);

  if (recorded) return <RecordedListing listing={recorded} />;
  if (!listing && catalog.error) return <Pane><Notice tone="error">{catalog.error}</Notice></Pane>;
  if (!listing) return <Pane><Empty>{catalog.loading ? tr("读取中…", "Loading…") : tr("没有这个商品，可能已经下架", "Listing not found; it may have been taken down")}</Empty></Pane>;
  const hosted = listing.custom?.kind === "agent";
  const node = listing.custom?.kind === "node" ? listing.custom : null;
  const cloud = listing.custom?.kind === "cloud" ? listing.custom : null;
  const perAction = listing.unit === "verified-rep";
  // which form the buyer fills in: a computer job, a question for a language model, a pose workout, a model package's input, or JSON
  const computer = !!node && (node.jobs ?? []).includes("run");
  const chat = (cloud?.model?.kind === "gguf") || (!!node && (node.jobs ?? []).includes("chat")) || (listing.custom?.kind === "endpoint" && listing.custom.protocol === "openai");
  const pkg = cloud?.model?.kind === "package" ? cloud.model : null;
  const posePkg = pkg?.task === "pose";
  const poseGym = listing.id === "pose-live-gym" || (listing.id === "pose-session" && listing.unit === "minute");
  const isPose = poseGym || posePkg;
  const isInkwork = listing.id === "inkwork-drawing" || listing.provider === "inkwork";
  const liveGym = !poseGym && (listing.id === "pose-session" || posePkg)
    ? (catalog.data?.listings ?? []).find(l => l.active && l.id === "pose-live-gym")
    : undefined;
  const metered = hosted || listing.pricingModel === "PerMinute" || listing.assetType === "Physical" || (!!cloud && perAction);
  const computeForm: ComputeForm = { ...freshCompute(node ?? undefined), ...(form.compute ?? {}) };
  const chatForm: ChatForm = { ...freshChat(), ...(form.chat ?? {}) };
  const poseForm: PoseForm = { ...freshPose(), ...(form.pose ?? {}) };
  const inkworkForm: InkworkForm = { ...freshInkwork(), ...(form.inkwork ?? {}) };
  const jobFiles: JobFile[] = form.files ?? [];
  const packageText: string = form.packageText ?? JSON.stringify(plainExample(pkg?.example), null, 2);
  // a fixed deliverable (a data pack, a weights licence): there is nothing to ask for, you just receive it
  const fixed = listing.custom?.kind === "text" || listing.custom?.kind === "weights";
  // The same seller's other ways of selling the same model. Only this seller's: a fingerprint is what a seller
  // declares, and an impostor can declare anybody's.
  const sameModel = listing.assetType === "Model" ? (catalog.data?.listings ?? []).filter(l => l.id !== listing.id && l.active && l.assetType === "Model" && l.providerAgentId === listing.providerAgentId && !!l.fingerprint && l.fingerprint === listing.fingerprint) : [];
  const inputText = fixed ? "{}" : input ?? (hosted ? HOSTED_SAMPLE() : node ? NODE_SAMPLE(node.jobs) : sampleInput(listing.assetType));
  // When the input says how much it needs (12 reps, 3 minutes), the quantity follows it until the buyer sets one:
  // the seller is paid for at most what was escrowed, so too small an escrow cannot buy what was asked for.
  const asked = metered && !hosted && !node && !cloud && !isPose ? askedUnits(listing.unit, inputText) : null;
  const defaultPoseUnits = poseGym ? 15 : posePkg && perAction ? 250 : 1;
  const units = unitsRaw ?? (isPose ? defaultPoseUnits : hosted || node || (cloud && perAction) ? listing.custom?.defaultUnits ?? (hosted ? 8 : 1) : asked ?? 1);
  const amount = listing.price ? BigInt(listing.price) * BigInt(units) : 0n;
  const sold = Number(listing.reputation?.totalSold ?? 0);
  const lost = Number(listing.reputation?.challengesLost ?? 0);
  const hasCanary = !!canary.data && !isZeroHash(canary.data);
  // Who buys: the agent you act as, paid from your own account. One exception keeps the local demo's story: the
  // hosted agent's owner (or its session account) lets the session account spend the hosted agent's signed budget,
  // which only works locally, where the page holds that account's demo key (on external networks only the agent service does).
  const local = identity.mode === "local";
  const viaMandate = local && (identity.role === "agent" || (identity.role === "owner" && account.current === HOSTED_AGENT));
  const buyer = viaMandate ? HOSTED_AGENT : account.current;
  const buyerWallet = viaMandate ? devSigner("agent") : identity.wallet;
  const buyerProblem = !identity.address ? tr("先连接账户", "Connect an account first")
    : !account.ready ? tr("正在读你名下的 Agent…", "Reading which agents you own…")
    : identity.mode === "account" ? tr("这个账户名下还没有 Agent：下单时会先为你登记一个", "This account owns no agent yet: one is registered for you when you order")
    : tr("这个账户名下没有 Agent：在左下角的账户菜单里加入一个，或去「卖家 → 我的电脑」注册", "This account owns no agent: add one in the account menu at the bottom left, or register one under Sell → My computer");

  async function attach(list: FileList | null) {
    const { files, skipped } = await takeJobFiles(attached, list);
    set({ attached: files });
    setAttachNote(skipped.length ? skipped.join(tr("；", "; ")) : null);
  }

  async function parseOrderInput(): Promise<{ parsed: unknown; secrets?: Record<string, string> } | null> {
    let parsed: unknown, secrets: Record<string, string> | undefined;
    const refuse = (error: string) => { set({ result: { error } }); return null; };
    if (hosted) {
      if (!task.trim()) return refuse(tr("先写清楚要它做什么", "Say what you want done first"));
      parsed = { task: task.trim(), ...(attached.length && { files: attached.map(jobFilePayload) }) };
    } else if (computer) {
      const job = computeInput(computeForm, jobFiles, apiKey);
      if (typeof job === "string") return refuse(job);
      ({ input: parsed, secrets } = job);
    } else if (chat) {
      const ask = chatInput(chatForm, listing!);
      if (typeof ask === "string") return refuse(ask);
      parsed = ask;
    } else if (isPose) {
      try { parsed = await poseWorkoutInput(poseForm, poseVideo, { perMinute: poseGym }); } catch (e: any) { return refuse(e.message); }
    } else if (isInkwork) {
      const ask = inkworkInput(inkworkForm);
      if (typeof ask === "string") return refuse(ask);
      parsed = ask;
    } else if (pkg) {
      try { parsed = await packageInput(packageText, packageFiles); } catch (e: any) { return refuse(e.message); }
    } else {
      try { parsed = JSON.parse(inputText); } catch { return refuse(tr("输入不是合法 JSON", "Input is not valid JSON")); }
      if (asked && units < asked) return refuse(listing!.unit === "minute"
        ? tr(`输入里要跑 ${asked} 分钟，预付只够 ${units} 分钟：把购买数量调到 ${asked}，或者改小输入里的 minutes`, `The input asks for ${asked} minutes but the escrow covers ${units}: set the quantity to ${asked}, or lower minutes in the input`)
        : tr(`输入里要数 ${asked} 次，预付只够 ${units} 次：把购买数量调到 ${asked}，或者改小输入里的 reps`, `The input asks for ${asked} reps but the escrow covers ${units}: set the quantity to ${asked}, or lower reps in the input`));
    }
    return { parsed, secrets };
  }

  async function buy() {
    const built = await parseOrderInput();
    if (!built) return;
    const { parsed, secrets } = built;
    // A connected wallet that owns no agent yet still buys for itself: it gets an agent of its own first.
    let buyerId = buyer;
    if (!buyerId && !viaMandate && identity.mode === "account" && buyerWallet) {
      try { buyerId = String(await buyerAgentFor(buyerWallet)); }
      catch (e: any) { set({ result: { error: e.message } }); return; }
    }
    if (!buyerId || !buyerWallet) { set({ result: { error: buyerProblem } }); return; }
    // An owner who pays has to own the agent right now, as the ledger says (read fresh, not from memory).
    if (!viaMandate && !(identity.address && await ownsAgent(identity.address, buyerId).catch(() => false))) {
      set({ result: { error: tr(`这个账户不是 Agent #${buyerId} 的主人，不能替它下单`, `This account does not own Agent #${buyerId}, so it cannot order for it`) } }); return;
    }
    set({ busy: true, result: null, steps: freshSteps() });
    const onStep = (sid: StepId, patch: Partial<StepState>) => set(p => ({ steps: p.steps.map(s => (s.id === sid ? { ...s, ...patch } : s)) }));
    const out = await buyOnce({ listingId: listing!.id, buyerAgentId: BigInt(buyerId), input: parsed, units, agentWallet: buyerWallet, autoConfirm, ownerPays: !viaMandate, secrets, onStep });
    set({ busy: false, result: out });
    catalog.refresh();
    orders.refresh();
  }

  async function buyDirectAlipay(resumeOverride?: PaidResume) {
    let parsed: unknown;
    let secrets: Record<string, string> | undefined;
    if (resumeOverride) {
      parsed = resumeOverride.input;
      secrets = resumeOverride.secrets;
    } else {
      const built = await parseOrderInput();
      if (!built) return;
      ({ parsed, secrets } = built);
    }
    set({ busy: true, result: null, ...(resumeOverride ? {} : { steps: freshSteps() }) });
    const onStep = (sid: StepId, patch: Partial<StepState>) => set(p => ({ steps: p.steps.map(s => (s.id === sid ? { ...s, ...patch } : s)) }));
    const out = await buyWithAlipay({
      listingId: resumeOverride?.listingId ?? listing!.id,
      buyerAgentId: resumeOverride?.buyerAgentId ?? (buyer ?? HOSTED_AGENT),
      operator: buyerWallet?.account?.accountId ?? buyerWallet?.account?.address ?? null,
      signer: buyerWallet,
      assetType: listing!.assetType,
      input: parsed,
      units: resumeOverride?.units ?? units,
      autoConfirm,
      secrets,
      resume: resumeOverride ?? null,
      awaitPayment: checkout => new Promise<AlipayTradeStatus>((resolve, reject) => {
        const entry = { checkout, resolve, reject };
        alipayPromptRef.current = entry;
        setAlipayPrompt(entry);
      }),
      onStep,
    });
    set({ busy: false, result: out });
    catalog.refresh();
    orders.refresh();
  }

  async function refundPaidResume(resume: PaidResume) {
    set({ busy: true });
    try {
      const orderId = resume.alipayOrderId ?? (resume.paid.orderId != null ? String(resume.paid.orderId) : undefined);
      const taskToken = orderId ? resume.taskToken ?? getOrderToken(orderId) : undefined;
      const signature = !taskToken && buyerWallet
        ? await signText(buyerWallet, taskAuthMessage(await getExchange(), orderId ?? resume.paid.outTradeNo))
        : undefined;
      const res = await requestAlipayRefund({
        ...(orderId && { orderId }),
        outTradeNo: resume.paid.outTradeNo,
        reason: "buyer_request",
        ...(taskToken && { taskToken }),
        ...(signature && { signature }),
      });
      if (res?.pendingManual || res?.pending) {
        const pendingMsg = res?.pendingManual
          ? tr(`已暂停续单：该笔交易需通过商家后台核对退款（${resume.paid.outTradeNo}）`, `Stopped retry: refund requires merchant portal handling (${resume.paid.outTradeNo})`)
          : tr(`已暂停续单：退款结果待核对，请勿重复重试（${resume.paid.outTradeNo}）`, `Stopped retry: refund outcome pending verification; do not retry (${resume.paid.outTradeNo})`);
        set({
          busy: false,
          result: {
            error: pendingMsg,
            refundOutcome: { status: "pending", outTradeNo: resume.paid.outTradeNo, ...(orderId && { orderId }), message: pendingMsg },
          },
        });
        return;
      }
      if (!res?.ok) throw new Error(res?.reason || res?.message || res?.error || tr("退款请求未成功", "Refund failed"));
      const refundedMsg = res?.fallbackCredit
        ? tr(`已取消续单并退回至平台子账本（商户单号 ${resume.paid.outTradeNo}）`, `Cancelled retry and credited sub-ledger (Trade ${resume.paid.outTradeNo})`)
        : tr(`已取消续单并提交退款（商户单号 ${resume.paid.outTradeNo}）`, `Cancelled resume and requested refund (Trade ${resume.paid.outTradeNo})`);
      set({
        busy: false,
        result: {
          error: refundedMsg,
          refundOutcome: { status: "refunded", outTradeNo: resume.paid.outTradeNo, ...(orderId && { orderId }), message: refundedMsg },
        },
      });
    } catch (e: any) {
      const body = e?.body;
      const errPending = Boolean(
        body?.pending ||
          body?.pendingManual ||
          body?.error === "refund_pending" ||
          body?.error === "refund_ambiguous_retry",
      );
      if (errPending) {
        const orderId = resume.alipayOrderId ?? (resume.paid.orderId != null ? String(resume.paid.orderId) : undefined);
        const pendingMsg = String(body?.message || e?.message || tr("退款结果待核对，请勿重复重试", "Refund pending verification"));
        set({
          busy: false,
          result: {
            error: pendingMsg,
            refundOutcome: { status: "pending", outTradeNo: resume.paid.outTradeNo, ...(orderId && { orderId }), message: pendingMsg },
          },
        });
        return;
      }
      set({ busy: false, result: { ...result, error: e?.message || String(e), paidResume: resume } });
    }
  }

  async function audit() {
    setAuditing(true); setAuditMsg(null);
    const r = await runAudit(id).catch((e: Error) => ({ ok: false, error: e.message }) as { ok: boolean; audit?: undefined; error: string });
    setAuditMsg(r.audit ? `${auditLabel(r.audit.status).text} (${tr("订单", "order")} #${r.audit.orderId})` : pick(r.error));
    setAuditing(false); audits.refresh(); catalog.refresh(); orders.refresh();
  }

  const paused = listing.active === false; // an old link can still open it; the gateway would refuse the order
  // a connected wallet with no agent may still buy: an agent is registered for it on the way
  const canBuy = !!buyer || (identity.mode === "account" && !!identity.wallet && account.ready);
  const buyingAs = buyer ? <div className="text-[12px] text-mute">{tr(`以 Agent #${buyer} 的身份下单`, `Ordering as Agent #${buyer}`)}{viaMandate ? tr("（预授权额度卡内付款）", " (pays within the pre-auth card)") : tr("（当前结算账户付款）", " (pays from your account)")}</div> : <div className="text-[12px] text-seal-deep">{buyerProblem}</div>;
  const started = busy || steps.some(st => st.status !== "idle");

  return (
    <section className="pane flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-card">
      <header className="shrink-0 border-b border-line px-5 py-3.5">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
          <ListingPicture l={listing} size="lg" />
          <div className="min-w-0 flex-1 basis-64">
            <div className="flex flex-wrap items-center gap-2">
              <a href="#/market" className="text-[12.5px] font-semibold text-seal underline underline-offset-2">{tr("← 返回看板", "← Charts")}</a>
              <AssetChip type={listing.assetType} />
              <span className="stamp text-[var(--color-alipay)]">{tr("支付宝担保交易", "Alipay Escrow")}</span>
              {hosted && <Seal tone="ok" title={tr("技能包只在服务端：买家交出整件任务，由卖家的 Agent 在隔离工作区里完成，按实际步数收费", "The skill pack stays server-side: buyers hand over a whole task, the seller's agent does it in an isolated workspace, charged per step used")}>{tr("云端 Agent 托管", "Hosted agent")}</Seal>}
              {paused && <Seal tone="mute">{tr("已下架", "Paused")}</Seal>}
              {node && <Seal tone={node.online ? "ok" : "mute"}>{node.online ? tr("节点在线", "Node online") : tr("节点离线", "Node offline")}</Seal>}
              {cloud && <Seal tone={cloud.online ? "ok" : "mute"} title={tr("卖家上传的模型，由平台的推理云运行", "Uploaded by the seller, run by the platform's model cloud")}>{cloud.online ? tr("平台托管 · 可用", "Hosted · available") : tr("平台托管 · 不可用", "Hosted · unavailable")}</Seal>}
            </div>
            <h2 className="mt-1 text-[21px] font-bold leading-tight">{lname(listing)}</h2>
          </div>
          <div className="flex items-center gap-4">
            <div className="whitespace-nowrap">
              <Amount value={listing.price} asset={listing.settleAsset} className="text-[20px] font-bold" />
              <span className="text-[13px] text-mute"> / {unitOf(listing)}</span>
            </div>
          </div>
        </div>
      </header>

      <div className="pane-body @container min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {listing.id === "pose-session" && <div className="px-5 pt-4"><PoseCoach /></div>}

        {/* what it is */}
        <div className="px-5 pt-4">
          <p className="max-w-3xl text-[14px] leading-relaxed text-ink-2">{ldesc(listing)}</p>
          <p className="mt-1.5 flex flex-wrap gap-x-2 text-[12px] text-mute">
            <span>{assetLabel(listing.assetType)}</span><span aria-hidden>·</span>
            <span>{billingLabel(listing)}</span><span aria-hidden>·</span>
            <span>{tr(`调用 ${sold} 次`, `${count(sold, "call")}`)}</span><span aria-hidden>·</span>
            <span>{tr(`卖家 Agent #${listing.providerAgentId}`, `Seller agent #${listing.providerAgentId}`)}</span>
          </p>
        </div>

        {/* order it */}
        <div ref={buyAt} className="space-y-4 p-5">
            {paused && <Notice>{tr("卖家已经把它下架，现在不能下单。之前的订单不受影响。", "The seller has paused this listing, so it cannot be ordered right now. Earlier orders are not affected.")}</Notice>}
            <p className="text-[12.5px] text-mute">{tr("支持支付宝直接扫码担保购买（按实际用量扣款，未用按通道规则退回原路或平台子账本，AI Pay 协议单需商户后台人工退款），也可由 Agent 在预授权额度卡范围内直接下单。", "Pay directly via Alipay Escrow (pay for actual usage; unused returns via cashier refund or platform credit sub-ledger, AI Pay orders via merchant console), or let your Agent order within its pre-auth card.")}</p>
          {hosted ? (
            <div className="grid gap-5 @[600px]:grid-cols-[minmax(0,1fr)_290px]">
              <div className="space-y-3">
                <label className="block">
                  <span className="mb-1 block text-[12.5px] font-semibold text-ink-2">{tr("要它做什么", "What should it do?")}</span>
                  <textarea id="hosted-task" value={task} onChange={e => set({ task: e.target.value })} rows={4} className={`${inputCls} text-[13.5px] leading-relaxed`}
                    placeholder={tr("把这件事写完整：它看不到你这边的对话，也碰不到你的电脑，只有这段话和你附上的文件。", "Describe the whole job. It cannot see your conversation or your computer, only this text and the files you attach.")} />
                </label>
                <div>
                  <div className="mb-1 flex items-center justify-between text-[12.5px]"><span className="font-semibold text-ink-2">{tr("附上文件", "Attach files")}</span><span className="text-[11.5px] text-mute">{tr("文本、Word 或 PDF，最多 8 个，合计不超过 8 MB", "Text, Word or PDF, up to 8 files, 8 MB in total")}</span></div>
                  {attached.length > 0 && (
                    <ul className="mb-2 divide-y divide-line rounded-lg border border-line text-[12.5px]">
                      {attached.map(f => (
                        <li key={f.name} className="flex items-center justify-between gap-3 px-3 py-1.5">
                          <span className="min-w-0 truncate"><span className="num">{f.name}</span> <span className="text-mute">· {(f.bytes / 1024).toFixed(1)} KB{fileNote(f) === "extract" ? tr(" · 下单时抽出正文", " · text extracted when you order") : fileNote(f) === "compress" ? tr(" · 下单时压缩", " · compressed when you order") : ""}</span></span>
                          <button type="button" className="shrink-0 text-mute hover:text-seal-deep" onClick={() => set({ attached: attached.filter(x => x.name !== f.name) })}>{tr("移除", "Remove")}</button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <Button tone="ghost" onClick={() => attachInput.current?.click()}>{tr("选择文件", "Choose files")}</Button>
                  <input ref={attachInput} id="hosted-files" type="file" multiple accept=".txt,.md,.csv,.json,.log,.doc,.docx,.pdf,text/*" className="hidden" onChange={e => { attach(e.target.files); e.target.value = ""; }} />
                  {attachNote && <p className="mt-1.5 text-[11.5px] text-seal-deep">{tr("没有加入：", "Not added: ")}{attachNote}</p>}
                  <p className="mt-1.5 text-[11.5px] leading-snug text-mute">{tr("Word 和 PDF 由网关抽出正文。正文超过 200 KB 时先压缩，再交给 Agent。", "The gateway extracts the text of Word and PDF files. Text over 200 KB is compressed before the agent reads it.")}</p>
                </div>
              </div>
              <div className="space-y-2.5 rounded-lg bg-paper p-3.5 text-[12.5px] text-ink-2">
                <label className="flex items-center justify-between gap-3">
                  <span className="whitespace-nowrap font-semibold">{tr("步数预算", "Step budget")}</span>
                  <input id="hosted-steps" type="number" min={1} max={40} value={units} onChange={e => set({ units: Math.max(1, Math.min(40, Number(e.target.value) || 1)) })} className={`${inputCls} num !w-20 text-right`} />
                </label>
                <div className="flex justify-between"><span>{tr("每步", "Per step")}</span><Amount value={listing.price} asset={listing.settleAsset} /></div>
                <div className="flex justify-between border-t border-dashed border-line pt-2 font-semibold text-ink"><span>{tr("本单预付（最多花这么多）", "Escrow, your maximum")}</span><Amount value={amount} asset={listing.settleAsset} className="whitespace-nowrap" /></div>
                <ul className="space-y-1 text-[11.5px] leading-snug text-mute">
                  <li>{tr("按实际用掉的步数收费。未用金额按付款方式处理：支付宝收银台按退款结果原路退回或退至平台子账本（结果异常时进入待核对），托管台账释放余额，AI 付通过商家后台处理。", "Charges are based on steps used. Unused funds follow the payment rail: Alipay Checkout refunds to source or platform sub-ledger per gateway response (reconciled if ambiguous), the escrow ledger releases funds, and AI Pay refunds are handled in the merchant portal.")}</li>
                  <li>{tr("步数用完仍未交付、执行失败或任务取消时，未交付的工作不收费，款项按对应付款方式退款或释放。", "If the step budget runs out before delivery, the task fails, or you cancel, undelivered work is free of charge. Funds follow the refund or release process for your payment method.")}</li>
                  <li>{tr(`卖家建议 ${listing.custom?.defaultUnits ?? 8} 步`, `The seller suggests ${count(listing.custom?.defaultUnits ?? 8, "step")}`)}</li>
                </ul>
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={autoConfirm} onChange={e => set({ autoConfirm: e.target.checked })} />
                  {tr("回执 4 项全过就自动验收，不用再签名", "If all 4 checks pass, accept it without another signature")}
                </label>
                {buyingAs}
                <div className="space-y-2">
                  <button type="button" onClick={() => buyDirectAlipay()} disabled={paused || busy || Boolean(result?.paidResume)} className="flex w-full items-center justify-center gap-2 rounded-md bg-[var(--color-alipay)] px-3.5 py-2 text-[13.5px] font-bold text-white hover:opacity-95 disabled:opacity-45">
                    {busy ? tr("支付宝担保执行中…", "Running in Alipay escrow…") : tr("支付宝扫码担保购买", "Buy with Alipay Escrow")}
                  </button>
                  {canBuy && <Button tone="ghost" onClick={buy} busy={busy} disabled={paused || !canBuy} className="w-full">{tr("使用 Agent 预授权额度下单", "Order via Agent Pre-Auth Card")}</Button>}
                </div>
              </div>
            </div>
          ) : (
          <div className={`grid gap-4 ${isPose ? "" : "@[600px]:grid-cols-[minmax(0,1fr)_240px]"}`}>
            {liveGym && (() => {
              const unitStr = liveGym.price ? formatAmount(liveGym.price, liveGym.settleAsset) : "¥0.05";
              const pack15Str = liveGym.price ? formatAmount(BigInt(liveGym.price) * 15n, liveGym.settleAsset) : "¥0.75";
              return (
                <div className={`${isPose ? "" : "@[600px]:col-span-2"} flex flex-wrap items-center justify-between gap-3 rounded-lg border border-ok/40 bg-ok/10 px-3.5 py-2.5 text-[12.5px] text-ink-2`}>
                  <span>{tr(`推荐按分钟畅练版：${unitStr}/分钟（15 分钟仅 ${pack15Str}），课内深蹲、俯卧撑等全动作不限次数，练完按实际分钟结算，未用按通道规则退回（沙箱不支持部分退款时记入平台子账本）。`, `Recommended per-minute gym: ${unitStr}/min (15 min for ${pack15Str}) with unlimited reps across all exercises; pay only for minutes used, unused refunded per channel rules (or credited to platform sub-ledger in sandbox).`)}</span>
                  <a href={`#/listing/${encodeURIComponent(liveGym.id)}/buy`} className="shrink-0 rounded-md bg-seal px-3 py-1.5 font-semibold text-card hover:bg-seal-deep">{tr("去按分钟畅练健身房 →", "Switch to per-minute gym →")}</a>
                </div>
              );
            })()}
            {fixed
              ? <div className="rounded-lg border border-line bg-paper p-3.5 text-[13px] leading-relaxed text-ink-2">{listing.custom?.kind === "weights" ? tr("付款后拿到下载地址和授权条款。下载下来的文件，SHA-256 应该和这个商品的能力指纹一致。", "After payment you receive the download link and the licence terms. The downloaded file's SHA-256 should equal this listing's verifiable fingerprint.") : tr("付款后一次拿到全文，不用填任何内容。", "After payment you receive the full text; there is nothing to fill in.")}</div>
              : computer && node ? <ComputeJob node={node} form={computeForm} onForm={p => set(s => ({ form: { ...s.form, compute: { ...computeForm, ...(s.form.compute ?? {}), ...p } } }))} files={jobFiles} onFiles={f => set(s => ({ form: { ...s.form, files: f } }))} apiKey={apiKey} onApiKey={setApiKey} />
              : chat ? <ChatComposer form={chatForm} onForm={p => set(s => ({ form: { ...s.form, chat: { ...chatForm, ...(s.form.chat ?? {}), ...p } } }))} />
              : isPose ? <PoseWorkout perMinute={poseGym} form={poseForm} onForm={p => set(s => ({ form: { ...s.form, pose: { ...poseForm, ...(s.form.pose ?? {}), ...p } } }))} videoFile={poseVideo} onVideoFile={setPoseVideo} />
              : isInkwork ? <InkworkComposer form={inkworkForm} onForm={p => set(s => ({ form: { ...s.form, inkwork: { ...inkworkForm, ...(s.form.inkwork ?? {}), ...p } } }))} />
              : pkg ? <PackageInput example={pkg.example} value={packageText} onChange={v => set(s => ({ form: { ...s.form, packageText: v } }))} files={packageFiles} onFiles={setPackageFiles} />
              : <textarea value={inputText} onChange={e => set({ input: e.target.value })} rows={6} className={`${inputCls} num text-[12.5px] leading-relaxed`} spellCheck={false} />}
            {isPose ? (
              <div className="space-y-2.5 rounded-xl border border-line bg-paper p-3.5 text-[12.5px] text-ink-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span className="font-semibold text-ink">
                    {poseGym ? tr("畅练时长套餐（按实际训练分钟扣费，未用完自动退回）", "Workout duration pass (billed by actual minutes used, unused refunded)") : tr("超微额动作额度包（用多少结多少，未用完自动退回）", "Bulk action quota pack (pay only for reps counted, unused refunded)")}
                  </span>
                  <span className="text-[11.5px] text-ok font-semibold">
                    {poseGym ? tr("期内所有动作无限次畅练，不按深蹲个数收费", "Unlimited reps across all exercises during your session") : tr("大额度超微单价，一次购买畅练整组", "Micro-priced bulk quota for a full workout")}
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {(poseGym ? [5, 15, 30, 60] : [100, 250, 400, 500]).map(pack => {
                    const packCost = listing.price ? BigInt(listing.price) * BigInt(pack) : 0n;
                    const active = units === pack;
                    return (
                      <button
                        key={pack}
                        type="button"
                        onClick={() => set({ units: pack })}
                        className={`rounded-lg border px-2.5 py-2 text-left transition-colors ${active ? "border-ink bg-ink text-card" : "border-line bg-card text-ink-2 hover:border-ink"}`}
                      >
                        <div className="num text-[13.5px] font-bold">
                          {poseGym ? tr(`${pack} 分钟畅练`, `${pack} min pass`) : tr(`${pack} 次额度包`, `${pack} reps pack`)}
                        </div>
                        <div className={`num text-[11.5px] ${active ? "text-card/80" : "text-mute"}`}>{formatAmount(packCost, listing.settleAsset)}</div>
                      </button>
                    );
                  })}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-dashed border-line pt-2.5">
                  <div className="space-y-1">
                    <div>
                      {tr("本单封顶托管：", "Max escrow: ")}
                      <Amount value={amount} asset={listing.settleAsset} className="font-semibold text-ink" />
                      {poseGym && poseForm.elapsedSeconds > 0 && (
                        <span className="ml-2 text-ok">
                          {tr(`（当前仅需实收 ${Math.min(units, Math.max(1, Math.ceil(poseForm.elapsedSeconds / 60)))} 分钟）`, ` (only ${Math.min(units, Math.max(1, Math.ceil(poseForm.elapsedSeconds / 60)))} min used so far)`)}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                      <label className="inline-flex items-center gap-1.5 text-[12px]">
                        <input type="checkbox" checked={autoConfirm} onChange={e => set({ autoConfirm: e.target.checked })} />
                        {tr("回执 4 项全过自动结算", "Auto-settle if all 4 receipt checks pass")}
                      </label>
                      {buyingAs}
                    </div>
                  </div>
                  {(() => {
                    const cameraNotStarted = poseForm.mode === "camera" && !poseForm.sessionId && poseForm.capturedFrames.length < 4;
                    const videoNotChosen = poseForm.mode === "video" && !poseVideo;
                    const notReady = cameraNotStarted || videoNotChosen;
                    const label = busy
                      ? tr("正在确认结算…", "Finalizing settlement…")
                      : cameraNotStarted
                      ? tr("请先通过摄像头采集训练画面，或切换到「模拟体验」", "Capture your workout with the camera first, or use Practice demo")
                      : videoNotChosen
                      ? tr("请先在上方选择运动视频", "Choose a workout video above first")
                      : poseGym
                      ? tr("结束本节训练并按分钟结算", "Finish workout & settle minutes")
                      : viaMandate
                      ? tr("让 Agent 结算本节训练", "Settle workout with my agent")
                      : tr("完成训练并结算", "Complete workout & settle");
                    return (
                      <div className="flex flex-wrap gap-2">
                        <button type="button" onClick={() => buyDirectAlipay()} disabled={paused || busy || notReady || Boolean(result?.paidResume)} className="rounded-md bg-[var(--color-alipay)] px-3.5 py-2 text-[13.5px] font-bold text-white hover:opacity-95 disabled:opacity-45">
                          {busy ? tr("正在结算…", "Settling…") : tr("支付宝担保结算", "Settle with Alipay")}
                        </button>
                        <Button tone="ghost" onClick={buy} busy={busy} disabled={paused || !canBuy || notReady}>
                          {label}
                        </Button>
                      </div>
                    );
                  })()}
                </div>
              </div>
            ) : (
            <div className="space-y-2">
              {metered && (
                <label className="block text-[12.5px] text-ink-2">
                  {node ? tr("预付分钟数（只按实际用掉的收）", "Minutes to escrow (you pay for those used)") : cloud && perAction ? tr("预付次数（只按模型数到的收）", "Actions to escrow (you pay for those counted)") : tr(`购买数量（${unitOf(listing)}）`, `Quantity (${unitOf(listing)})`)}
                  <input type="number" min={1} value={units} onChange={e => set({ units: Math.max(1, Number(e.target.value) || 1) })} className={`${inputCls} num mt-1`} />
                </label>
              )}
              <div className="text-[12.5px] text-ink-2">{tr("本单托管", "Escrow for this order")} <Amount value={amount} asset={listing.settleAsset} className="font-semibold" /></div>
              <label className="flex items-center gap-2 text-[12.5px] text-ink-2">
                <input type="checkbox" checked={autoConfirm} onChange={e => set({ autoConfirm: e.target.checked })} />
                {tr("回执 4 项全过就自动验收，不用再签名", "If all 4 checks pass, accept it without another signature")}
              </label>
              {buyingAs}
              <div className="space-y-2">
                <button type="button" onClick={() => buyDirectAlipay()} disabled={paused || busy || Boolean(result?.paidResume)} className="flex w-full items-center justify-center gap-2 rounded-md bg-[var(--color-alipay)] px-3.5 py-2 text-[13.5px] font-bold text-white hover:opacity-95 disabled:opacity-45">
                  {busy ? tr("支付宝担保购买中…", "Buying with Alipay…") : tr("支付宝扫码担保购买", "Buy with Alipay Escrow")}
                </button>
                {canBuy && <Button tone="ghost" onClick={buy} busy={busy} disabled={paused || !canBuy} className="w-full">{tr("用 Agent 预授权额度买", "Buy with Agent Pre-Auth Card")}</Button>}
              </div>
            </div>
            )}
          </div>
          )}
          {node && <p className="text-[12px] text-mute">{node.jobs?.includes("chat")
            ? tr("由卖家电脑上自己托管的模型回答，只接受对话任务。", "Answered by a model the seller hosts on their own computer; it takes chat jobs only.")
            : node.env === "bare"
            ? tr("这是纯环境：你的代码在卖家机器的隔离环境里运行，联不了网、读不到卖家的文件，写到 out/ 的文件带回给你。", "A bare environment: your code runs isolated on the seller's machine, with no network and no access to the seller's files; whatever it writes to out/ comes back to you.")
            : tr("任务在卖家机器的隔离环境里运行：跑代码时断网；交给 Agent 时只能连出去找你指定的模型，读不到卖家的文件。", "Jobs run isolated on the seller's machine: code runs with no network; an agent may only reach out to the model you named, never the seller's files.")}</p>}
          {cloud && <p className="text-[12px] text-mute">{perAction
            ? tr("平台的推理云运行这个模型：先按预付次数托管，模型数到几次就收几次，其余退回；一次都没数到不收钱。", "The platform's model cloud runs this model: the escrow covers the actions you set, you pay for as many as the model counts, the rest is refunded; none counted, nothing charged.")
            : tr("平台的推理云运行这个模型，按次收费；模型出错不收钱。", "The platform's model cloud runs this model, per call; if the model fails, nothing is charged.")}</p>}
          {metered && !hosted && <p className="text-[12px] text-mute">{tr("按量计费：先按数量托管，卖家按实际用量签回执，未用部分在结算时按所选付款方式释放或走对应退款流程。", "Metered: the full quantity is escrowed, the seller signs for actual usage, and unused funds are released or refunded at settlement according to your payment rail.")}</p>}
          {started && <Pipeline steps={steps} />}
          {result?.refundOutcome ? (
            <Notice tone={({ refunded: "ok", pending: "info", failed: "error" } as const)[result.refundOutcome.status]}>
              {result.refundOutcome.message ?? result.error}
            </Notice>
          ) : result?.error && <Notice tone="error">{result.error}</Notice>}
          {result?.error && result?.paidResume && (
            <div className="rounded-lg border-2 border-[var(--color-alipay)]/50 bg-[var(--color-alipay)]/5 p-3.5 text-[12.5px] space-y-2.5">
              <div className="font-semibold text-ink">
                {tr("该笔支付宝付款已完成，可直接用同一笔单号重试交付（不会重复扣款）：", "Alipay payment is complete. Retry delivery with this paid trade without paying again:")}{" "}
                <span className="num text-[var(--color-alipay)]">{result.paidResume.paid.outTradeNo}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button tone="ink" busy={busy} disabled={busy} onClick={() => buyDirectAlipay(result.paidResume!)}>
                  {tr("使用已付款订单重试交付", "Retry delivery with paid order")}
                </Button>
                <Button tone="ghost" disabled={busy} onClick={() => refundPaidResume(result.paidResume!)}>
                  {tr("申请退款 / 取消续单", "Refund / cancel retry")}
                </Button>
              </div>
            </div>
          )}
          {result?.checks && (
            <div className="flex flex-wrap gap-2">
              {result.checks.map(c => <Seal key={c.label} tone={c.ok ? "ok" : "danger"}>{c.ok ? "✓" : "✗"} {c.label}</Seal>)}
            </div>
          )}
          {result?.orderId !== undefined && !result.error && (() => {
            const bill = result.bill;
            return (
              <div className="grid gap-4 @[600px]:grid-cols-[minmax(0,1fr)_290px]">
                <div className="min-w-0 rounded-lg border border-line bg-paper p-3.5">
                  <div className="mb-2 flex items-center justify-between gap-3 text-[12.5px]">
                    <span className="font-semibold">{hosted || computer ? tr("它带回来的", "What it brought back") : tr("卖家返回", "Seller returned")}</span>
                    <a href={`#/order/${result.orderId}`} className="text-seal underline underline-offset-2">{tr(`订单 #${String(result.orderId)} 的收据 →`, `Receipt for order #${String(result.orderId)} →`)}</a>
                  </div>
                  <ResultView result={result.result} />
                </div>
                {bill && (
                  <div className="h-fit rounded-lg border border-line p-3.5 text-[12.5px]">
                    <div className="mb-2 font-semibold">{tr("这一单的账", "What this order cost")}</div>
                    <div className="space-y-1.5 text-ink-2">
                      <div className="flex justify-between"><span>{tr("预付（托管）", "Escrowed")}</span><span className="num">{formatAmount(bill.escrow, bill.asset)}</span></div>
                      <div className="flex justify-between"><span>{tr("实际用量", "Actually used")}</span><span className="num">{bill.unitsUsed} / {bill.units} {unitOf(listing)}</span></div>
                      <div className="flex justify-between border-t border-dashed border-line pt-1.5 font-semibold text-ink"><span>{tr("实收", "Charged")}</span><span className="num">{formatAmount(bill.charged, bill.asset)}</span></div>
                      <div className="flex justify-between text-ok"><span>{
                        bill.refundStatus === "completed" ? tr("已退回支付宝", "Refunded to Alipay")
                        : bill.refundStatus === "fallback_credit" ? tr("已退至平台子账本", "Credited to sub-ledger")
                        : bill.refundStatus === "pending_manual" ? tr("待商户后台退回", "Pending manual refund")
                        : bill.refundStatus === "ledger_only" ? tr("待核对退回状态", "Refund pending check")
                        : bill.settled ? tr("无未用退回", "Nothing unused") : tr("结算时退回", "Refunded at settlement")
                      }</span><span className="num">{formatAmount(bill.refunded, bill.asset)}</span></div>
                      <div className="flex justify-between border-t border-dashed border-line pt-1.5"><span>{tr("卖家一侧 95%", "Seller side 95%")}</span><span className="num">{formatAmount(bill.charged - (bill.charged * 500n) / 10000n, bill.asset)}</span></div>
                      <div className="flex justify-between"><span>{tr("平台 5%", "Platform 5%")}</span><span className="num">{formatAmount((bill.charged * 500n) / 10000n, bill.asset)}</span></div>
                    </div>
                    <p className="mt-2 text-[11.5px] leading-snug text-mute">
                      {bill.settled
                        ? bill.refundStatus === "completed"
                          ? tr("已结算，未用金额已自动原路退回支付宝。", "Settled; unused balance refunded to Alipay.")
                          : bill.refundStatus === "fallback_credit"
                          ? tr("已结算，沙箱未直接原路退回的部分已记入平台子账本。", "Settled; sandbox remainder credited to platform sub-ledger.")
                          : bill.refundStatus === "pending_manual"
                          ? tr("已结算，AI Pay 协议单未用退款需商户后台人工处理。", "Settled; AI Pay unused refund requires manual merchant action.")
                          : bill.refundStatus === "ledger_only"
                          ? tr("已结算，未用金额以托管台账及订单收据退款记录为准。", "Settled; check the order voucher for Alipay refund status.")
                          : tr("已按实际用量全额结算。", "Settled in full for actual usage.")
                        : result.pendingSettle ? tr("四项已通过，不用再签名。约两分钟后自动分账；这两分钟内还可以去订单页挑战。", "All 4 checks passed, with no further signature. It settles in about two minutes; you can still challenge on the order page until then.") : tr("还没结算：去订单页确认收货或挑战。", "Not settled yet: confirm or challenge on the order page.")}
                      {result.signedBy === "executor" && tr(" 回执由卖家授权的托管执行人签名。", " The receipt was signed by the executor the seller appointed.")}
                      {result.alipayTradeNo && <span className="num block pt-1 text-[11px] text-[var(--color-alipay)]">{tr("支付宝交易号：", "Alipay Trade No.: ")}{result.alipayTradeNo}</span>}
                    </p>
                  </div>
                )}
              </div>
            );
          })()}
          </div>

        {/* why it can be trusted, and its technical details: both folded */}
        <div className="space-y-3 px-5 pb-5">
          <details className="rounded-lg border border-line bg-paper px-4 py-2">
            <summary className="cursor-pointer text-[12.5px] font-semibold text-ink-2 hover:text-ink">
              {tr("凭什么信它", "Why you can trust it")}
              <span className="ml-2 font-normal text-mute">{tr("指纹", "fingerprint")} · {tr("押金", "stake")} {formatAmount(listing.stake, listing.settleAsset)} · {sold + lost > 0 ? `${tr("信誉", "reputation")} ${(listing.reputation?.qualityScoreBps ?? 0) / 100}%` : tr("暂无成交", "no sales yet")} · {hasCanary ? tr("抽查题库已承诺", "audit questions committed") : tr("还没有抽查题库", "no audit questions yet")}</span>
            </summary>
            <div className="mt-3 border-t border-dashed border-line pt-3">
          <div className="space-y-4 text-[13.5px]">
            <div>
              <Seal>{tr("指纹已登记", "Fingerprint committed")}</Seal>
              <div className="mt-1.5"><Hash value={listing.fingerprint} head={10} tail={8} /></div>
              <p className="mt-1 text-[12px] text-mute">{cloud
                ? tr("平台核对过：这是推理云收到上传时自己算出的 SHA-256，你调用的就是这份文件。每次交付的回执都写这个指纹。", "Checked by the platform: the SHA-256 the model cloud computed when the file arrived, and the file your calls run on. Every delivery's receipt carries it.")
                : listing.assetType === "Model"
                ? tr("卖家声明的权重文件哈希。每次交付的回执都必须写这个指纹，不一致验真系统直接拒收。", "The hash of the weights file, as declared by the seller. Every delivery's receipt must carry it, or verification rejects it.")
                : tr("卖家每次交付都要签名声明这个指纹，换了内容，验真系统直接拒收。", "Every delivery must be signed against this fingerprint; change the content and verification rejects it.")}</p>
              {sameModel.length > 0 && (
                <div className="mt-2 text-[12px] text-ink-2">
                  <span className="text-mute">{tr("这位卖家还用同一份权重卖：", "This seller also offers the same weights as: ")}</span>
                  {sameModel.map(l => <a key={l.id} href={`#/listing/${encodeURIComponent(l.id)}`} className="mr-2 text-seal underline underline-offset-2">{lname(l)} ({billingLabel(l)})</a>)}
                </div>
              )}
            </div>
            <div>
              <Seal tone={BigInt(listing.stake ?? 0) > 0n ? "seal" : "mute"}>{tr("押金", "Stake")} {formatAmount(listing.stake, listing.settleAsset)}</Seal>
              <p className="mt-1 text-[12px] text-mute">{tr("被抓到作假，最多罚没订单金额的 2 倍赔给买家。有未完成订单时卖家不能撤押金。", "If caught cheating, up to 2× the order amount is slashed to the buyer. Stake cannot be withdrawn while orders are open.")}</p>
            </div>
            <div>
              <Seal tone={lost > 0 ? "danger" : sold > 0 ? "ok" : "mute"}>{sold + lost > 0 ? `${tr("卖家信誉", "Seller reputation")} ${(listing.reputation?.qualityScoreBps ?? 0) / 100}%` : tr("暂无成交", "No sales yet")}</Seal>
              <p className="mt-1 text-[12px] text-mute">
                {tr(`卖家 Agent #${listing.providerAgentId} 名下：成交 ${sold} 次 · 被挑战成立 ${lost} 次（每次作假抵 4 次成交）`, `Seller agent #${listing.providerAgentId}: ${count(sold, "sale")} · ${count(lost, "challenge")} lost (each cancels 4 sales)`)}
              </p>
            </div>
            <div>
              <Seal tone={hasCanary ? "seal" : "mute"}>{hasCanary ? tr("抽查题库已承诺", "Audit questions committed") : tr("尚未承诺抽查题库", "No audit questions yet")}</Seal>
              {hasCanary && <div className="mt-1.5"><Hash value={canary.data!} head={10} tail={8} /></div>}
              <p className="mt-1 text-[12px] text-mute">
                {tr(
                  "平台先把考题哈希指纹写入托管台账，再以普通买家身份抽查，卖家看不出哪条是考题。答错就公开那一道题的证明，系统核验后立即退款并罚没押金。",
                  "The platform first commits audit question hashes to the escrow ledger, then buys like any customer so the seller cannot tell which request is a test. If an answer is wrong, that question's proof is revealed and verified before refunding and slashing the stake.",
                )}
              </p>
              {probeSet && (
                <div className="mt-2 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-[12px] text-ink-2">
                    <span>
                      {tr("参考：", "Reference: ")}{getLang() === "en" ? probeSet.referenceEn || probeSet.reference : probeSet.reference} · {tr(`题库 ${probeSet.probes} 题，已用 ${probeSet.used}`, `${count(probeSet.probes, "question")}, ${probeSet.used} used`)}
                    </span>
                    <Button tone="ghost" busy={auditing} onClick={audit}>{tr("现场抽查一次", "Audit now")}</Button>
                  </div>
                  {auditMsg && <div className="text-[12px] text-ink-2">{auditMsg}</div>}
                  {myAudits.map(a => (
                    <div key={`${a.at}-${a.probe}`} className="flex items-center justify-between text-[12px]">
                      <span className="text-mute">{clock(a.at)}</span>
                      {a.orderId ? <a href={`#/order/${a.orderId}`} className="num underline underline-offset-2">{tr("订单", "Order")} #{a.orderId}</a> : <span />}
                      <Seal tone={auditLabel(a.status).tone}>{auditLabel(a.status).text}</Seal>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
            </div>
          </details>
          <details className="rounded-lg border border-line bg-paper px-4 py-2 text-[12.5px]">
            <summary className="cursor-pointer font-semibold text-ink-2 hover:text-ink">{tr("高级：运行环境与验证参数", "Advanced: runtime and verification details")}</summary>
            <div className="mt-2 border-t border-dashed border-line pt-1">
              <Row k={tr("接入方式", "Hosting")}>{node ? tr("卖家算力节点", "Seller compute node") : cloud ? tr("平台推理云", "Platform model cloud") : listing.access === "byo-endpoint" ? tr("卖家自带服务器", "Seller BYO endpoint") : tr("平台托管", "Platform-hosted")}</Row>
              {node?.env && <Row k={tr("电脑环境", "Environment")}>{node.env === "bare" ? tr("纯环境（无网络沙箱）", "Bare sandbox") : tr("带编程 Agent", "With coding agents")}</Row>}
              {node?.node && <Row k={tr("隔离规格", "Isolation")}>{node.node.isolation === "container" ? tr("容器", "Container") : tr("系统沙箱", "OS sandbox")} · {node.node.cpus ?? "?"} {tr("核", "cores")}{node.node.memoryMb ? ` · ${Math.round(node.node.memoryMb / 1000)} GB` : ""}</Row>}
              {node?.node && (node.jobs ?? []).includes("agent") && Object.keys(node.node.harnesses).length > 0 && <Row k={tr("支持 Agent", "Harnesses")}>{Object.entries(node.node.harnesses).map(([hid, h]) => harnessLabel(hid, h.label)).join(" · ")}</Row>}
              {cloud?.model && <Row k={tr("模型", "Model")}>{modelSummary(cloud.model)} · {fmtBytes(cloud.model.bytes)}</Row>}
              {cloud?.model && <Row k={tr("运行时", "Runtime")}>{cloud.model.engine === "llama" ? "llama.cpp" : tr("Python 模型包", "Python package")} · {cloud.model.state === "ready" ? tr("已加载", "loaded") : tr("按需加载", "on-demand")}</Row>}
              {cloud?.model?.license && <Row k={tr("许可证", "Licence")}>{cloud.model.license}</Row>}
              {node?.node?.sellerModel && <Row k={tr("自托管模型", "Self-hosted model")}>{node.node.sellerModel}</Row>}
              <Row k={tr("登记编号", "Listing ID")}>#{listing.ledgerListingId}</Row>
            </div>
          </details>
        </div>

        {/* its orders */}
        <div ref={ordersAt} className="border-t border-line">
          <div className="px-5 pb-1 pt-3 text-[13px] font-semibold">{tr("这件商品的订单", "Orders on this listing")} <span className="num font-normal text-mute">{mine.length}</span></div>
          {mine.length === 0 && <p className="px-5 pb-4 pt-1 text-[12.5px] text-mute">{tr("还没有订单", "No orders yet")}</p>}
          {mine.map(o => (
            <a key={String(o.id)} href={`#/order/${o.id}`} className="ledger-row grid grid-cols-[36px_minmax(0,1fr)_auto_auto] items-center gap-x-4 px-5 py-3 text-[13.5px]">
              <span className="num text-mute">#{String(o.id)}</span>
              <span className="min-w-0 truncate">{o.buyerAgentId === AUDITOR_AGENT_ID ? tr("平台抽查（神秘顾客）", "Platform audit (mystery shopper)") : tr(`买方 Agent #${String(o.buyerAgentId)}`, `Buyer agent #${String(o.buyerAgentId)}`)}</span>
              <span className="min-w-[88px] text-right" title={o.statusName === "Settled" && o.unitsUsed > 0 && o.unitsUsed < o.units ? tr(`预付 ${formatAmount(o.amount, o.settleAsset)}，按 ${o.unitsUsed}/${o.units} 实收`, `Escrowed ${formatAmount(o.amount, o.settleAsset)}, charged for ${o.unitsUsed}/${o.units}`) : undefined}>
                <Amount value={o.statusName === "Settled" && o.unitsUsed > 0 ? (o.amount * BigInt(o.unitsUsed)) / BigInt(o.units) : o.amount} asset={o.settleAsset} />
              </span>
              <span className="min-w-[104px] text-right"><StatusSeal status={o.statusName} /></span>
            </a>
          ))}
        </div>
      </div>
      <AlipayCheckoutModal
        open={!!alipayPrompt}
        initialCheckout={alipayPrompt?.checkout}
        title={tr(`支付宝担保购买 · ${lname(listing)}`, `Alipay Escrow · ${lname(listing)}`)}
        subtitle={tr(`共 ${units} ${unitOf(listing)} · 四项回执验真后结算`, `${units} × ${unitOf(listing)} · settles after 4-check receipt`)}
        onClose={() => {
          const pending = alipayPromptRef.current;
          alipayPromptRef.current = null;
          setAlipayPrompt(null);
          pending?.reject(new Error(tr("已取消支付宝付款", "Alipay payment cancelled")));
        }}
        onPaid={status => {
          const pending = alipayPromptRef.current;
          alipayPromptRef.current = null;
          setAlipayPrompt(null);
          pending?.resolve(status);
        }}
      />
    </section>
  );
}
