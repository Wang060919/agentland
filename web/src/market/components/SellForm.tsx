// The listing form, in three steps with one on screen at a time:
//   1  drop in the files       a skill pack by default: an AI agent reads the upload and drafts the listing.
//                              Everything else is behind "Other types": what you are selling (one of the five
//                              categories the ledger, the market filter, the town and owners' budget mandates
//                              all use), how it is delivered and how it is billed, then what that delivery needs.
//                              The combinations come from exchange/gateway/offers.mjs; the gateway refuses the rest.
//   2  confirm                 the name, price and stake buyers will see (and, for a skill, what is in the pack)
//   3  sign                    one last look at what goes into the ledger, then the confirmations
// The steps sit over a fixed bar that holds back / next / publish, the progress and any error, so none of them
// can scroll out of sight. All three steps stay mounted: an upload or a hash that is running keeps going.
import { useRef, useState, type ReactNode } from "react";
import { OFFERS, offersFor, weightsLicense, type Billing, type Offer, type OfferId } from "@offers";
import { ASSET_TYPES, CNY_ASSET, assetLabel, formatAmount, getExchange, parseAmount, sameAccount, sha256Hex, type Address, type Hex } from "../../shell/lib/ledger";
import { GATEWAY_URL } from "../../shell/lib/config";
import { alipayAccountAuthMessage } from "@trust/receipt.mjs";
import { signText, type SignerClient } from "../../shell/lib/identity";
import { fetchAlipayHealth, setSellerAlipayId, useSellerAlipayId } from "../../shell/lib/alipay";
import { usePoll } from "../../shell/lib/hooks";
import { colon, count, getLang, tr } from "../../shell/lib/i18n";
import { PACK_LIMITS, canonicalPack, collectDropped, filesToPack, fromInput, getNode, isBytes32, isNodeId, junkRoot, packFingerprint, packFromIntake, runIntake, sha256File, signListing, validatePack, type Draft, type Dropped, type IntakeResult, type IntakeStep, type NodeStatus, type Pack } from "../lib/sell";
import { AlipayCheckoutModal } from "./AlipayCheckoutModal";
import { NodeCommand } from "./NodeCommand";
import { CloudUpload } from "./CloudUpload";
import { harnessLabel } from "./BuyForms";
import type { CloudModel } from "../lib/cloud";
import { Pane, Panes } from "../../shell/components/shell";
import { ASSET_COLOR, Button, Field, Hash, Notice, inputCls } from "../../shell/components/ui";

type Asset = Offer["asset"];

const assetHint = (a: Asset) => ({
  Skill: tr("你的方法：平台的 Agent 带着它替买家干活", "Your know-how: a hosted agent uses it to do the buyer's task"),
  Model: tr("上传模型让平台托管推理，或者接自己的服务器、电脑，或者卖权重", "Upload a model for the platform to serve, connect your own server or computer, or sell the weights"),
  Compute: tr("一台电脑环境：纯环境给别人跑代码，或者带编程 Agent 替别人办事", "A computer environment: bare, for other people's code, or with coding agents that do their tasks"),
  Data: tr("固定的数据包，或者会更新的数据接口", "A fixed data pack, or a live data API"),
  Physical: tr("摄像头、传感器、机器人等真实设备", "Real devices: cameras, sensors, robots"),
}[a]);

const offerText = (id: OfferId): { title: string; sub: string } => ({
  "skill-hosted": { title: tr("平台的 Agent 代跑", "Run by a hosted agent"), sub: tr("上传技能文件，Agent 在隔离的工作区里完成任务；技能包不给买家", "Upload the skill; an agent does each task in an isolated workspace. The pack is never handed out") },
  "model-cloud": { title: tr("平台托管（上传模型）", "Hosted by the platform (upload it)"), sub: tr("上传 GGUF 或模型包，平台的推理云部署并运行；不需要你的服务器，权重不给买家", "Upload a GGUF or a model package; the platform's model cloud deploys and runs it. No server of yours, and buyers never get the weights") },
  "model-server": { title: tr("自己的服务器", "Your own server"), sub: tr("OpenAI 兼容接口，需要网关能访问到；权重不出你的机房", "An OpenAI-compatible endpoint the gateway can reach; the weights stay with you") },
  "model-node": { title: tr("自己的电脑", "Your own computer"), sub: tr("电脑上的本地模型（Ollama、vLLM 等）直接卖，不需要公网地址", "Sell a local model (Ollama, vLLM, …) straight from your computer; no public address needed") },
  "model-weights": { title: tr("下载权重", "Weights download"), sub: tr("买家付一次钱，拿到下载地址和授权条款", "The buyer pays once and receives the download link and licence terms") },
  "compute-bare": { title: tr("自己的电脑 · 纯环境", "Your computer · bare environment"), sub: tr("买家在隔离环境里跑自己的代码（Python / Node / Shell），断网；不需要公网地址", "Buyers run their own code (Python / Node / Shell) in an isolated environment with no network; no public address needed") },
  "compute-node": { title: tr("自己的电脑 · 带编程 Agent", "Your computer · with coding agents"), sub: tr("除了跑代码，买家还能把任务交给环境里的编程 Agent（内置 Agent、Codex、Claude Code、opencode），模型用买家自己的密钥", "Besides running code, buyers can hand a task to the coding agents there (built-in, Codex, Claude Code, opencode), on their own model key") },
  "compute-server": { title: tr("自己的服务器", "Your own server"), sub: tr("你的服务接任务、回报用量，需要网关能访问到", "Your service takes jobs and reports usage; the gateway must be able to reach it") },
  "data-pack": { title: tr("固定数据包", "Fixed data pack"), sub: tr("内容不变，买家付一次钱拿到全文", "The content does not change; the buyer pays once and receives it in full") },
  "data-api": { title: tr("数据接口", "Live data API"), sub: tr("你的服务按查询返回最新数据，需要网关能访问到", "Your service answers each query with current data; the gateway must be able to reach it") },
  "physical-device": { title: tr("自己的设备", "Your own device"), sub: tr("设备背后的服务接任务、回报用量，需要网关能访问到", "The service behind your device takes jobs and reports usage; the gateway must be able to reach it") },
}[id]);

const unitSym = () => tr("人民币 ¥", "RMB ¥");
const billingText = (u: Billing["unit"]): { label: string; price: string } => ({
  step: { label: tr("按步", "Per step"), price: tr(`每步价格（${unitSym()}）`, `Price per step (${unitSym()})`) },
  call: { label: tr("按次", "Per call"), price: tr(`每次价格（${unitSym()}）`, `Price per call (${unitSym()})`) },
  minute: { label: tr("按分钟", "Per minute"), price: tr(`每分钟价格（${unitSym()}）`, `Price per minute (${unitSym()})`) },
  license: { label: tr("一次买断", "One-time purchase"), price: tr(`买断价（${unitSym()}）`, `One-time price (${unitSym()})`) },
  query: { label: tr("按次查询", "Per query"), price: tr(`每次查询价格（${unitSym()}）`, `Price per query (${unitSym()})`) },
  "verified-rep": { label: tr("按有效动作", "Per verified action"), price: tr(`每个有效动作价格（${unitSym()}）`, `Price per verified action (${unitSym()})`) },
}[u]);

const blankPack: Pack = { instructions: "", references: [], scripts: [] };
const area = `${inputCls} min-h-[120px] font-mono text-[12.5px] leading-relaxed`;

