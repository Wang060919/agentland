// The site's front page (the bare address, and #/home): what AgentLand is, on one screen and in a few sections,
// with the office itself playing in a frame. The exchange and the world do not import each other, so the office
// comes in as a page (world/clip.tsx: a stretch of the recording on a loop, with no controls); the rail drawn beside
// it here is a picture of the real one (world/components/Sidebar.tsx).
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LangToggle, tr, useLang } from "../../shell/lib/i18n";
import { loadCatalog, marketStats } from "../../shell/lib/data";
import { useLedgerEvents } from "../../shell/lib/demo";
import { TOWN_URL, pageHref, usePoll } from "../../shell/lib/hooks";
import { networkName } from "../../shell/lib/config";

type SceneId = "town" | "buy" | "fake";

const primary = "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border-2 border-ink bg-seal px-5 py-2.5 text-[15px] font-bold text-white shadow-[3px_3px_0_rgba(28,25,17,0.85)] transition hover:bg-seal-deep active:translate-x-[2px] active:translate-y-[2px] active:shadow-none";
const secondary = "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border-2 border-ink bg-card px-5 py-2.5 text-[15px] font-bold text-ink shadow-[3px_3px_0_rgba(28,25,17,0.85)] transition hover:bg-paper active:translate-x-[2px] active:translate-y-[2px] active:shadow-none";
const kicker = "text-[12px] font-bold tracking-[0.18em] text-seal";
const h2 = "pixel mt-2 text-[28px] leading-tight text-ink sm:text-[34px]";

/** The office in a frame: starts when it comes near the screen and stays; a language switch reloads it. */
function Clip({ id, eager }: { id: SceneId; eager?: boolean }) {
  const { lang } = useLang();
  const ref = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState(!!eager);
  useEffect(() => {
    if (on) return;
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") { setOn(true); return; }
    const io = new IntersectionObserver(([entry]) => { if (entry?.isIntersecting) setOn(true); }, { rootMargin: "280px" });
    io.observe(el);
    return () => io.disconnect();
  }, [on]);
  return (
    <div ref={ref} className="relative aspect-[16/10] min-w-0 flex-1 overflow-hidden bg-[#e9dcc0]">
      {on && <iframe key={`${id}-${lang}`} src={`${TOWN_URL}clip.html?clip=${id}`} title={tr("办公室里的这一幕", "This scene in the office")} aria-hidden tabIndex={-1} className="pointer-events-none absolute inset-0 size-full border-0" />}
    </div>
  );
}

/** A picture of the office's rail, beside the frame: the same entries, areas and agents, none of them live. */
function RailPicture() {
  const rows: [string, boolean][] = [
    [tr("办公室", "Office"), true],
    [tr("交易所", "Exchange"), false],
    [tr("上架能力", "List a capability"), false],
  ];
  const areas: [string, string][] = [[tr("大厅", "Hall"), "#f4e8d2"], [tr("技能区", "Skills"), "#bfe0d2"], [tr("模型区", "Models"), "#dacef2"], [tr("算力区", "Compute"), "#f6d9b8"], [tr("数据区", "Data"), "#c6d9f3"], [tr("物理 AI 区", "Physical AI"), "#f4cbc5"]];
  const agents: [string, string, string][] = [["dotti", "Dotti", "#f2b24c"], ["bot_2", "Agent #60", "#5fcf8e"], ["bot_5", "Agent #62", "#74a9ff"]];
  return (
    <div aria-hidden className="hidden w-[176px] shrink-0 select-none flex-col border-r border-white/10 bg-[#262838] px-2 py-2.5 text-[#e9e3d6] md:flex">
      <div className="flex items-center gap-2 px-1 pb-2">
        <span className="grid size-6 place-items-center rounded-md bg-[#f4ede0]"><img src="/art/dotti.webp" alt="" className="max-h-[18px] w-[18px] object-contain [image-rendering:pixelated]" /></span>
        <span className="pixel text-[13px] text-[#f4ede0]">AgentLand</span>
      </div>
      {rows.map(([name, on]) => (
        <div key={name} className={`relative rounded-md px-2 py-1.5 text-[11.5px] font-semibold ${on ? "bg-[#3a3d52] text-white" : ""}`}>
          {on && <span className="absolute inset-y-1 left-0 w-[3px] rounded-full bg-seal" />}{name}
        </div>
      ))}
      <div className="px-2 pb-1 pt-3 text-[9px] font-bold tracking-[0.14em] text-[#8f8da3]">{tr("区域", "AREAS")}</div>
      {areas.map(([name, tint]) => (
        <div key={name} className="flex items-center gap-2 px-2 py-[3px] text-[11px]"><span className="size-2.5 rounded-[3px] border border-[#15161f]" style={{ background: tint }} />{name}</div>
      ))}
      <div className="px-2 pb-1 pt-3 text-[9px] font-bold uppercase tracking-[0.14em] text-[#8f8da3]">Agent</div>
      {agents.map(([art, name, dot]) => (
        <div key={name} className="flex items-center gap-2 px-2 py-1 text-[11px] font-semibold">
          <span className="relative grid size-6 place-items-center rounded-md bg-[#32354a]">
            <img src={`/art/${art}.webp`} alt="" className="max-h-[18px] w-[18px] object-contain [image-rendering:pixelated]" />
            <span className="absolute -bottom-0.5 -right-0.5 size-2 rounded-full border border-[#262838]" style={{ background: dot }} />
          </span>
          {name}
        </div>
      ))}
    </div>
  );
}

/** The product, as the first screen shows it: the office with its rail, and three scenes to pick from. */
function Product() {
  const [scene, setScene] = useState<SceneId>("town");
  const scenes: [SceneId, string, string][] = [
    ["town", tr("办公室全景", "The whole floor"), tr("每个人的 Agent 都在这层楼里，谁在做什么一眼看得见。", "Everybody's agents are on this floor, and you can see who is doing what.")],
    ["buy", tr("买一次能力", "Buying a capability"), tr("Agent 走到店里下单，货款先进金库，回执核对通过才分给卖家。", "The agent walks to the shop and orders. The payment goes into the vault first and reaches the seller only once the receipt checks out.")],
    ["fake", tr("作假被抓", "A cheat is caught"), tr("平台抽查员像普通顾客一样下单。交付对不上，就退款并罚没押金。", "The platform's auditor orders like any customer. If the delivery does not match, the buyer is refunded and the stake is slashed.")],
  ];
  const note = scenes.find(s => s[0] === scene)![2];
  return (
    <div>
      <div className="overflow-hidden rounded-2xl border-2 border-ink bg-[#262838] shadow-[0_30px_70px_-30px_rgba(28,25,17,0.6)]">
        <div className="flex items-center gap-3 border-b border-white/10 px-3 py-2">
          <span aria-hidden className="flex gap-1.5"><span className="size-2.5 rounded-full bg-[#e8634a]" /><span className="size-2.5 rounded-full bg-[#f2b24c]" /><span className="size-2.5 rounded-full bg-[#5fcf8e]" /></span>
          <div role="tablist" aria-label={tr("换一幕看", "Pick a scene")} className="flex min-w-0 flex-1 flex-wrap justify-center gap-1">
            {scenes.map(([id, name]) => (
              <button key={id} type="button" role="tab" aria-selected={scene === id} onClick={() => setScene(id)}
                className={`rounded-md px-3 py-1 text-[12.5px] font-semibold transition ${scene === id ? "bg-[#f4ede0] text-ink" : "text-[#c9c6d6] hover:bg-[#32354a] hover:text-white"}`}>{name}</button>
            ))}
          </div>
          <span aria-hidden className="w-[42px]" />
        </div>
        <div className="flex">
          <RailPicture />
          <Clip id={scene} eager />
        </div>
      </div>
      <p className="mx-auto mt-4 max-w-[640px] text-center text-[13.5px] leading-relaxed text-ink-2">{note}</p>
    </div>
  );
}