/** Fingerprint from a file hashed locally, or pasted. */
function FingerprintField({ label, hint, value, onChange }: { label: string; hint: string; value: string; onChange: (v: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [fileName, setFileName] = useState("");
  async function hash(f?: File) {
    if (!f) return;
    setFileName(f.name); setProgress(0);
    try { onChange(await sha256File(f, setProgress)); } finally { setProgress(null); }
  }
  return (
    <Field label={label} hint={hint}>
      <div className="flex gap-2">
        <input className={`${inputCls} num`} placeholder={tr("0x 开头，64 位十六进制", "0x and 64 hex characters")} value={value} onChange={e => { setFileName(""); onChange(e.target.value.trim()); }} />
        <Button tone="ghost" onClick={() => input.current?.click()} disabled={progress !== null} className="shrink-0">{progress !== null ? `${Math.round(progress * 100)}%` : tr("选文件算哈希", "Hash a file")}</Button>
        <input ref={input} type="file" className="hidden" onChange={e => { hash(e.target.files?.[0]); e.target.value = ""; }} />
      </div>
      {fileName && progress === null && <span className="mt-1 block text-[11.5px] text-ok">{tr(`已在本机算出 ${fileName} 的 SHA-256，文件没有上传`, `SHA-256 of ${fileName} computed on this machine; the file was not uploaded`)}</span>}
    </Field>
  );
}

/** What a buyer gets in this computer, and — once it is online — which agents it actually offers. */
function EnvironmentNote({ env, status }: { env: "bare" | "agent"; status: NodeStatus | null | undefined }) {
  const agents = status ? Object.entries(status.info.harnesses ?? {}) : [];
  return (
    <div className="rounded-lg bg-paper px-3.5 py-2.5 text-[12px] leading-relaxed text-ink-2">
      {env === "bare"
        ? tr("卖的是一个干净的隔离环境：买家上传代码和文件，在你的电脑上运行，断网、读不到你的文件，产物带回给买家。不会把任务交给 Agent。", "You sell a clean, isolated environment: buyers send code and files that run on your computer with no network and no access to your files; what it produces goes back to them. No task is handed to an agent.")
        : tr("卖的是带编程 Agent 的环境：买家除了跑代码，还能写一句任务，由环境里的 Agent 动手完成。Agent 用的模型由买家自带密钥付费，不用你的账号。", "You sell an environment with coding agents: besides running code, buyers can write a task that an agent there carries out. The agent's model is paid with the buyer's own key, never your account.")}
      {env === "agent" && status && (
        <div className="mt-1.5">
          <span className="text-mute">{tr("这台电脑现在开放的 Agent：", "Agents this computer offers now: ")}</span>
          {agents.length ? agents.map(([id, h]) => <span key={id} className="mr-1.5 inline-block rounded border border-line px-1.5 py-0.5 text-[11.5px]">{harnessLabel(id, h.label)}{h.verified ? "" : tr("（未验证）", " (unverified)")}</span>) : tr("没有", "none")}
          <div className="mt-1 text-[11.5px] text-mute">{tr("想多开 Codex、opencode 等：在那台电脑上运行 npm run compute:images -- codex opencode，并在 exchange/compute/node.config.json 里开启（见 docs/COMPUTE-LOOP.md 第 4 节）。", "To add Codex, opencode and others: run npm run compute:images -- codex opencode on that computer and switch them on in exchange/compute/node.config.json (docs/COMPUTE-LOOP.md, section 4).")}</div>
        </div>
      )}
    </div>
  );
}

/** Bring a machine online and tie it to this wallet: run a command there, paste the id it prints. */
function NodePairing({ owner, needsModel, env, nodeId, onNodeId, status, error }: { owner?: string; needsModel: boolean; env?: "bare" | "agent"; nodeId: string; onNodeId: (v: string) => void; status: NodeStatus | null | undefined; error: string | null }) {
  const mine = !!status && !!owner && sameAccount(status.owner, owner);
  return (
    <>
      <div>
        <div className="mb-1 text-[12.5px] font-semibold text-ink-2">{tr("1. 在要挂上来的电脑上，进入项目目录运行", "1. On the computer you want to list, run this in the project folder")}</div>
        {owner ? <NodeCommand owner={owner} needsModel={needsModel} /> : <Notice>{tr("先连接账户，这里会给出完整命令", "Connect an account to see the full command")}</Notice>}
        <p className="mt-1 text-[11.5px] leading-snug text-mute">
          {needsModel && tr("把地址和模型名换成你电脑上实际在跑的。只能是这台电脑或内网里的模型。", "Replace the address and model name with what actually runs there. Only a model on that machine or its private network is allowed. ")}
          {tr("命令里只有你的账户地址，那台电脑不需要账户签名密钥。", "The command only contains your account ID; that computer never needs your account signing key.")}
        </p>
      </div>
      <Field label={tr("2. 粘贴它显示的节点 ID", "2. Paste the node ID it prints")} hint={tr("请从那台电脑的窗口里复制，不要用别人发给你的 ID：任务会在这个节点上跑，押金由你承担", "Copy it from that computer's window, not from a message: jobs run on this node and your stake is behind them")}>
        <input id="node-id" className={`${inputCls} num`} placeholder="al_…" value={nodeId} onChange={e => onNodeId(e.target.value.trim())} />
      </Field>
      {nodeId && !isNodeId(nodeId) && <Notice tone="error">{tr("节点 ID 是 al_ 开头的 40 位十六进制", "A node ID is al_ followed by 40 hex characters")}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {isNodeId(nodeId) && status === null && <Notice tone="error">{tr("网关还没见过这个节点：先在那台电脑上运行上面的命令", "The gateway has not seen this node yet: run the command above on that computer first")}</Notice>}
      {status && !mine && <Notice tone="error">{tr(`这个节点是为另一个账户（${status.owner.slice(0, 8)}…${status.owner.slice(-4)}）工作的，请用上面的命令重新启动它`, `This node works for another account (${status.owner.slice(0, 8)}…${status.owner.slice(-4)}); restart it with the command above`)}</Notice>}
      {status && mine && !status.online && <Notice tone="error">{tr("这个节点现在离线", "This node is offline right now")}</Notice>}
      {status && mine && status.online && needsModel && !status.info.sellerModel && <Notice tone="error">{tr("节点在线，但没有带模型：用上面带 --model-url 和 --model 的命令重新启动", "The node is online but offers no model: restart it with --model-url and --model as above")}</Notice>}
      {status && mine && status.online && (!needsModel || status.info.sellerModel) && (
        <div className="rounded-lg border border-ok/40 bg-ok/10 px-3.5 py-2.5 text-[12.5px] text-ink-2">
          <div className="font-semibold text-ok">{tr("节点在线，归你所有", "Online, and yours")}</div>
          <div className="mt-1">{status.info.isolation === "container" ? tr("容器隔离", "Container isolation") : tr("系统沙箱隔离", "OS-sandbox isolation")} · {status.info.cpus ?? "?"} {tr("核", "cores")} · {status.info.memoryMb ? `${Math.round(status.info.memoryMb / 1000)} GB` : "?"}{needsModel ? ` · ${tr("模型", "model")} ${status.info.sellerModel}` : env === "bare" ? ` · ${tr("跑 Python / Node / Shell", "runs Python / Node / Shell")}` : ` · ${Object.entries(status.info.harnesses).map(([id, h]) => harnessLabel(id, h.label)).join(" / ")}`}</div>
        </div>
      )}
    </>
  );
}

export function SellForm({ wallet, agentId, settleAsset = CNY_ASSET, balance, onPublished }: { wallet: SignerClient | null; agentId: bigint | null; settleAsset?: Address; balance: bigint; onPublished: () => void }) {
  const [asset, setAsset] = useState<Asset>("Skill");
  const [offerId, setOfferId] = useState<OfferId>("skill-hosted");
  const [unit, setUnit] = useState<Billing["unit"]>("step");
  const offer = OFFERS.find(o => o.id === offerId)!;
  const billing = offer.billing.find(b => b.unit === unit) ?? offer.billing[0];
  function pickOffer(next: Offer) {
    setAsset(next.asset); setOfferId(next.id); setUnit(next.billing[0].unit);
    if (next.asset !== "Skill") setOther(true); // coming back to a skill, the chooser is still there
    setError(null); setDone(null);
    // the weights hash means the same thing in every way of selling a model, so it is kept; anything else starts clean
    if (!next.weights || !offer.weights) setFingerprint("");
    else if (cloudModel && next.weights) setFingerprint(cloudModel.id);
  }
  const [at, setAt] = useState(0); // which of the three steps is on screen
  const [other, setOther] = useState(false); // the type chooser, opened from a skill
  const [base, setBase] = useState({ name: "", nameEn: "", description: "", descriptionEn: "", price: "0.10", stake: "10.00" });
  const set = (patch: Partial<typeof base>) => setBase(b => ({ ...b, ...patch }));
  const sellerAlipayId = useSellerAlipayId();
  const alipayHealth = usePoll(() => fetchAlipayHealth().catch(() => null), [], 60_000);
  const alipayMode = alipayHealth.data?.alipay?.mode ?? null;
  const alipayStakeAllowed = alipayMode === "mock";
  const [stakeMethod, setStakeMethod] = useState<"alipay" | "wallet">("alipay");
  const activeStakeMethod = alipayStakeAllowed ? stakeMethod : "wallet";
  const [stakePaidTrade, setStakePaidTrade] = useState<string | null>(null);
  const [stakeModalOpen, setStakeModalOpen] = useState(false);

  // skill
  const [pack, setPack] = useState<Pack>(blankPack);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [steps, setSteps] = useState("8");
  const packInput = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const folderInput = useRef<HTMLInputElement>(null);
  // upload → gateway intake (rules + AI agent) → a pack and a listing draft to review
  const [intakeSteps, setIntakeSteps] = useState<IntakeStep[]>([]);
  const [intaking, setIntaking] = useState(false);
  const [report, setReport] = useState<IntakeResult | null>(null);
  const [intakeError, setIntakeError] = useState<string | null>(null);
  async function upload(items: Dropped[]) {
    if (!items.length || intaking) return;
    setIntaking(true); setIntakeError(null); setReport(null); setIntakeSteps([]); setSkipped([]); setError(null); setDone(null);
    try {
      const r = await runIntake(items, setIntakeSteps);
      setReport(r);
      setPack(packFromIntake(r));
      setSteps(String(r.listing.defaultSteps));
      setBase(b => ({ ...b, name: r.listing.name || b.name, nameEn: r.listing.nameEn || b.nameEn, description: r.listing.description || b.description, descriptionEn: r.listing.descriptionEn || b.descriptionEn, price: r.listing.pricePerStep || b.price }));
      setAt(1); // read and drafted: the next thing is to check it
    } catch (e: any) {
      // no intake on this gateway (or it failed): sort the files by name here, as before
      setIntakeError(e.message);
      const r = await filesToPack(items.filter(i => !junkRoot(i.path)).map(i => i.file).filter(f => !/\.zip$/i.test(f.name)), pack);
      setPack(r.pack); setSkipped(r.skipped);
      setAt(1);
    } finally { setIntaking(false); }
  }
  // endpoints
  const [url, setUrl] = useState("");
  const [model, setModel] = useState("");
  const [token, setToken] = useState("");
  const [fingerprint, setFingerprint] = useState("");
  // nodes
  const owner = wallet?.account?.accountId ?? wallet?.account?.address;
  const [nodeId, setNodeId] = useState("");
  const [minutes, setMinutes] = useState("2");
  const node = usePoll(async () => (offer.kind === "node" && isNodeId(nodeId) ? await getNode(nodeId) : undefined), [offer.kind, nodeId], 3000);
  const [spec, setSpec] = useState("");
  // a model uploaded to the platform's model cloud
  const [cloudModel, setCloudModel] = useState<CloudModel | null>(null);
  const [licensed, setLicensed] = useState(false);
  const [actions, setActions] = useState("20");
  const countsActions = cloudModel?.package?.metering === "verified-rep";
  function onCloudModel(m: CloudModel | null) {
    setCloudModel(m);
    if (!m) return;
    setFingerprint(m.id); // the same hash serves the other ways of selling this model
    if (m.package?.metering !== "verified-rep") setUnit("call");
    // what the file says about itself is a good first draft of what buyers see
    const g = m.model, p = m.package;
    setBase(b => ({
      ...b,
      name: b.name || (p?.name ?? (g?.name ? `${g.name}（平台托管）` : "")),
      nameEn: b.nameEn || (p?.nameEn ?? (g?.name ? `${g.name} (hosted)` : "")),
      description: b.description || (p?.description ?? (g ? `${[g.sizeLabel, g.quantization].filter(Boolean).join(" · ")} 的大语言模型，平台托管，按次调用` : "")),
      descriptionEn: b.descriptionEn || (p?.descriptionEn ?? (g ? `A ${[g.sizeLabel, g.quantization].filter(Boolean).join(" · ")} chat model, hosted by the platform, per call` : "")),
    }));
  }
  // license / data
  const [download, setDownload] = useState("");
  const [terms, setTerms] = useState("");
  const [content, setContent] = useState("");
  const dataInput = useRef<HTMLInputElement>(null);

  const [step, setStep] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ id: string; listingId: string; tx: Hex } | null>(null);

  const packProblems = offerId === "skill-hosted" ? validatePack(pack) : [];

  type AlipayDraft = Draft & { alipayAccount?: string; stakeTradeNo?: string };

  function build(): AlipayDraft | string {
    if (!wallet || agentId === null) return tr("当前身份不能上架", "This identity cannot publish");
    if (!base.name.trim() || !base.nameEn.trim()) return tr("中文名和英文名都要填（买家可以切换语言）", "Both the Chinese and the English name are required (buyers can switch language)");
    let price: bigint, stake: bigint;
    try { price = parseAmount(base.price, settleAsset); stake = parseAmount(base.stake || "0", settleAsset); } catch { return tr("价格或押金不是数字", "Price or stake is not a number"); }
    if (price <= 0n) return tr("价格必须大于 0", "The price must be above 0");
    if (!sellerAlipayId.trim()) return tr("请绑定你的收款支付宝账号（如邮箱或手机号）", "Bind your Alipay payout account first");
    if (alipayStakeAllowed && stake > 0n && activeStakeMethod === "alipay" && !stakePaidTrade) {
      return tr("请先通过支付宝扫码缴纳担保押金（或切换为托管台账余额直扣）", "Complete the Alipay guarantee stake payment first (or switch to escrow ledger balance)");
    }
    if (stake > balance) {
      return stakePaidTrade
        ? tr(`支付宝押金已支付，但当前托管台账余额不足（余额 ${formatAmount(balance, settleAsset)}），请先在身份面板领取体验额度或调低押金`, `Alipay stake paid, but local escrow ledger balance is too low (${formatAmount(balance, settleAsset)}) to mirror it`)
        : tr(`账户余额不够交押金（余额 ${formatAmount(balance, settleAsset)}）`, `Not enough balance for the stake (balance ${formatAmount(balance, settleAsset)})`);
    }
    const common = {
      name: base.name.trim(),
      nameEn: base.nameEn.trim(),
      description: base.description.trim() || base.descriptionEn.trim(),
      descriptionEn: base.descriptionEn.trim() || base.description.trim(),
      price,
      stake,
      settleAsset,
      providerAgentId: agentId,
      ...(sellerAlipayId.trim() && { alipayAccount: sellerAlipayId.trim() }),
      ...(alipayStakeAllowed && activeStakeMethod === "alipay" && stakePaidTrade && { stakeTradeNo: stakePaidTrade }),
    };

    const shape = { ...common, assetType: offer.asset, pricingModel: billing.pricing, unit: billing.unit, async: offer.kind === "node" || offerId === "compute-server" || offerId === "physical-device" };
    // every way of selling a model commits the same thing: the hash of its weights file
    const weights = fingerprint.trim().toLowerCase() as Hex;
    if (offer.weights && !isBytes32(weights)) return tr("需要权重文件的 SHA-256：选文件自动算，或粘贴 0x 开头的 64 位哈希", "The weights file's SHA-256 is required: hash the file, or paste a 0x 64-hex hash");

    if (offer.kind === "cloud") {
      if (!cloudModel) return tr("先把模型文件传到推理云", "Upload the model file to the model cloud first");
      if (!licensed) return tr("勾选确认你有权提供这个模型的推理服务", "Confirm that you have the right to offer this model's inference");
      if (billing.unit === "verified-rep" && !countsActions) return tr("这个模型不会数有效动作，只能按次收费", "This model does not count verified actions, so it can only be billed per call");
      const n = Number(actions);
      if (billing.unit === "verified-rep" && (!Number.isInteger(n) || n < 1 || n > 500)) return tr("默认预付次数要在 1–500 之间", "The default number of actions must be between 1 and 500");
      return { ...shape, fingerprint: cloudModel.id, custom: { kind: "cloud", modelId: cloudModel.id, defaultUnits: billing.unit === "verified-rep" ? n : 1 } };
    }
    if (offer.kind === "agent") {
      if (packProblems.length) return packProblems[0];
      const n = Number(steps);
      if (!Number.isInteger(n) || n < 1 || n > 40) return tr("步数预算要在 1–40 之间", "The step budget must be between 1 and 40");
      return { ...shape, fingerprint: packFingerprint(pack), custom: { kind: "agent", pack, defaultUnits: n } };
    }
    if (offer.kind === "text") {
      if (!content.trim()) return tr("数据内容是空的", "The data pack is empty");
      if (content.length > 20_000) return tr("数据包上限 2 万字符", "A data pack is limited to 20,000 characters");
      return { ...shape, fingerprint: sha256Hex(content), custom: { kind: "text", content } };
    }
    if (offer.kind === "weights") {
      if (!/^https?:\/\/\S+$/.test(download.trim())) return tr("下载地址要以 http(s):// 开头", "The download link must start with http(s)://");
      return { ...shape, fingerprint: weights, custom: { kind: "weights", content: weightsLicense({ download, sha256: weights, terms }) } };
    }
    if (offer.kind === "node") {
      const n = node.data;
      if (!isNodeId(nodeId)) return tr("先让电脑上线，再粘贴节点 ID", "Bring the computer online first, then paste its node ID");
      if (!n || n.nodeId !== nodeId.toLowerCase()) return tr("网关还没见过这个节点", "The gateway has not seen this node yet");
      if (!sameAccount(n.owner, owner)) return tr("这个节点不是为你的账户工作的", "This node does not work for your account");
      if (!n.online) return tr("这个节点现在离线", "This node is offline right now");
      if (offer.weights && !n.info.sellerModel) return tr("这个节点没有带模型", "This node offers no model");
      const m = Number(minutes);
      if (!offer.weights && (!Number.isInteger(m) || m < 1 || m > 120)) return tr("默认分钟数要在 1–120 之间", "The default minutes must be between 1 and 120");
      // a computer is sold as a bare environment or with its coding agents: that is part of what is committed
      return { ...shape, fingerprint: offer.weights ? weights : sha256Hex(JSON.stringify({ node: n.nodeId, kind: "sandbox", ...(offer.env === "bare" && { env: "bare" }) })), custom: { kind: "node", nodeId: n.nodeId, ...(offer.env && { env: offer.env }), defaultUnits: offer.weights ? 1 : m } };
    }
    // a server or device of the seller's that the gateway calls
    if (!/^https?:\/\/\S+$/.test(url.trim())) return tr("服务器地址要以 http(s):// 开头", "The server address must start with http(s)://");
    const endpoint = { kind: "endpoint" as const, url: url.trim(), protocol: offer.protocol!, ...(offer.protocol === "openai" && model.trim() && { model: model.trim() }), ...(token.trim() && { token: token.trim() }) };
    if (offer.weights) return { ...shape, fingerprint: weights, custom: endpoint };
    if (!spec.trim()) return tr("写一段说明，它的哈希就是能力指纹", "Write the description; its hash becomes the verifiable fingerprint");
    return { ...shape, fingerprint: sha256Hex(spec.trim()), custom: endpoint };
  }

  async function publishAlipayDraft(d: AlipayDraft): Promise<{ id: string; listingId: string; tx: Hex }> {
    const slug = d.nameEn.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28);
    const id = `${d.custom.kind === "agent" ? "agent" : d.assetType.toLowerCase()}-${slug || "listing"}-${sha256Hex(`${d.nameEn}:${Date.now()}`).slice(2, 8)}`;
    const { listingId, tx, signature } = await signListing({
      ...d,
      catalogId: id,
      callbackURI: `custom://${id}`,
      deliverable: d.custom.kind === "weights" ? sha256Hex(d.custom.content) : undefined,
      proof: d.custom.kind === "node" ? { kind: "node", nodeId: d.custom.nodeId } : d.custom.kind === "endpoint" ? { kind: "endpoint", url: d.custom.url } : undefined,
    }, wallet!, setStep);

    setStep(2);
    let alipayAccountSignature: string | undefined;
    if (d.alipayAccount) {
      const ledgerId = await getExchange();
      alipayAccountSignature = await signText(wallet!, alipayAccountAuthMessage(ledgerId, id, d.alipayAccount));
    }
    const custom = d.custom.kind === "agent" ? { kind: "agent", pack: canonicalPack(d.custom.pack), defaultUnits: d.custom.defaultUnits } : d.custom;
    const res = await fetch(`${GATEWAY_URL}/listings/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id,
        name: d.name,
        nameEn: d.nameEn,
        description: d.description,
        descriptionEn: d.descriptionEn,
        unit: d.unit,
        ledgerListingId: listingId,
        custom,
        signature,
        ...(d.alipayAccount && { alipayAccount: d.alipayAccount }),
        ...(alipayAccountSignature && { alipayAccountSignature }),
        ...(d.stakeTradeNo && { stakeTradeNo: d.stakeTradeNo }),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(tr(
        `已在台账登记（#${listingId}），但网关没有接受：${body.message || body.error || res.status}`,
        `Registered as #${listingId}, but the gateway did not accept it: ${body.message || body.error || res.status}`,
      ));
    }
    setStep(3);
    return { id, listingId, tx };
  }

  async function submit() {
    setError(null); setDone(null);
    const draft = build();
    if (typeof draft === "string") return setError(draft);
    try {
      const r = await publishAlipayDraft(draft);
      setDone(r);
      setPack(blankPack); setReport(null); setIntakeSteps([]); setContent(""); setUrl(""); setToken(""); setFingerprint(""); setSpec(""); setDownload(""); setTerms(""); setCloudModel(null); setLicensed(false); setStakePaidTrade(null);
      set({ name: "", nameEn: "", description: "", descriptionEn: "" });
      setAt(0); // the form is empty again: back to the first step, with the result in the bar below
      onPublished();
    } catch (e: any) { setError(e.message); }
    finally { setStep(null); }
  }

  const priceLabel = billingText(billing.unit).price;
  const stages = [tr("登记能力", "Register listing"), tr("锁定担保押金", "Lock guarantee stake"), tr("接入支付宝网关", "Sync to Alipay gateway")];
  const skill = offerId === "skill-hosted";
  const choosing = !skill || other; // the type chooser is on screen: always for the other types, on request for a skill
  const stepNames = [skill || offerId === "model-cloud" ? tr("拖进文件", "Drop in the files") : tr("设置交付", "Set up delivery"), tr("确认名称、价格和押金", "Confirm name, price and stake"), tr("担保缴押并上架", "Stake & Publish")];
  const ready = at === 2 ? build() : null; // on the last step: what would be published, or what is still missing
  // Called as functions, not rendered as components: a component defined in here would remount, and drop focus, on every key.
  const Group = ({ title, children }: { title: string; children: ReactNode }) => <Pane title={title} bodyClass="@container space-y-3 p-4">{children}</Pane>;
  const Choice = ({ title, children }: { title: string; children: ReactNode }) => <div><h3 className="mb-2 text-[13px] font-semibold">{title}</h3>{children}</div>;
  const line = (k: string, v: ReactNode) => <div className="flex justify-between gap-6 py-2 text-[13.5px]"><dt className="shrink-0 text-mute">{k}</dt><dd className="min-w-0 break-words text-right">{v}</dd></div>;

  // Step 1, behind "Other types": what is sold, how it is delivered, how it is billed.
  const chooser = (
    <Pane title={tr("类型和收费", "Type and billing")} bodyClass="@container space-y-5 p-4"
      aside={skill ? <button type="button" className="text-[12.5px] text-mute underline underline-offset-2 hover:text-ink" onClick={() => setOther(false)}>{tr("收起", "Hide")}</button> : undefined}>
      {Choice({ title: tr("卖什么", "What are you selling?"), children: <>
        <div className="grid gap-1.5 @[420px]:grid-cols-2" role="group" aria-label={tr("卖什么", "What are you selling?")}>
          {ASSET_TYPES.map(a => (
            <button key={a} type="button" onClick={() => a !== asset && pickOffer(offersFor(a)[0])} aria-pressed={a === asset}
              className={`rounded-lg border px-3 py-2 text-left transition-colors ${a === asset ? "border-ink bg-paper" : "border-line hover:border-ink-2"}`}>
              <span className="flex items-center gap-1.5 text-[13.5px] font-semibold"><span className="size-2 rounded-full" style={{ background: ASSET_COLOR[a] }} />{assetLabel(a)}</span>
              <span className="mt-0.5 block text-[11.5px] leading-snug text-mute">{assetHint(a)}</span>
            </button>
          ))}
        </div>
        <p className="mt-1.5 text-[11.5px] leading-snug text-mute">{tr("这就是平台类目。主人给 Agent 授权时按类目放行，选错了对方的 Agent 买不了。", "This is the platform category. Owners allow their agents to buy by category, so a listing in the wrong one cannot be bought.")}</p>
      </> })}
      {Choice({ title: tr("怎么交付", "How is it delivered?"), children: (
        <div className="grid gap-1.5 @[420px]:grid-cols-2" role="group" aria-label={tr("怎么交付", "How is it delivered?")}>
          {offersFor(asset).map(o => (
            <button key={o.id} type="button" onClick={() => o.id !== offerId && pickOffer(o)} aria-pressed={o.id === offerId}
              className={`rounded-lg border px-3 py-2 text-left transition-colors ${o.id === offerId ? "border-ink bg-paper" : "border-line hover:border-ink-2"}`}>
              <span className="block text-[13.5px] font-semibold">{offerText(o.id).title}</span>
              <span className="mt-0.5 block text-[11.5px] leading-snug text-mute">{offerText(o.id).sub}</span>
            </button>
          ))}
        </div>
      ) })}
      {Choice({ title: tr("怎么收费", "How is it billed?"), children: <>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={tr("怎么收费", "How is it billed?")}>
          {offer.billing.map(b => {
            const blocked = offer.kind === "cloud" && b.unit === "verified-rep" && !countsActions;
            return (
              <button key={b.unit} type="button" onClick={() => setUnit(b.unit)} aria-pressed={b.unit === billing.unit} disabled={blocked}
                title={blocked ? tr("上传一个会数有效动作的模型包（比如姿态识别）才能选", "Needs a model package that counts verified actions (a pose model, say)") : undefined}
                className={`rounded-lg border px-3 py-1.5 text-[13px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${b.unit === billing.unit ? "border-ink bg-paper" : "border-line text-ink-2 hover:border-ink-2"}`}>{billingText(b.unit).label}</button>
            );
          })}
        </div>
        {offer.billing.length === 1 && <p className="mt-1.5 text-[11.5px] text-mute">{tr("这种交付方式只有一种合理的收费方式", "This is the only sensible way to bill it")}</p>}
        {offer.kind === "cloud" && <p className="mt-1.5 text-[11.5px] leading-snug text-mute">{tr("按有效动作：买家预付若干次，模型数到几次就收几次（比如深蹲个数），一次都没数到不收钱。", "Per verified action: buyers escrow a number of actions and pay for as many as the model counts (squat reps, say); none counted, nothing charged.")}</p>}
      </> })}
    </Pane>
  );

  // Step 1 for a skill: the drop zone, and what the AI is doing with the upload.
  const dropZone = (big: boolean) => (
    <>
      <div
        onDragOver={e => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
        onDrop={async e => { e.preventDefault(); setDragging(false); upload(await collectDropped(e.dataTransfer)); }}
        className={`rounded-xl border-2 border-dashed text-center text-[13px] ${big ? "px-6 py-12" : "px-4 py-6"} ${dragging ? "border-ink bg-paper" : "border-line"}`}>
        <p className={`font-semibold ${big ? "text-[16px]" : "text-ink-2"}`}>{tr("把技能文件夹、压缩包或任意文件拖到这里", "Drop a skill folder, a zip, or any files here")}</p>
        <p className="mx-auto mt-1.5 max-w-md text-[12px] leading-relaxed text-mute">{tr("格式不用整齐：AI 会读一遍，整理成标准技能包，并替你起草中英文名称、说明、步数和价格。你确认后才上架。", "It does not have to be tidy: an AI agent reads it, turns it into a standard pack and drafts the bilingual name, description, step budget and price. Nothing is published until you confirm.")}</p>
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          <Button tone="ghost" disabled={intaking} onClick={() => packInput.current?.click()}>{tr("选择文件或压缩包", "Choose files or a zip")}</Button>
          <Button tone="ghost" disabled={intaking} onClick={() => folderInput.current?.click()}>{tr("选择文件夹", "Choose a folder")}</Button>
        </div>
        <p className="mt-3 text-[11.5px] text-mute">{tr("一次最多 3 GB；依赖目录、图片、模型权重这类文件会被略过，不进技能包。", "Up to 3 GB at a time; dependency folders, images, model weights and the like are skipped and stay out of the pack.")}</p>
        <input ref={packInput} id="skill-upload-files" type="file" multiple className="hidden" onChange={e => { upload(fromInput(e.target.files)); e.target.value = ""; }} />
        <input ref={folderInput} id="skill-upload-folder" type="file" multiple className="hidden" {...({ webkitdirectory: "" } as any)} onChange={e => { upload(fromInput(e.target.files)); e.target.value = ""; }} />
      </div>
      {(intaking || intakeSteps.length > 0) && (
        <div className="rounded-lg border border-line bg-paper px-3.5 py-3" aria-live="polite">
          <div className="mb-1.5 flex items-center gap-2 text-[12.5px] font-semibold">
            {intaking && <span className="size-2 animate-pulse rounded-full bg-wait" />}
            {intaking ? tr("AI 正在整理你的上传…", "The AI is sorting out your upload…") : report?.ok ? tr("整理完成", "Intake finished") : tr("整理结束", "Intake ended")}
          </div>
          <ol className="space-y-0.5 text-[12px] text-ink-2">
            {intakeSteps.map((st, i) => <li key={i} className="flex gap-2"><span className="num w-4 shrink-0 text-right text-mute">{i + 1}</span><span>{getLang() === "en" ? st.label.en : st.label.zh}</span></li>)}
          </ol>
        </div>
      )}
    </>
  );

  // Step 1 for everything else: what that way of delivering needs.
  const delivery = (
    <>
      {skill && Group({ title: tr("技能包", "The skill pack"), children: dropZone(false) })}

      {offerId === "model-cloud" && Group({ title: tr("上传模型", "Upload the model"), children: <>
        <CloudUpload model={cloudModel} onModel={onCloudModel} licensed={licensed} onLicensed={setLicensed} />
        {billing.unit === "verified-rep" && <Field label={tr("默认预付次数", "Actions escrowed by default")} hint={tr("买家每单预付这么多次，只按模型数到的次数收费，其余退回", "Buyers escrow this many per order and pay only for the actions the model counts; the rest is refunded")}><input className={`${inputCls} num !w-28`} value={actions} onChange={e => setActions(e.target.value)} /></Field>}
      </> })}

      {offerId === "model-server" && Group({ title: tr("你的模型服务器", "Your model server"), children: <>
        <Field label={tr("推理地址（OpenAI 兼容）", "Inference endpoint (OpenAI-compatible)")} hint={tr("网关会请求 {地址}/chat/completions，温度固定为 0；地址不会公开", "The gateway calls {address}/chat/completions at temperature 0; the address is never published")}><input className={`${inputCls} num`} placeholder="https://my-server.example.com/v1" value={url} onChange={e => setUrl(e.target.value)} /></Field>
        <div className="grid gap-3 @sm:grid-cols-2">
          <Field label={tr("模型名", "Model name")}><input className={`${inputCls} num`} placeholder="my-model-1.5b" value={model} onChange={e => setModel(e.target.value)} /></Field>
          <Field label={tr("访问密钥（可选）", "Access token (optional)")} hint={tr("只保存在网关上（重启后还在），用来请求你的服务器，不会公开", "Stored on the gateway only (kept across restarts) to call your server; never published")}><input className={`${inputCls} num`} type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} /></Field>
        </div>
        <FingerprintField label={tr("权重指纹", "Weights fingerprint")} hint={tr("权重文件的 SHA-256，写入台账作为验真承诺：以后偷换模型会对不上", "SHA-256 of the weights file, committed to the ledger: a swapped model will no longer match")} value={fingerprint} onChange={setFingerprint} />
      </> })}

      {offerId === "model-weights" && Group({ title: tr("权重和授权", "The weights and licence"), children: <>
        <Field label={tr("下载地址", "Download link")} hint={tr("只发给付过款的订单", "Sent only to paid orders")}><input className={`${inputCls} num`} placeholder="https://…/weights.safetensors" value={download} onChange={e => setDownload(e.target.value)} /></Field>
        <FingerprintField label={tr("权重文件 SHA-256", "Weights file SHA-256")} hint={tr("这就是能力指纹：买家下载后可以核对，也能和你同一个模型的推理服务对上", "This is the verifiable fingerprint: buyers check the download against it, and it matches your inference listing of the same model")} value={fingerprint} onChange={setFingerprint} />
        <Field label={tr("授权条款（可选）", "License terms (optional)")}><textarea className={`${area} min-h-[72px]`} value={terms} onChange={e => setTerms(e.target.value)} placeholder={tr("例如：仅限非商业使用，不得转售", "e.g. non-commercial use only, no resale")} /></Field>
      </> })}

      {offerId === "data-pack" && Group({ title: tr("数据内容", "The data"), children: <>
        <Field label={tr("内容（文本，≤ 2 万字符）", "Content (text, ≤ 20,000 characters)")} hint={tr(`${content.length.toLocaleString()} 字符 · 摘要存证，交付的一定是承诺的这一份`, `${content.length.toLocaleString()} characters · its hash is committed, so what is delivered is what was committed`)}>
          <textarea className={`${area} min-h-[180px]`} value={content} onChange={e => setContent(e.target.value)} />
        </Field>
        <Button tone="ghost" onClick={() => dataInput.current?.click()}>{tr("从文件读入（.txt / .md / .json / .csv）", "Load from a file (.txt / .md / .json / .csv)")}</Button>
        <input ref={dataInput} type="file" accept=".txt,.md,.json,.csv,.jsonl,text/*" className="hidden" onChange={async e => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setContent(await f.text()); }} />
      </> })}

      {offer.kind === "node" && Group({ title: tr("让你的电脑上线", "Bring your computer online"), children: <>
        {offer.env && <EnvironmentNote env={offer.env} status={isNodeId(nodeId) && node.data?.nodeId === nodeId.toLowerCase() ? node.data : null} />}
        <NodePairing owner={owner} needsModel={!!offer.weights} env={offer.env} nodeId={nodeId} onNodeId={setNodeId} status={isNodeId(nodeId) && node.data?.nodeId !== undefined && node.data.nodeId !== nodeId.toLowerCase() ? undefined : node.data} error={node.error} />
        {offer.weights
          ? <FingerprintField label={tr("权重文件 SHA-256", "Weights file SHA-256")} hint={tr("模型文件的能力指纹，用于校验交付；同一个模型的其他卖法也用它", "The model file's verifiable fingerprint; other ways of selling the same model use it too")} value={fingerprint} onChange={setFingerprint} />
          : <Field label={tr("默认预付分钟数", "Default minutes to escrow")} hint={tr("买家按这个数预付，只按实际用掉的分钟收费；超时的任务不收钱", "Buyers escrow this many minutes and pay only for those used; a job that runs out of time is not charged")}><input className={`${inputCls} num !w-28`} value={minutes} onChange={e => setMinutes(e.target.value)} /></Field>}
      </> })}

      {offer.kind === "endpoint" && offer.protocol === "json" && Group({ title: offerId === "data-api" ? tr("你的数据接口", "Your data API") : offerId === "compute-server" ? tr("你的服务器", "Your server") : tr("你的设备", "Your device"), children: <>
        <Field label={tr("回调地址", "Callback address")} hint={offerId === "data-api"
          ? tr("每次查询，网关 POST { listingId, orderId, units, input }，你返回 { result }", "For each query the gateway POSTs { listingId, orderId, units, input }; you return { result }")
          : tr("网关 POST { listingId, orderId, units, input }，你返回 { result, unitsUsed }；按 unitsUsed 收费，没用完的退给买家", "The gateway POSTs { listingId, orderId, units, input }; you return { result, unitsUsed }. Charged for unitsUsed, the rest is refunded")}>
          <input className={`${inputCls} num`} placeholder="https://my-server.example.com/callback" value={url} onChange={e => setUrl(e.target.value)} />
        </Field>
        <Field label={tr("访问密钥（可选）", "Access token (optional)")} hint={tr("只保存在网关上（重启后还在），用来请求你的服务器，不会公开", "Stored on the gateway only (kept across restarts) to call your server; never published")}><input className={`${inputCls} num`} type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)} /></Field>
        <Field label={offerId === "data-api" ? tr("数据说明", "About the data") : tr("规格说明", "Spec")} hint={tr("它的哈希作为能力指纹，上架后不能悄悄改", "Its hash is the verifiable fingerprint, so it cannot quietly change after listing")}>
          <textarea className={`${area} min-h-[72px]`} value={spec} onChange={e => setSpec(e.target.value)} placeholder={offerId === "data-api"
            ? tr("例如：上海空气质量 · 每小时更新 · 字段 time, station, pm25", "e.g. Shanghai air quality · updated hourly · fields time, station, pm25")
            : offerId === "compute-server" ? tr("例如：RTX 4090 × 1 · 24 GB 显存 · Ubuntu 24.04", "e.g. 1 × RTX 4090 · 24 GB VRAM · Ubuntu 24.04")
            : tr("例如：1080p 摄像头 · 姿态识别 · 某健身房 A 区", "e.g. 1080p camera · pose recognition · gym zone A")} />
        </Field>
      </> })}
    </>
  );

  // Step 2: what buyers see, and for a skill what the pack holds. The description limits (Chinese 400, English 800) are
  // the gateway's, exchange/gateway/listing-text.mjs: English needs about twice the characters to say the same thing.
  const buyerPane = Group({ title: tr("给买家看的", "What buyers see"), children: <>
    <div className="grid gap-3 @sm:grid-cols-2">
      <Field label={tr("名称（中文）", "Name (Chinese)")}><input className={inputCls} maxLength={80} value={base.name} onChange={e => set({ name: e.target.value })} /></Field>
      <Field label={tr("名称（英文）", "Name (English)")}><input className={inputCls} maxLength={80} value={base.nameEn} onChange={e => set({ nameEn: e.target.value })} /></Field>
    </div>
    <Field label={tr("一句话说明（中文）", "One-line description (Chinese)")}><input className={inputCls} maxLength={400} value={base.description} onChange={e => set({ description: e.target.value })} /></Field>
    <Field label={tr("一句话说明（英文）", "One-line description (English)")} hint={tr("只填一种语言时，另一种先用同一句", "If only one language is filled in, it is used for both")}><input className={inputCls} maxLength={800} value={base.descriptionEn} onChange={e => set({ descriptionEn: e.target.value })} /></Field>
    <div className="grid gap-3 @sm:grid-cols-2">
      <Field label={priceLabel}><input className={`${inputCls} num`} value={base.price} onChange={e => set({ price: e.target.value })} /></Field>
      <Field label={tr("担保押金（RMB ¥）", "Guarantee stake (RMB ¥)")} hint={tr(`作假被抓会罚没赔给买家 · 当前余额 ${formatAmount(balance, settleAsset)}`, `Slashed to the buyer if you are caught cheating · balance ${formatAmount(balance, settleAsset)}`)}><input className={`${inputCls} num`} value={base.stake} onChange={e => { setStakePaidTrade(null); set({ stake: e.target.value }); }} /></Field>
    </div>
    <Field
      label={tr("绑定收款支付宝账号", "Bind Alipay payout ID")}
      hint={tr("买方验收结算后，90%（无协作者时 95%）人民币收入记入清分台账，并在卖家中心按此账号提现（开启企业直付通时自动打款）", "After buyer confirmation, 90% (or 95% solo) of RMB earnings settle in the ledger for withdrawal to this Alipay account (auto-payout when enterprise transfer is enabled)")}
    >
      <input
        className={`${inputCls} num`}
        placeholder={tr("例如 creator-demo@alipay.sandbox", "e.g. creator-demo@alipay.sandbox")}
        value={sellerAlipayId}
        onChange={e => setSellerAlipayId(e.target.value)}
      />
    </Field>
    {skill && <>
      <Field label={tr("默认步数预算", "Default step budget")} hint={tr("买家每单预付这么多步，只按实际用掉的收费；任务步数不够会全额退款", "Buyers escrow this many steps per order and pay only for those used; a task that runs out is refunded in full")}><input className={`${inputCls} num !w-28`} value={steps} onChange={e => setSteps(e.target.value)} /></Field>
      {(() => {
        const n = Number(steps), p = Number(base.price);
        if (!(n > 0) || !(p > 0)) return null;
        const f = (v: number) => `¥${v.toFixed(2)}`;
        const unitP = `¥${p.toFixed(2)}`;
        return (
          <div className="rounded-lg bg-paper px-3.5 py-3 text-[12px] leading-relaxed text-ink-2">
            <div className="mb-1 font-semibold text-ink">{tr("这样定价，一单怎么算", "What one order comes to at this price")}</div>
            <div>{tr(`买家预付：每步 ${unitP} × ${n} 步 = `, `Buyer escrows: ${unitP} per step × ${n} steps = `)}<span className="num font-semibold">{f(p * n)}</span></div>
            <div>{tr("实收：每步价格 × 实际用掉的步数，没用完的部分按通道规则退回买家（收银台原路、沙箱子账本或 AI Pay 商户后台退款）", "Charged: price per step × steps used; the remainder returns to the buyer per channel rules (cashier refund, sandbox sub-ledger, or merchant console for AI Pay)")}</div>
            <div>{tr(`你最多到手 ${f(p * n * 0.95)}（95%：卖家 90% + 协作者 5%，没有协作者时归你）；平台 5%`, `You receive at most ${f(p * n * 0.95)} (95%: seller 90% + collaborator 5%, yours when no collaborator is named); the platform takes 5%`)}</div>
            <div>{tr("步数用完还没做完、执行出错、买家中途叫停：这一单不收钱，全额退回", "Out of steps, a failed run, or cancelled by the buyer: nothing is charged, the order is refunded in full")}</div>
          </div>
        );
      })()}
    </>}
  </> });
  const packPane = Group({ title: tr("技能包里有什么", "What is in the pack"), children: <>
    {intakeError && <Notice tone="error">{tr("AI 整理没有跑成，已改为按文件名归类：", "AI intake did not run; files were sorted by name instead: ")}{intakeError}</Notice>}
    {report && (
      <div className="rounded-lg border border-line px-3.5 py-3 text-[12.5px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold">{tr("整理报告", "Intake report")}</span>
          <span className="text-[11.5px] text-mute">{report.engine === "rules" ? tr("只做了规则整理", "Rules only") : tr(`AI：${report.engine}`, `AI: ${report.engine}`)} · {tr(`收到 ${report.stats.uploaded} 个文件，收进包 ${report.stats.references + report.stats.scripts + 1} 个`, `${count(report.stats.uploaded, "file")} received, ${report.stats.references + report.stats.scripts + 1} in the pack`)}</span>
        </div>
        <div className={`mt-1.5 font-semibold ${report.changedByAI ? "text-wait" : "text-ok"}`}>{report.changedByAI ? tr("AI 改动了技能包的内容，请逐项核对后再签名", "The AI changed the pack. Check each item before you sign.") : tr("技能包内容没有被改动", "The pack's content was not changed")}</div>
        <ul className="mt-1.5 space-y-1 text-ink-2">
          {report.notes.map((n, i) => <li key={i} className="flex gap-2"><span className="text-mute">·</span><span className="min-w-0 break-words">{getLang() === "en" ? n.en : n.zh}</span></li>)}
          {report.notes.length === 0 && <li className="text-mute">{tr("格式本来就是标准的，没有需要处理的地方。", "The upload was already well-formed; nothing needed fixing.")}</li>}
        </ul>
        {report.problems.length > 0 && <Notice tone="error">{tr("还有问题要你处理：", "Problems left for you: ")}{report.problems.join("; ")}</Notice>}
        {report.summary && <details className="mt-2"><summary className="cursor-pointer text-[12px] text-mute">{tr("AI 的说明（原话）", "The AI's own summary")}</summary><p className="mt-1 whitespace-pre-wrap text-[12px] leading-relaxed text-ink-2">{report.summary}</p></details>}
      </div>
    )}
    <Field label={tr("技能说明（SKILL.md）", "Skill instructions (SKILL.md)")} hint={tr("写给执行它的 Agent：目标、步骤、要交付什么、怎么判断做得好", "Written for the agent that runs it: the goal, the steps, what to deliver, how to judge good work")}>
      <textarea className={area} value={pack.instructions} onChange={e => setPack({ ...pack, instructions: e.target.value })} placeholder={tr("# 技能名\n\n1. 用 list_files / read_file 读买家给的文件…\n2. …\n3. 把结果写到 out/report.md", "# Skill name\n\n1. Read the buyer's files with list_files / read_file…\n2. …\n3. Write the result to out/report.md")} />
    </Field>
    {(pack.references.length > 0 || pack.scripts.length > 0) && (
      <ul className="divide-y divide-line rounded-lg border border-line text-[12.5px]">
        {([["references", tr("参考", "reference")], ["scripts", tr("脚本", "script")]] as const).flatMap(([key, label]) => pack[key].map(f => (
          <li key={`${key}/${f.name}`} className="flex items-center justify-between gap-3 px-3 py-2">
            <span className="min-w-0 truncate"><span className="num">{f.name}</span> <span className="text-mute">· {label} · {(f.text.length / 1024).toFixed(1)} KB</span></span>
            <button type="button" className="shrink-0 text-mute hover:text-seal-deep" onClick={() => setPack({ ...pack, [key]: pack[key].filter(x => x.name !== f.name) })}>{tr("移除", "Remove")}</button>
          </li>
        )))}
      </ul>
    )}
    {packProblems.length === 0 && <div className="text-[12px] text-mute">{tr("能力指纹（技能包哈希）", "Verifiable fingerprint (pack hash)")}{colon()}<Hash value={packFingerprint(pack)} head={10} tail={8} /></div>}
  </> });

  // Step 3: what goes into the ledger, and what is still missing if anything is.
  const escrow = Number(steps) * Number(base.price);
  const summary = Group({ title: tr("核对并缴纳支付宝担保押金", "Review & Pay Alipay Guarantee Stake"), children: <>
    <dl className="divide-y divide-dashed divide-line">
      {line(tr("名称", "Name"), base.name.trim() || base.nameEn.trim() ? <>{base.name.trim()}{base.name.trim() && base.nameEn.trim() && <span className="text-mute"> · </span>}{base.nameEn.trim()}</> : "—")}
      {line(tr("卖法", "Sold as"), `${assetLabel(asset)} · ${offerText(offerId).title} · ${billingText(billing.unit).label}`)}
      {line(priceLabel, <span className="num">{`¥${base.price || "—"}`}</span>)}
      {skill && escrow > 0 && line(tr("买家每单预付（RMB ¥）", "Buyers escrow per order (RMB ¥)"), <span className="num">{`¥${escrow.toFixed(2)}`}</span>)}
      {line(tr("担保押金（RMB ¥）", "Guarantee stake (RMB ¥)"), <span className="num">{`¥${base.stake || "0.00"}`}</span>)}
      {line(tr("收款支付宝账号", "Payout Alipay ID"), <span className="num">{sellerAlipayId || "—"}</span>)}
      {line(tr("能力指纹", "Fingerprint"), ready && typeof ready !== "string" ? <Hash value={ready.fingerprint} head={10} tail={8} /> : "—")}
    </dl>
    {Number(base.stake) > 0 && alipayStakeAllowed && (
      <div className="space-y-2.5 rounded-lg border border-[var(--color-alipay)]/40 bg-[var(--color-alipay)]/5 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[12.5px] font-bold text-ink">{tr("担保押金缴纳方式（二选一，避免重复扣款）", "Stake Payment Method (choose one, no double-charge)")}</div>
          <div className="flex gap-1.5" role="group" aria-label={tr("押金缴纳方式", "Stake payment method")}>
            <button
              type="button"
              disabled={!!stakePaidTrade}
              onClick={() => setStakeMethod("alipay")}
              className={`rounded-md border px-2.5 py-1 text-[11.5px] font-semibold ${activeStakeMethod === "alipay" ? "border-[var(--color-alipay)] bg-[var(--color-alipay)] text-white" : "border-line bg-card text-ink-2"} disabled:opacity-60`}
            >
              {tr("支付宝扫码缴押", "Alipay Checkout")}
            </button>
            {alipayStakeAllowed && (
              <button
                type="button"
                disabled={!!stakePaidTrade}
                onClick={() => setStakeMethod("wallet")}
                className={`rounded-md border px-2.5 py-1 text-[11.5px] font-semibold ${activeStakeMethod === "wallet" ? "border-ink bg-ink text-card" : "border-line bg-card text-ink-2"} disabled:opacity-60`}
              >
                {tr("台账余额直扣", "Ledger Balance")}
              </button>
            )}
          </div>
        </div>
        {activeStakeMethod === "alipay" ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1 text-[11.5px] text-mute">
              {stakePaidTrade
                ? tr(`押金已通过支付宝缴纳（流水 ${stakePaidTrade}），上架时仅同步记录结算台账，不再重复扣收人民币`, `Stake paid via Alipay (${stakePaidTrade}); publishing mirrors to the local escrow ledger with no duplicate RMB charge`)
                : tr("作假被金丝雀抽查抓到时，将从担保押金中按 2× 赔付买方", "Slashed up to 2× to buyer if Canary audit catches fraud")}
            </div>
            <button
              type="button"
              disabled={!!stakePaidTrade}
              onClick={() => setStakeModalOpen(true)}
              className="shrink-0 rounded-md bg-[var(--color-alipay)] px-3 py-1.5 text-[12.5px] font-bold text-white hover:opacity-95 disabled:opacity-60"
            >
              {stakePaidTrade ? tr("已缴纳 ✓", "Paid ✓") : tr("支付宝扫码缴押", "Pay Stake via Alipay")}
            </button>
          </div>
        ) : (
          <div className="text-[11.5px] text-mute">
            {tr("确认上架时将直接从当前托管台账余额扣除押金，不会打开支付宝收银台。", "Publishing deducts stake directly from your escrow ledger balance without opening Alipay checkout.")}
          </div>
        )}
      </div>
    )}
    {Number(base.stake) > 0 && !alipayStakeAllowed && (
      <div className="rounded-lg border border-line bg-paper p-3 text-[12px] text-ink-2">
        <div className="font-semibold text-ink">{tr("托管台账担保押金锁定", "Escrow Ledger Guarantee Stake")}</div>
        <p className="mt-1 text-[11.5px] text-mute">
          {alipayMode === null
            ? tr("正在读取网关支付宝模式，确认上架时将从当前托管台账余额直接锁定担保押金。", "Checking gateway Alipay mode; publishing locks guarantee stake directly from your settlement ledger.")
            : tr("当前为非模拟模式，担保押金将直接从你的卖家托管台账余额中冻结锁定（不走支付宝扫码缴押），保障金与销售收款账本严格隔离。", "In non-mock mode, guarantee stake is locked directly from your seller settlement ledger balance (not via Alipay QR) to keep collateral isolated from sales payouts.")}
        </p>
      </div>
    )}
    {typeof ready === "string"
      ? <Notice tone="error">{tr("还不能提交：", "Not ready to publish: ")}{ready}</Notice>
      : <p className="text-[12.5px] leading-relaxed text-ink-2">{tr("确认上架后，技能包与能力指纹立即注册到网关，按 90/5/5（无协作者时 95/5）托管清分台账规则结算。", "Once published, your pack and fingerprint register on the gateway with 90/5/5 (or 95/5 solo) escrow ledger settlement rules.")}</p>}
  </> });

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ol className="flex shrink-0 flex-wrap items-center gap-y-1 border-b border-line px-4 py-2" aria-label={tr("上架的三步", "The three steps of listing")}>
        {stepNames.map((name, i) => (
          <li key={i} className="flex items-center">
            {i > 0 && <span aria-hidden className="mx-1.5 h-px w-5 bg-line" />}
            <button type="button" onClick={() => setAt(i)} disabled={step !== null} aria-current={i === at ? "step" : undefined}
              className={`flex items-center gap-2 rounded-md px-2 py-1 text-[13px] ${i === at ? "font-semibold text-ink" : "text-mute hover:text-ink"}`}>
              <span className={`num grid size-5 place-items-center rounded-full text-[11.5px] font-semibold ${i === at ? "bg-ink text-card" : i < at ? "bg-ok/20 text-ok" : "bg-rule text-mute"}`}>{i < at ? "✓" : i + 1}</span>
              {name}
            </button>
          </li>
        ))}
      </ol>

      <div className="min-h-0 flex-1">
        <div hidden={at !== 0} className="h-full min-h-0">
          {choosing ? <Panes wide cols="minmax(270px, 0.8fr) minmax(0, 1.25fr)">{chooser}{delivery}</Panes> : (
            <div className="h-full overflow-y-auto">
              <div className="mx-auto flex min-h-full max-w-2xl flex-col justify-center gap-4 p-5">
                {dropZone(true)}
                <button type="button" onClick={() => setOther(true)} className="self-center rounded-md px-3 py-1.5 text-[12.5px] text-mute hover:bg-rule/60 hover:text-ink">
                  <span className="font-semibold text-ink-2">{tr("其他类型", "Other types")}</span>{tr("：模型、算力、数据、物理 AI", ": models, compute, data, physical AI")}
                </button>
              </div>
            </div>
          )}
        </div>
        <div hidden={at !== 1} className="h-full min-h-0">
          {skill ? <Panes wide cols="minmax(0, 1fr) minmax(0, 1.15fr)">{buyerPane}{packPane}</Panes>
            : <div className="h-full overflow-y-auto p-3.5"><div className="mx-auto max-w-2xl">{buyerPane}</div></div>}
        </div>
        <div hidden={at !== 2} className="h-full min-h-0">
          <div className="h-full overflow-y-auto p-3.5"><div className="mx-auto max-w-xl">{summary}</div></div>
        </div>
      </div>

      <footer className="shrink-0 space-y-2.5 border-t border-line bg-card px-5 py-3">
        {error && <Notice tone="error" onClose={() => setError(null)}>{error}</Notice>}
        {done && <Notice tone="ok" onClose={() => setDone(null)}>{tr(`已上架，登记编号 #${done.listingId}。`, `Published as listing #${done.listingId}. `)}<a className="font-semibold underline underline-offset-2" href={`#/listing/${encodeURIComponent(done.id)}`}>{tr("去看商品页", "Open the listing")}</a></Notice>}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          {at > 0 && <Button tone="ghost" disabled={step !== null} onClick={() => setAt(at - 1)}>{tr("上一步", "Back")}</Button>}
          {step !== null
            ? <ol className="flex min-w-0 flex-1 flex-wrap justify-end gap-x-4 text-[12.5px]" aria-live="polite">{stages.map((name, i) => <li key={name} className={i < step ? "text-ok" : i === step ? "font-semibold text-ink" : "text-mute"}>{i < step ? "✓ " : ""}{name}</li>)}</ol>
            : <span className="min-w-0 flex-1 basis-40 text-right text-[12px] leading-snug text-mute">{intaking ? tr("AI 正在整理，完成后自动到下一步", "The AI is reading it; the next step opens when it is done") : tr(`第 ${at + 1} 步，共 3 步`, `Step ${at + 1} of 3`)}</span>}
          {at < 2
            ? <Button tone="ink" disabled={intaking} onClick={() => setAt(at + 1)}>{tr("下一步", "Next")}</Button>
            : <Button tone="seal" onClick={submit} busy={step !== null} disabled={step !== null || !wallet || agentId === null || typeof ready === "string"}>{step !== null ? `${stages[Math.min(step, 2)]}…` : tr("确认上架并生效", "Publish & Activate")}</Button>}
        </div>
      </footer>
      <AlipayCheckoutModal
        open={alipayStakeAllowed && stakeModalOpen}
        onClose={() => setStakeModalOpen(false)}
        title={tr("支付宝卖家担保押金缴纳", "Alipay Seller Guarantee Stake")}
        subtitle={base.name || base.nameEn || tr("能力上架保证金", "Listing guarantee deposit")}
        request={alipayStakeAllowed && stakeModalOpen ? {
          kind: "stake",
          amountFen: Math.max(1, Math.round((Number(base.stake) || 0) * 100)),
          subject: tr(`上架担保押金 · ${base.name || base.nameEn || "能力"}`, `Listing stake · ${base.nameEn || base.name || "Listing"}`),
          meta: { alipayAccount: sellerAlipayId, agentId: agentId ? String(agentId) : undefined },
          channel: "auto",
        } : null}
        onPaid={s => {
          setStakePaidTrade(s.tradeNo || s.outTradeNo);
          setStakeModalOpen(false);
        }}
      />
    </div>
  );
}