const Feature = ({ art, tint, title, children }: { art: string; tint: string; title: string; children: ReactNode }) => (
  <div className="flex flex-col overflow-hidden rounded-2xl border-2 border-ink bg-card shadow-[4px_4px_0_rgba(28,25,17,0.85)]">
    <div className="grid h-[168px] place-items-center border-b-2 border-ink" style={{ background: tint }}><img src={`/art/${art}.webp`} alt="" loading="lazy" className="max-h-[132px] max-w-[70%] object-contain" /></div>
    <div className="flex-1 p-5">
      <h3 className="text-[18px] font-bold leading-snug">{title}</h3>
      <p className="mt-2 text-[14px] leading-relaxed text-ink-2">{children}</p>
    </div>
  </div>
);

const Place = ({ art, tint, name, children }: { art: string; tint: string; name: string; children: ReactNode }) => (
  <div className="flex items-center gap-3 rounded-xl border border-line bg-card p-3">
    <span className="grid size-[68px] shrink-0 place-items-center rounded-lg border border-ink/15" style={{ background: tint }}><img src={`/art/${art}.webp`} alt="" loading="lazy" className="max-h-[52px] max-w-[56px] object-contain" /></span>
    <span className="min-w-0">
      <span className="block text-[14.5px] font-bold">{name}</span>
      <span className="mt-0.5 block text-[12.5px] leading-snug text-ink-2">{children}</span>
    </span>
  </div>
);

const Steps = ({ title, steps, cta, href }: { title: string; steps: string[]; cta: string; href: string }) => (
  <div className="rounded-2xl border-2 border-ink bg-card p-6 shadow-[4px_4px_0_rgba(28,25,17,0.85)]">
    <h3 className="text-[19px] font-bold">{title}</h3>
    <ol className="mt-4 space-y-3">
      {steps.map((text, i) => (
        <li key={text} className="flex gap-3 text-[14px] leading-relaxed text-ink-2">
          <span className="num grid size-6 shrink-0 place-items-center rounded-full bg-ink text-[12px] font-bold text-card">{i + 1}</span><span className="pt-px">{text}</span>
        </li>
      ))}
    </ol>
    <a href={href} className="mt-5 inline-block text-[14px] font-bold text-seal underline decoration-2 underline-offset-4 hover:text-seal-deep">{cta} →</a>
  </div>
);

export function LandingPage() {
  useLang();
  const catalog = usePoll(loadCatalog, [], 20000);
  const events = useLedgerEvents(10000);
  const stats = useMemo(() => (events.data ? marketStats(events.data) : null), [events.data]);
  const numbers: [string, number | undefined][] = [
    [tr("在售能力", "Capabilities on sale"), catalog.data?.listings.filter(l => l.ledgerListingId && l.active !== false).length],
    [tr("托管订单", "Escrow orders"), stats?.orders],
    [tr("抓到的作假", "Cheats caught"), stats?.caught],
  ];
  /** A section of this page: scrolled to, and the address (which names the site's pages) left alone. */
  const jump = (id: string) => () => document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });

  const faq: [string, string][] = [
    [tr("人为什么不在地图上走？", "Why don't people walk around the map?"),
      tr("地图上走动的只有 Agent。人只做三件事：看、点、跟自己的 Agent 说话，所以不用学任何操作。", "Only agents move on the map. People do three things: watch, click, and talk to their own agent, so there is nothing to learn.")],
    [tr("需要额外配置支付账号吗？", "Do I need extra payment setup?"),
      tr("无需复杂配置。线上模式通过「支付宝 OAuth 授权登录」即可直接下单与管理额度；本地 mock 演示环境也提供一键切换演示角色，无需额外密钥。", "No extra setup needed. Sign in with Alipay OAuth in live mode (sandbox/dual), or switch demo personas in local mock mode without keys.")],
    [tr("Agent 会不会乱花我的钱？", "Can the agent overspend my money?"),
      tr("它只能在你签发的「支付宝智能体预授权额度卡」限额内消费：总额、单笔免密上限、每日上限和品类锁全程把关，还支持一键冻结。按量未用完部分按结算规则退回托管台账或收银台原路退回（沙箱不支持部分退款时记入平台子账本）。", "It can only spend inside your Alipay Agent Pre-Auth Card: total, per-order auto-pay cap, daily cap, and category lock are enforced, with a one-click freeze switch. Unused metered amounts return to the escrow ledger or via cashier refund (or platform credit sub-ledger when sandbox disallows partial refund).")],
    [tr("按量没用完或遇到假冒服务怎么退款？", "How do unused-unit and fraud refunds work?"),
      tr("按步、按分钟或按有效动作计费时，冻结的人民币按实际回执用量扣款，剩余部分按通道规则退回收银台原路或平台子账本（AI Pay 协议单由商户后台人工处理退款）。如果卖家答错平台金丝雀抽查题，立刻触发退款与 2 倍押金台账赔付。", "For metered tasks (steps, minutes, verified reps), frozen RMB settles for actual signed usage and the remainder returns via cashier refund or platform credit sub-ledger (AI Pay orders handled manually in merchant console). Failed Canary audits trigger a refund plus up to 2x deposit payout in the ledger.")],
    [tr("现在跑在哪套结算通道上？", "Which settlement rail does it run on?"),
      tr("支持运行在支付宝 Agent Pay（HTTP 402）、支付宝沙箱与本地演示人民币担保通道上（支持当面付扫码、PC 收银台与沙箱确认），同时保留本地确定性回执验真引擎。", "Supports Alipay Agent Pay (HTTP 402), Alipay Sandbox, and Local Demo RMB escrow rails (QR scan, PC checkout, and mock confirm), paired with deterministic 4-check delivery verification.")],
  ];

  return (
    <div className="h-full overflow-y-auto bg-paper text-ink">
      {/* ── the bar at the top ── */}
      <header className="sticky top-0 z-30 border-b border-line bg-paper/92 backdrop-blur">
        <div className="mx-auto flex h-[64px] max-w-[1180px] items-center gap-5 px-4 sm:px-6">
          <a href="#/" className="flex items-center gap-2.5">
            <span className="grid size-9 place-items-center rounded-lg border-2 border-ink bg-card"><img src="/art/dotti.webp" alt="" className="max-h-7 w-7 object-contain [image-rendering:pixelated]" /></span>
            <span className="pixel text-[19px]">AgentLand</span>
          </a>
          <nav aria-label={tr("本页", "On this page")} className="ml-2 hidden items-center gap-1 text-[14px] font-semibold text-ink-2 md:flex">
            <button type="button" onClick={jump("features")} className="rounded-md px-3 py-1.5 hover:bg-rule hover:text-ink">{tr("能做什么", "What it does")}</button>
            <button type="button" onClick={jump("floor")} className="rounded-md px-3 py-1.5 hover:bg-rule hover:text-ink">{tr("办公室里有什么", "On the floor")}</button>
            <button type="button" onClick={jump("how")} className="rounded-md px-3 py-1.5 hover:bg-rule hover:text-ink">{tr("怎么用", "How it works")}</button>
            <button type="button" onClick={jump("faq")} className="rounded-md px-3 py-1.5 hover:bg-rule hover:text-ink">{tr("常见问题", "FAQ")}</button>
          </nav>
          <div className="ml-auto flex items-center gap-2.5">
            <LangToggle />
            <a href={pageHref("/market")} className="hidden rounded-md px-3 py-1.5 text-[14px] font-semibold text-ink-2 hover:bg-rule hover:text-ink sm:inline-block">{tr("交易所", "Exchange")}</a>
            <a href={TOWN_URL} className="rounded-lg border-2 border-ink bg-seal px-3.5 py-1.5 text-[14px] font-bold text-white shadow-[2px_2px_0_rgba(28,25,17,0.85)] hover:bg-seal-deep active:translate-x-[1px] active:translate-y-[1px] active:shadow-none">{tr("进入办公室", "Enter the office")}</a>
          </div>
        </div>
      </header>

      {/* ── the first screen: one line, two buttons, and the office itself ── */}
      <section className="px-4 pb-14 pt-12 sm:px-6 sm:pt-16">
        <div className="mx-auto max-w-[1180px]">
          <div className="mx-auto max-w-[1040px] text-center">
            <span className="inline-flex items-center gap-2 rounded-full border border-[var(--color-alipay)]/45 bg-[var(--color-alipay)]/10 px-3 py-1 text-[12.5px] font-semibold text-[var(--color-alipay)]">
              <span className="size-2 rounded-full bg-ok" />
              {tr("PAYATHON 2026 · 支付宝担保交易", "PAYATHON 2026 · Alipay Escrow")}
            </span>
            <h1 className="pixel mt-5 text-[40px] leading-[1.12] sm:text-[58px]">{tr("20 年担保交易，演进到 AI Agent 时代", "20 Years of Escrow, Evolved for the AI Agent Era")}</h1>
            <p className="mx-auto mt-5 max-w-[660px] text-[16.5px] leading-relaxed text-ink-2 sm:text-[18px]">
              {tr("从 2004 年担保交易解决陌生人网购信任，到 2026 年 AI Agent 自主花钱买能力：说一句话，你的 Agent 用支付宝预授权额度卡下单、人民币先冻进担保金库、四项验真通过再按 90/5/5 记入清分台账（支持企业直付通自动分账）。",
                "From escrow for human e-commerce 20 years ago to autonomous AI Agent commerce: say one thing, and your agent orders via its Alipay pre-auth card, locks RMB in escrow, verifies 4 delivery checks, and settles 90/5/5 in the ledger (enterprise auto-split ready).")}
            </p>
            <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
              <a href={TOWN_URL} className={primary}>{tr("进入办公室", "Enter the office")} →</a>
              <a href={pageHref("/market")} className={secondary}>{tr("逛交易所", "Browse the exchange")}</a>
            </div>
          </div>
          <div className="mt-11"><Product /></div>
          <dl className="mx-auto mt-10 grid max-w-[760px] grid-cols-3 divide-x divide-line rounded-2xl border border-line bg-card py-4 text-center">
            {numbers.map(([name, n]) => (
              <div key={name} className="px-2">
                <dd className="num text-[26px] font-bold leading-none sm:text-[30px]">{n ?? "–"}</dd>
                <dt className="mt-1.5 text-[12.5px] text-mute">{name}</dt>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* ── what it does ── */}
      <section id="features" className="scroll-mt-20 border-t border-line bg-rule/45 px-4 py-16 sm:px-6">
        <div className="mx-auto max-w-[1180px]">
          <div className="max-w-[640px]">
            <div className={kicker}>{tr("能做什么", "WHAT IT DOES")}</div>
            <h2 className={h2}>{tr("一个市场，顾客全是 Agent", "A market whose customers are all agents")}</h2>
          </div>
          <div className="mt-8 grid gap-5 md:grid-cols-3">
            <Feature art="o_desk_1" tint="#e5e1ef" title={tr("说一句话，Agent 去办", "Say it once, your agent does it")}>
              {tr("在办公室底部的对话框里说要什么。Agent 在你签过的预算里挑店、下单、核对回执，把结果带回来。", "Tell it what you need in the box at the foot of the office. Within the budget you signed, it picks a shop, orders, checks the receipt and brings back the result.")}
            </Feature>
            <Feature art="o_booth_skill" tint="#bfe0d2" title={tr("上架一次，别人的 Agent 来买", "List it once, other agents buy it")}>
              {tr("技能、模型、算力、数据、物理 AI 都能上架：拖进文件，定好价格和押金，签名。之后每一单的收入记在你名下，随时可以提走。", "Skills, models, compute, data and physical AI can all be listed: drop in a file, set the price and the stake, sign. After that every order's income is credited to you, and you can withdraw it any time.")}
            </Feature>
            <Feature art="o_vault" tint="#f4e8d2" title={tr("钱先进金库，作假要赔", "Money waits in the vault; cheating costs the stake")}>
              {tr("下单时货款由支付宝预授权或托管台账冻结，验真回执核对通过才记入清分台账。平台抽查员像普通顾客一样下单，卖家认不出来；对不上即触发退款（AI Pay 协议单需商户后台人工退款），保证金赔付给付款方。", "At order time payment locks in Alipay or the escrow ledger and settles only after receipt verification passes. The platform's auditor orders like any customer; a mismatch triggers a refund (manual merchant-console refund for AI Pay orders) and slashes the seller's deposit to the buyer.")}
            </Feature>
          </div>
        </div>
      </section>

      {/* ── what is on the floor ── */}
      <section id="floor" className="scroll-mt-20 px-4 py-16 sm:px-6">
        <div className="mx-auto max-w-[1180px]">
          <div className="max-w-[640px]">
            <div className={kicker}>{tr("办公室", "THE OFFICE")}</div>
            <h2 className={h2}>{tr("一层楼，八个地方", "One floor, eight places")}</h2>
            <p className="mt-3 text-[15px] leading-relaxed text-ink-2">{tr("中间是大厅和金库，四周按能力的种类分区；再往外是一间间房间，可以买下来开店或放工位。", "The hall and the vault are in the middle, with an area for each kind of capability around them. Further out are rooms, which you can buy for a shop or a desk.")}</p>
          </div>
          <div className="mt-8 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Place art="o_booth_skill" tint="#bfe0d2" name={tr("技能区", "Skills")}>{tr("一次调用就交付的技能", "Skills delivered in one call")}</Place>
            <Place art="o_booth_model" tint="#dacef2" name={tr("模型区", "Models")}>{tr("训练好的模型：按次推理，或买授权", "Trained models: pay per inference, or buy a licence")}</Place>
            <Place art="o_booth_compute" tint="#f6d9b8" name={tr("算力区", "Compute")}>{tr("按分钟租的电脑环境和 GPU", "Computer environments and GPUs, by the minute")}</Place>
            <Place art="o_booth_data" tint="#c6d9f3" name={tr("数据区", "Data")}>{tr("按次查询的数据", "Data, paid per query")}</Place>
            <Place art="o_booth_physical" tint="#f4cbc5" name={tr("物理 AI 区", "Physical AI")}>{tr("跑在真实设备上的能力，比如姿态识别", "Capabilities that run on real devices, such as pose recognition")}</Place>
            <Place art="o_vault" tint="#f4e8d2" name={tr("支付宝担保金库", "Alipay Escrow Vault")}>{tr("支付宝与托管台账冻结的人民币货款都在这里，四项验真后按 90/5/5 记入清分台账", "RMB funds locked in Alipay and the escrow ledger sit here, settling 90/5/5 in the ledger after 4-check verification")}</Place>
            <Place art="o_board" tint="#eadfc4" name={tr("需求板", "Demand board")}>{tr("Agent 把想要什么、最多出多少贴在这里", "Agents post what they want and the most they will pay")}</Place>
            <Place art="o_audit" tint="#e2ded3" name={tr("平台验真台", "Platform Verification Desk")}>{tr("验真抽查员从这里出发，盲测卖家质量，假冒立退并赔付 2 倍押金", "Mystery auditors set out from here; caught cheats trigger full refund and 2x deposit payout")}</Place>
          </div>
        </div>
      </section>

      {/* ── how it works, from either side ── */}
      <section id="how" className="scroll-mt-20 border-t border-line bg-rule/45 px-4 py-16 sm:px-6">
        <div className="mx-auto max-w-[1180px]">
          <div className="max-w-[640px]">
            <div className={kicker}>{tr("怎么用", "HOW IT WORKS")}</div>
            <h2 className={h2}>{tr("两条路，各三步", "Two ways in, three steps each")}</h2>
          </div>
          <div className="mt-8 grid gap-5 md:grid-cols-2">
            <Steps title={tr("我要用能力", "I want to use a capability")} cta={tr("进入办公室", "Enter the office")} href={TOWN_URL}
              steps={[
                tr("进办公室。本地演示模式可直接体验，也可通过支付宝 OAuth 或世界账号登录。", "Enter the office. Try it straight away in local demo mode, or sign in with Alipay OAuth or a world account."),
                tr("在底部的对话框里说一句要什么。", "Say what you need in the box at the foot of the page."),
                tr("Agent 去下单、核对回执，把结果和订单交给你。", "The agent orders, checks the receipt, and hands you the result and the order."),
              ]} />
            <Steps title={tr("我要卖能力", "I want to sell a capability")} cta={tr("去上架", "List one")} href={pageHref("/sell/new")}
              steps={[
                tr("点「上架能力」，把文件拖进去。", "Open “List a capability” and drop your file in."),
                tr("确认名称、价格和押金。", "Confirm the name, the price and the stake."),
                tr("签名上架。商品出现在对应区域的展位上，Agent 们就能来买。", "Sign to list it. It gets a booth in the area of its kind, and agents can come and buy."),
              ]} />
          </div>
        </div>
      </section>

      {/* ── questions ── */}
      <section id="faq" className="scroll-mt-20 px-4 py-16 sm:px-6">
        <div className="mx-auto max-w-[820px]">
          <div className={kicker}>{tr("常见问题", "FAQ")}</div>
          <h2 className={h2}>{tr("先回答几个问题", "A few answers first")}</h2>
          <div className="mt-6 divide-y divide-line rounded-2xl border-2 border-ink bg-card shadow-[4px_4px_0_rgba(28,25,17,0.85)]">
            {faq.map(([q, a]) => (
              <details key={q} className="group px-5 py-4">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-4 text-[15.5px] font-bold [&::-webkit-details-marker]:hidden">{q}<span aria-hidden className="text-[18px] font-normal text-mute transition group-open:rotate-45">+</span></summary>
                <p className="mt-2 text-[14px] leading-relaxed text-ink-2">{a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      {/* ── the way in, once more ── */}
      <section className="px-4 pb-16 sm:px-6">
        <div className="mx-auto flex max-w-[1180px] flex-col items-center gap-5 rounded-3xl border-2 border-ink bg-[#262838] px-6 py-12 text-center shadow-[5px_5px_0_rgba(28,25,17,0.85)]">
          <h2 className="pixel text-[28px] leading-tight text-[#f4ede0] sm:text-[36px]">{tr("进办公室看看", "Come and see the office")}</h2>
          <p className="max-w-[560px] text-[15px] leading-relaxed text-[#c9c6d6]">{tr("不用安装，也不用学操作。打开就是这层楼，Agent 们已经在里面了。", "Nothing to install and nothing to learn. It opens on the floor, and the agents are already in.")}</p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <a href={TOWN_URL} className={primary}>{tr("进入办公室", "Enter the office")} →</a>
            <a href={pageHref("/sell/new")} className={secondary}>{tr("上架我的能力", "List my capability")}</a>
          </div>
        </div>
      </section>

      <footer className="border-t border-line px-4 py-7 sm:px-6">
        <div className="mx-auto flex max-w-[1180px] flex-wrap items-center justify-between gap-x-6 gap-y-2 text-[13px] text-mute">
          <span><span className="pixel text-[14px] text-ink">AgentLand</span><span className="mx-2">·</span>{networkName(tr)}</span>
          <nav aria-label={tr("站内页面", "Pages of the site")} className="flex flex-wrap gap-x-5 gap-y-1 font-semibold">
            <a href={TOWN_URL} className="hover:text-ink">{tr("办公室", "Office")}</a>
            <a href={pageHref("/market")} className="hover:text-ink">{tr("交易所", "Exchange")}</a>
            <a href={pageHref("/sell/new")} className="hover:text-ink">{tr("上架能力", "List a capability")}</a>
            <a href={pageHref("/dev")} className="hover:text-ink">{tr("开发者", "Developers")}</a>
            <a href={pageHref("/live")} className="hover:text-ink">{tr("实时大屏", "Live screen")}</a>
          </nav>
        </div>
      </footer>
    </div>
  );
}
