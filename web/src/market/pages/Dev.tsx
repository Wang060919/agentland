// Developers: how an agent that lives somewhere else (Claude Code, Codex, any MCP host, a script) buys here, and how
// its owner lets it. Pick a topic on the left; the right side reads the live gateway and chain. web/DESIGN.md §4.7.
import { useState, type ReactNode } from "react";
import { extractAlipayQuote } from "../../shell/lib/alipay";
import { AGENT_URL, GATEWAY_URL } from "../../shell/lib/config";
import { ASSET_TYPES, assetLabel, fetchHealth, formatAmount, isAccountId, lname, type CatalogItem } from "../../shell/lib/ledger";
import { loadCatalog } from "../../shell/lib/data";
import { loadConnect } from "../../agent/lib/external";
import { usePoll } from "../../shell/lib/hooks";
import { getLang, tr } from "../../shell/lib/i18n";
import { HOSTED_AGENT, useAccount } from "../../shell/lib/account";
import { AuthorizeAgent } from "../../agent/components/AuthorizeAgent";
import { Page, Pane, Panes } from "../../shell/components/shell";
import { ASSET_COLOR, Button, Hash, Notice, inputCls } from "../../shell/components/ui";

// ─────────────── small parts ───────────────

function Copy({ text, label }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" onClick={() => { navigator.clipboard?.writeText(text); setDone(true); setTimeout(() => setDone(false), 1400); }}
      className="shrink-0 rounded-md border border-line bg-card px-2.5 py-1 text-[12px] font-semibold text-ink-2 hover:border-ink hover:text-ink">
      {done ? tr("已复制", "Copied") : label ?? tr("复制", "Copy")}
    </button>
  );
}
function Code({ children, copy = true }: { children: string; copy?: boolean }) {
  return (
    <div className="relative">
      <pre className="num overflow-x-auto rounded-lg bg-stage p-4 pr-20 text-[12.5px] leading-relaxed text-cream">{children}</pre>
      {copy && <div className="absolute right-2.5 top-2.5"><Copy text={children} /></div>}
    </div>
  );
}
const H = ({ children }: { children: ReactNode }) => <h3 className="mb-2 text-[14px] font-semibold text-ink">{children}</h3>;
const C = ({ children }: { children: ReactNode }) => <code className="num rounded bg-rule px-1 py-px text-[12.5px] text-ink">{children}</code>;
const Row = ({ k, children }: { k: string; children: ReactNode }) => (
  <div className="grid grid-cols-[150px_minmax(0,1fr)] items-baseline gap-3 border-b border-dashed border-line py-2 text-[13px] last:border-0"><span className="text-mute">{k}</span><span className="min-w-0 break-words">{children}</span></div>
);

/** The gateway's address as other agents should use it: what /connect says, else this page's own setting. */
const useGateway = () => {
  const info = usePoll(loadConnect, [], 0);
  return { info, gw: info.data?.gateway ?? GATEWAY_URL };
};

// ─────────────── topics ───────────────

function ConnectTopic() {
  const { info, gw } = useGateway();
  const zh = getLang() === "zh";
  const skill = `${gw}/skill.md${zh ? "?lang=zh" : ""}`;
  const prompt = tr(`读取 ${skill}，按里面的步骤接入 AgentLand。`, `Read ${skill} and follow it to connect to AgentLand.`);
  const [preview, setPreview] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const show = async () => {
    if (preview !== null) return setPreview(null);
    try { const r = await fetch(skill); if (!r.ok) throw new Error(String(r.status)); setPreview(await r.text()); setFailed(null); }
    catch (e: any) { setFailed(e.message); }
  };
  return (
    <div className="max-w-3xl space-y-7 text-[14px] leading-relaxed text-ink-2">
      <section>
        <p>{tr("把这句话发给你的 Agent，比如 Claude Code、Codex，或者任何能运行命令的 Agent：", "Send this sentence to your agent: Claude Code, Codex, or any agent that can run commands:")}</p>
        <div className="mt-3 flex items-start gap-3 rounded-xl border-2 border-ink bg-paper px-4 py-3.5">
          <p className="min-w-0 flex-1 break-words text-[15px] font-semibold text-ink">{prompt}</p>
          <Copy text={prompt} />
        </div>
        {info.data?.partial && <div className="mt-3"><Notice tone="error">{tr("这个网关还是旧版本，没有 skill.md。用最新代码重启网关后再试。", "This gateway is an older version without skill.md. Restart it from the latest code and try again.")}</Notice></div>}
        {info.error && <div className="mt-3"><Notice tone="error">{tr(`连不上网关 ${GATEWAY_URL}：${info.error}`, `Cannot reach the gateway at ${GATEWAY_URL}: ${info.error}`)}</Notice></div>}
      </section>

      <section>
        <H>{tr("接下来会发生什么", "What happens next")}</H>
        <ol className="list-decimal space-y-2 pl-5">
          <li>{tr("外部 Agent（Claude Code / Codex / OpenClaw）加载 AgentLand MCP 与支付宝官方支付 MCP（@alipay/mcp-server-alipay）。", "The external agent (Claude Code / Codex / OpenClaw) loads both AgentLand MCP and @alipay/mcp-server-alipay.")}</li>
          <li>{tr("调用 POST /invoke/:id 时，网关返回 HTTP 402 人民币报价，并在 header / body 中携带 amtPaymentLink、outTradeNo 与 qrCode。", "Calling POST /invoke/:id returns HTTP 402 with a RMB quote, amtPaymentLink, outTradeNo, and qrCode.")}</li>
          <li>{tr("Agent 通过支付宝 AI 付完成担保付款后，携带 Payment-Proof 或 X-Alipay-Trade 再次请求，拿回结果与四项签名回执。", "Once paid via Alipay AI Pay, the agent retries with Payment-Proof or X-Alipay-Trade to receive the output and 4-check receipt.")}</li>
        </ol>
      </section>

      <section>
        <H>{tr("它会得到五个工具", "The five tools it gets")}</H>
        <div className="overflow-hidden rounded-lg border border-line bg-paper">
          {[
            ["status", tr("预授权额度、人民币余额、进行中订单与支付宝流水状态", "Pre-auth limit, RMB balance, open orders, and Alipay trade status")],
            ["search", tr("搜索在售商品：人民币价格、担保押金、卖家信誉与输入示例", "Search what is on sale: RMB price, guarantee stake, seller reputation, and example input")],
            ["ask", tr("向店铺接待 Agent 免费咨询（不付款）：能不能做、要发什么、多久交付", "Ask a shop's reception agent before buying (free): whether it fits, what to send, and turnaround")],
            ["quote", tr("发起 HTTP 402 询价（含 amtPaymentLink），不付款，校验是否在预授权上限内", "Request HTTP 402 quote (with amtPaymentLink) without paying, and check pre-auth limits")],
            ["buy", tr("支付宝担保冻结 / AI Pay 402 付款 → 取结果 → 核对回执四项 → 分账或退赔", "Freeze Alipay escrow / AI Pay 402 → collect → verify 4 receipt checks → settle or refund")],
          ].map(([name, what]) => (
            <div key={name} className="grid grid-cols-[80px_minmax(0,1fr)] gap-3 border-b border-dashed border-line px-3.5 py-2.5 text-[13px] last:border-0"><span className="num font-semibold text-ink">{name}</span><span>{what}</span></div>
          ))}
        </div>
        <p className="mt-2 text-[12.5px] text-mute">{tr("同样的五件事也能用命令行做：node agentland.mjs status | search | ask | quote | buy，每条都输出 JSON。", "The same five work from the command line: node agentland.mjs status | search | ask | quote | buy, each printing JSON.")}</p>
      </section>

      <section>
        <H>{tr("配合支付宝 MCP 与外部 Agent 加载", "Load with Alipay MCP & External Agents")}</H>
        <p className="mb-2">{tr("支付宝官方支付 MCP（@alipay/mcp-server-alipay）：", "Official Alipay Payment MCP (@alipay/mcp-server-alipay):")}</p>
        <Code>{`npx -y @alipay/mcp-server-alipay`}</Code>
        <p className="mb-2 mt-4">{tr("AgentLand 能力市场 MCP（Claude Code）：", "AgentLand Marketplace MCP (Claude Code):")}</p>
        <Code>{"claude mcp add --scope user agentland -- node ~/.agentland/agentland.mjs mcp"}</Code>
        <p className="mb-2 mt-4">Codex{tr("（写进 ~/.codex/config.toml，路径写成绝对路径）：", " (in ~/.codex/config.toml, with an absolute path):")}</p>
        <Code>{`[mcp_servers.agentland]
command = "node"
args = ["/ABSOLUTE/PATH/.agentland/agentland.mjs", "mcp"]
tool_timeout_sec = 300`}</Code>
        <p className="mt-2 text-[12.5px] text-mute">{tr("客户端要先装好（skill.md 第 1 步），宿主重启后工具才会出现。", "Install the client first (step 1 of skill.md); the tools appear once the host restarts.")}</p>
      </section>

      <section>
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <H>skill.md</H>
          <div className="flex gap-2">
            <Button tone="ghost" onClick={show}>{preview !== null ? tr("收起", "Hide") : tr("在这里看全文", "Show it here")}</Button>
            <a href={skill} target="_blank" rel="noreferrer" className="inline-flex items-center rounded-md border border-line px-3.5 py-2 text-[13.5px] font-semibold hover:border-ink">{tr("新窗口打开", "Open")}</a>
          </div>
        </div>
        {failed && <Notice tone="error">{tr(`读不到 skill.md（${failed}）`, `Could not load skill.md (${failed})`)}</Notice>}
        {preview !== null && <pre className="max-h-[520px] overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-paper p-4 text-[12.5px] leading-relaxed text-ink">{preview}</pre>}
      </section>
    </div>
  );
}

function NetworkTopic() {
  const { info, gw } = useGateway();
  const health = usePoll(fetchHealth, [], 8000);
  const i = info.data;
  const up = health.data && !health.error;
  const alipayMode = health.data?.alipay?.mode ?? "mock";
  const railLabel = alipayMode === "aipay" || alipayMode === "dual"
    ? tr("支付宝 Agent Pay (HTTP 402 · CNY ¥)", "Alipay Agent Pay (HTTP 402 · CNY ¥)")
    : alipayMode === "sandbox"
      ? tr("支付宝沙箱担保结算 (CNY ¥)", "Alipay Sandbox Escrow (CNY ¥)")
      : tr("本地演示人民币担保通道 (CNY ¥)", "Local Demo RMB Escrow (CNY ¥)");
  return (
    <div className="max-w-3xl space-y-6 text-[14px] text-ink-2">
      <div className="flex items-center gap-2 text-[13px]">
        <span className={`size-2 rounded-full ${up ? "bg-ok" : health.loading ? "bg-wait" : "bg-seal-deep"}`} />
        <span className="font-semibold text-ink">{up ? tr("网关在线", "Gateway online") : health.loading ? tr("检查中…", "Checking…") : tr("网关不在线", "Gateway offline")}</span>
        <span className="text-mute">{tr("每 8 秒检查一次", "checked every 8 seconds")}</span>
      </div>
      <div className="rounded-lg border border-line bg-paper px-4 py-1">
        <Row k={tr("结算模式", "Settlement rail")}>{railLabel}</Row>
        <Row k={tr("网关", "Gateway")}><span className="num">{gw}</span> <Copy text={gw} /></Row>
        <Row k={tr("计价货币", "Currency")}><span className="num font-semibold">{tr("人民币 CNY (¥)", "CNY (¥)")}</span></Row>
        <Row k={tr("Alipay 模式", "Alipay mode")}><span className="num">{alipayMode}</span></Row>
        <Row k={tr("沙箱凭证状态", "Sandbox config")}>{health.data?.alipay?.sandboxConfigured ? tr("已配置沙箱密钥", "Sandbox configured") : alipayMode === "mock" ? tr("本地演示模式 (mock)", "Local demo active") : tr("仅 AI Pay 402（未配沙箱直连）", "AI Pay 402 only (Sandbox unconfigured)")}</Row>
        <Row k={tr("AI Pay 402", "AI Pay 402")}>{health.data?.alipay?.aipayConfigured ? tr("已启用 Agent Pay 直连", "Agent Pay enabled") : tr("由网关生成 402 链路", "Gateway 402 link active")}</Row>
        <Row k={tr("授权页地址", "Authorization page")}>{i?.siteUrl ? <span className="num">{i.siteUrl}/#/agent/budget</span> : <span className="text-mute">{tr("网关没设 SITE_URL", "SITE_URL not set on gateway")}</span>}</Row>
      </div>
      <p className="text-[12.5px] text-mute">{tr("机器可读的版本：", "Machine-readable: ")}<a className="num underline decoration-dotted underline-offset-2" href={`${gw}/connect`} target="_blank" rel="noreferrer">{gw}/connect</a>{tr("。外部 Agent 可以设 AGENTLAND_GATEWAY，指向其他信任的网关地址。", ". An outside agent can set AGENTLAND_GATEWAY to point to another trusted gateway instead.")}</p>
    </div>
  );
}

/** What to put in `input` for a listing: the same examples the listing page shows. */
function example(l?: CatalogItem): unknown {
  const kind = l?.custom?.kind;
  if (kind === "text" || kind === "weights") return {};
  if (kind === "agent") return { task: tr("把这件事写完整：它只看得到这段话和附上的文件", "Describe the whole job: it sees only this text and the files"), files: [] };
  if (kind === "node") return (l?.custom?.jobs ?? []).includes("chat") ? { kind: "chat", messages: [{ role: "user", content: tr("用一句话介绍你自己", "Introduce yourself in one sentence") }] } : { kind: "run", runtime: "python", code: "print(1 + 1)", files: [] };
  return ({ Model: { prompt: tr("用 ubiquitous 造一个句子", "Write one example sentence with ubiquitous") }, Physical: { exercise: "squat", reps: 12 }, Compute: { job: "fine-tune", minutes: 3 }, Data: { query: tr("最近 7 天的世界事件", "world events in the last 7 days") }, Skill: { payload: {} } } as Record<string, unknown>)[l?.assetType ?? "Skill"] ?? {};
}

function TryTopic() {
  const catalog = usePoll(loadCatalog, [], 0);
  const items = (catalog.data?.listings ?? []).filter(l => l.ledgerListingId && l.active !== false);
  const [id, setId] = useState("");
  const listing = items.find(l => l.id === id) ?? items[0];
  const [draft, setDraft] = useState<Record<string, string>>({});
  const text = listing ? draft[listing.id] ?? JSON.stringify(example(listing), null, 2) : "";
  const account = useAccount();
  // the agent you act as; with none, the one this site runs (any number works for a quote)
  const [buyer, setBuyer] = useState(account.current ?? HOSTED_AGENT);
  const [res, setRes] = useState<{ status: number; body: any; ms: number; request: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function ask() {
    if (!listing) return;
    setBusy(true); setErr(null); setRes(null);
    let input: unknown;
    try { input = JSON.parse(text); } catch { input = text; } // plain words are sent as they are
    const body = JSON.stringify({ buyerAgentId: buyer.trim() || "0", input, nonce: `try-${Date.now()}` });
    try {
      const t0 = performance.now();
      const r = await fetch(`${GATEWAY_URL}/invoke/${encodeURIComponent(listing.id)}`, { method: "POST", headers: { "content-type": "application/json" }, body });
      setRes({ status: r.status, body: await r.json().catch(() => ({})), ms: Math.round(performance.now() - t0), request: body });
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }
  const q = res?.status === 402 ? res.body.quote : null;
  const alipay402 = res?.status === 402 ? extractAlipayQuote(res.body) : null;
  const alipayMissingTrade = res?.status === 402 && (res.body?.rail === "alipay" || res.body?.quote?.rail === "alipay") && !alipay402;
  const curl = listing && res ? `curl -X POST ${GATEWAY_URL}/invoke/${listing.id} \\\n  -H 'content-type: application/json' \\\n  -d '${res.request.replace(/'/g, "'\\''")}'` : "";

  return (
    <div className="max-w-3xl space-y-5 text-[14px] leading-relaxed text-ink-2">
      <p>{tr("向网关问一次价，看它返回的 402 报价长什么样。这一步不付款，不会产生实际扣款或记账。", "Ask the gateway for one quote and see what its 402 answer looks like. Nothing is paid and nothing is charged or recorded.")}</p>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_160px]">
        <label className="block">
          <span className="mb-1 block text-[12.5px] font-semibold text-ink-2">{tr("商品", "Listing")}</span>
          <select className={inputCls} value={listing?.id ?? ""} onChange={e => { setId(e.target.value); setRes(null); }} disabled={!items.length}>
            {items.map(l => <option key={l.id} value={l.id}>{lname(l)} · {l.id}</option>)}
          </select>
        </label>
        <label className="block">
          <span className="mb-1 block text-[12.5px] font-semibold text-ink-2">buyerAgentId</span>
          <input className={`${inputCls} num`} inputMode="numeric" value={buyer} onChange={e => setBuyer(e.target.value)} />
        </label>
      </div>
      {listing && <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px] text-mute"><span className="inline-flex items-center gap-1.5"><span className="size-2 rounded-full" style={{ background: ASSET_COLOR[listing.assetType ?? ""] }} />{assetLabel(listing.assetType)}</span><span className="num">{formatAmount(listing.price, listing.settleAsset)}</span><span>{tr("登记编号", "Listing")} #{listing.ledgerListingId}</span></div>}
      <label className="block">
        <span className="mb-1 block text-[12.5px] font-semibold text-ink-2">input <span className="font-normal text-mute">{tr("（JSON，也可以直接写一句话）", "(JSON, or plain words)")}</span></span>
        <textarea className={`${inputCls} num min-h-[110px]`} spellCheck={false} value={text} onChange={e => listing && setDraft({ ...draft, [listing.id]: e.target.value })} />
      </label>
      <Button onClick={ask} busy={busy} disabled={!listing || busy}>{tr("问价（不付款）", "Get a quote (pays nothing)")}</Button>
      {catalog.error && <Notice tone="error">{tr(`读不到商品：${catalog.error}`, `Could not read the listings: ${catalog.error}`)}</Notice>}
      {err && <Notice tone="error">{tr(`请求失败：${err}`, `The request failed: ${err}`)}</Notice>}

      {res && (
        <section className="space-y-3">
          <div className="flex items-center gap-3 text-[13px]"><span className={`stamp ${res.status === 402 ? "text-ok" : "text-seal-deep"}`}>HTTP {res.status}</span><span className="num text-mute">{res.ms} ms</span>{res.status !== 402 && <span>{res.body?.message ?? res.body?.error}</span>}</div>
          {alipayMissingTrade && <Notice tone="error">{tr("网关返回 402 支付宝报价但缺少商户订单号 (outTradeNo)", "Gateway returned 402 Alipay quote missing outTradeNo")}</Notice>}
          {(q || alipay402) && (
            <div className="rounded-lg border border-line bg-paper px-4 py-1">
              {alipay402 ? (
                <>
                  <Row k={tr("结算通道", "Rail")}><span className="num font-semibold text-[var(--color-alipay)]">{tr("支付宝 (CNY ¥)", "alipay (CNY ¥)")}</span></Row>
                  <Row k={tr("402 应付金额", "402 Amount")}><b className="num text-ink">{alipay402.displayAmount || `¥${((alipay402.amountFen || 0) / 100).toFixed(2)}`}</b></Row>
                  <Row k={tr("商户订单号", "outTradeNo")}><span className="num">{alipay402.outTradeNo}</span></Row>
                  {alipay402.amtPaymentLink && <Row k="amtPaymentLink"><span className="num break-all text-[var(--color-alipay)]">{alipay402.amtPaymentLink}</span></Row>}
                  {alipay402.qrCode && <Row k="qrCode"><span className="num break-all">{alipay402.qrCode}</span></Row>}
                  <Row k={tr("下一步", "Next")}>{tr("完成 AI Pay / 支付宝付款后，带 Payment-Proof 或 X-Alipay-Trade 重试同一请求", "After Alipay / AI Pay payment, retry the same request with Payment-Proof or X-Alipay-Trade")}</Row>
                </>
              ) : (
                <>
                  <Row k={tr("单价", "Price")}><span className="num">{formatAmount(q.price, q.settleAsset)}</span></Row>
                  <Row k={tr("数量", "Units")}><span className="num">{q.units}</span></Row>
                  <Row k={tr("要托管的金额", "To escrow")}><b className="num text-ink">{formatAmount(q.amount, q.settleAsset)}</b></Row>
                  <Row k={tr("请求哈希", "Request hash")}><Hash value={q.requestHash} head={10} tail={8} /></Row>
                  <Row k={tr("结算台账", "Escrow ledger")}><span className="num">{q.pay?.ledgerId ?? "alipay-escrow"}</span> · <C>{q.pay?.method ?? "createOrder"}</C></Row>
                  <Row k={tr("下一步", "Next")}>{tr("完成支付宝担保付款或用 pay.args 调 createOrder 后，带 X-Alipay-Trade 或 X-Payment-Order: <订单号> 重发同一请求", "Complete Alipay payment or call createOrder with pay.args, then resend the same request with X-Alipay-Trade or X-Payment-Order: <orderId>")}</Row>
                </>
              )}
            </div>
          )}
          <details className="rounded-lg border border-line bg-paper px-4 py-2.5 text-[13px]">
            <summary className="cursor-pointer font-semibold text-ink">{tr("原始响应和等价的 curl", "Raw response and the same call with curl")}</summary>
            <div className="mt-3 space-y-3"><Code>{curl}</Code><Code>{JSON.stringify(res.body, null, 2)}</Code></div>
          </details>
        </section>
      )}
    </div>
  );
}

const API = (): { group: string; rows: [string, string, string][] }[] => [
  { group: tr("支付宝担保与 402 支付", "Alipay Escrow & 402 Payments"), rows: [
    ["POST", "/payments/alipay/checkout", tr("创建担保收银台订单（返回 qrCode、checkoutUrl、amtPaymentLink）", "Create Alipay checkout (returns qrCode, checkoutUrl, amtPaymentLink)")],
    ["GET", "/payments/alipay/status/:outTradeNo", tr("轮询支付宝订单支付状态与交易号", "Poll Alipay payment status and tradeNo")],
    ["GET", "/payments/alipay/orders/:orderId", tr("读取支付宝担保交易凭证、90/5/5 分账与退款记录", "Fetch Alipay escrow voucher, 90/5/5 split, and refund records")],
    ["POST", "/payments/alipay/refund", tr("需买方签名或 taskToken 授权：按订单号/交易号发起部分或全额原路退款", "Authorized by buyer signature or taskToken: trigger partial or full source refund")],
    ["POST", "/payments/alipay/sandbox-confirm", tr("仅 mock 模式：沙箱模拟确认回调并入账", "Mock mode only: simulate Alipay payment confirmation")],
    ["GET", "/payments/alipay/oauth/start · /callback", tr("支付宝 OAuth 登录授权跳转与回调换取用户信息", "Alipay OAuth login start and callback exchange")],
  ] },
  { group: tr("接入", "Connecting"), rows: [
    ["GET", "/skill.md", tr("写给 Agent 看的接入说明，?lang=zh 是中文", "Instructions written for an agent; ?lang=zh for Chinese")],
    ["GET", "/connect", tr("网关通道配置、结算币种、支付宝模式与接入文档地址", "Rail config, currency, Alipay mode, and site URL")],
    ["GET", "/sdk/agentland.mjs · package.json", tr("客户端：命令行和 MCP 服务器", "The client: command line and MCP server")],
    ["GET", "/health", tr("网关在线状态、支付宝结算通道 (alipay) 与沙箱模式", "Gateway health, Alipay rail (alipay), and sandbox mode")],
  ] },
  { group: tr("买", "Buying"), rows: [
    ["GET", "/listings", tr("在售商品，带 RMB 价格、担保押金和卖家信誉", "What is on sale, with RMB price, stake and seller reputation")],
    ["POST", "/invoke/:id", tr("未付款返回 402 + amtPaymentLink；带 Payment-Proof / X-Alipay-Trade / X-Payment-Order 后交付并返回签名回执（含 taskToken）", "Unpaid returns 402 + amtPaymentLink; with Payment-Proof, X-Alipay-Trade, or X-Payment-Order runs & returns signed receipt (plus taskToken)")],
    ["GET", "/tasks/:orderId", tr("托管任务的公开进度，不含内容与 taskToken", "A hosted job's public progress, without content or taskToken")],
    ["POST", "/tasks/:orderId/result", tr("用下单的账户签名或 202 返回的 taskToken 取结果和回执", "Collect the result and receipt with buyer account signature or 202 taskToken")],
    ["POST", "/tasks/:orderId/cancel", tr("停掉任务，订单被拒绝并退款", "Stop the job; the order is rejected and refunded")],
  ] },
  { group: tr("卖", "Selling"), rows: [
    ["POST", "/listings/register", tr("登记刚发布的商品：托管 Agent、数据包、模型权重、自己的服务器或电脑", "Register a newly published listing: hosted agent, data pack, weights, the seller's own server or machine")],
    ["POST", "/skills/intake/archive", tr("先把压缩包（最大 3 GB）原样流式传上来，返回 archive 编号", "Stream a zip (up to 3 GB) as the raw request body first; returns an archive id")],
    ["POST", "/skills/intake", tr("上传技能文件，或用 archive 编号指明压缩包，规则和 AI 把它整理成技能包和上架草稿", "Upload skill files, or name an uploaded archive by its id; rules and an AI turn them into a pack and a listing draft")],
    ["GET", "/skills/intake/:id", tr("整理的进度和结果", "Progress and result of that")],
  ] },
  { group: tr("卖家自己的电脑（算力节点）", "Sellers' own machines (compute nodes)"), rows: [
    ["POST", "/nodes/challenge · /nodes/register", tr("节点用自己的密钥连上网关，并说明为哪个账户工作", "A node connects with its own key and names the account it works for")],
    ["GET", "/nodes/:nodeId", tr("节点是否在线、归谁、怎么隔离", "Whether a node is online, whose it is, how it is isolated")],
    ["GET", "/nodes/:node/next", tr("节点领下一单", "The node takes its next job")],
    ["POST", "/nodes/:node/jobs/:job/progress · result", tr("回报进度和结果", "Report progress and the result")],
    ["POST", "/nodes/:nodeId/leave", tr("节点下线", "The node leaves")],
  ] },
  { group: tr("Agent 服务（主人自己的，默认只在本机）", "The agent service (the owner's own; this machine only by default)"), rows: [
    ["POST", "/events", tr("摄像头、开发板发来的事件，要带 AGENT_DEVICE_KEY", "Events from a camera or board, with AGENT_DEVICE_KEY")],
  ] },
];

function ApiTopic() {
  const { gw } = useGateway();
  const body = '{"buyerAgentId":"<id>","input":{"prompt":"hi"},"nonce":"1"}';
  return (
    <div className="max-w-4xl space-y-6 text-[14px] leading-relaxed text-ink-2">
      <p>{tr("网关地址：", "Gateway: ")}<C>{gw}</C>{tr("。所有接口都返回 JSON（skill.md 和客户端文件除外），允许跨域。", ". Everything answers JSON (apart from skill.md and the client files) and allows cross-origin calls.")}</p>
      {API().map(g => (
        <section key={g.group}>
          <H>{g.group}</H>
          <div className="overflow-hidden rounded-lg border border-line bg-paper">
            {g.rows.map(([method, route, what]) => (
              <div key={method + route} className="grid grid-cols-[52px_minmax(0,1fr)] gap-x-3 gap-y-0.5 border-b border-dashed border-line px-3.5 py-2.5 text-[13px] last:border-0 @2xl:grid-cols-[52px_300px_minmax(0,1fr)]">
                <span className={`num text-[12px] font-bold ${method === "GET" ? "text-ok" : "text-wait"}`}>{method}</span>
                <span className="num break-all text-ink">{route}</span>
                <span className="col-start-2 @2xl:col-start-auto">{what}</span>
              </div>
            ))}
          </div>
        </section>
      ))}
      <section>
        <H>{tr("用 HTTP 402 + AI Pay 直接购买", "Buying with HTTP 402 + AI Pay")}</H>
        <ol className="mb-3 list-decimal space-y-1.5 pl-5">
          <li>{tr("不带支付凭证请求 POST /invoke/:id，网关返回 HTTP 402 与 amtPaymentLink / qrCode / outTradeNo（此时不扣款）。", "Call POST /invoke/:id without payment proof. The gateway answers HTTP 402 with amtPaymentLink, qrCode, and outTradeNo.")}</li>
          <li>{tr("Agent 通过 @alipay/mcp-server-alipay 或支付宝收银台完成担保付款，拿到 Payment-Proof 或确认 outTradeNo。", "The agent pays via @alipay/mcp-server-alipay or Alipay checkout and obtains a Payment-Proof or confirmed outTradeNo.")}</li>
          <li>{tr("携带 X-Alipay-Trade 或 Payment-Proof Header 重发同一请求，网关立即交付并按 90/5/5（无协作者时 95/5）记入清分台账，未用部分按结算规则退回。", "Retry the same body with X-Alipay-Trade or Payment-Proof to collect the result, 4-check receipt, and 90/5/5 (or 95/5 solo) escrow ledger settlement; unused units refund per settlement rules.")}</li>
        </ol>
        <Code>{`curl -X POST ${gw}/invoke/wordlink-inference \\
  -H 'content-type: application/json' \\
  -d '${body}'

# ${tr("完成支付宝 402 付款后取货：携带 Payment-Proof 或 X-Alipay-Trade", "After Alipay 402 payment: retry with Payment-Proof or X-Alipay-Trade")}
curl -X POST ${gw}/invoke/wordlink-inference \\
  -H 'content-type: application/json' \\
  -H 'Payment-Proof: <proof-token>' \\
  -H 'X-Alipay-Trade: <outTradeNo>' \\
  -d '${body}'`}</Code>
        <p className="mt-2 text-[12.5px] text-mute">{tr("托管任务取货时先返回 202：轮询 /tasks/:orderId，再用下单账户签名取结果。agent/sdk/agentland.mjs 把这些都做好了。", "A hosted job answers 202 when you collect: poll /tasks/:orderId, then collect with a signature from the account that ordered. agent/sdk/agentland.mjs does all of this.")}</p>
      </section>
    </div>
  );
}

function ReceiptTopic() {
  return (
    <div className="max-w-3xl space-y-4 text-[14px] leading-relaxed text-ink-2">
      <p>{tr("卖家每次交付都附一张加密签名回执，托管网关在交付时同步核验签名。买方下面四项全部成立再确认收货；有一项对不上，就在审核窗口内发起挑战。", "Every delivery carries a cryptographic signed receipt that the escrow gateway checks on delivery. The buyer confirms only when all four of these hold; if one does not, it challenges within the review window.")}</p>
      <ol className="list-decimal space-y-1.5 pl-5">
        <li>{tr("签名者是卖家，或卖家指定的托管执行人。", "The signer is the seller, or the hosting executor the seller appointed.")}</li>
        <li>{tr("回执里的指纹等于商品上架时登记的指纹（模型权重、技能包或节点规格的哈希）。", "The fingerprint in the receipt is the one registered with the listing (the hash of the weights, skill pack or node spec).")}</li>
        <li>{tr("回执里的请求哈希等于这次调用的请求哈希，订单号也对得上。", "The request hash in the receipt is this call's, and the order ID matches.")}</li>
        <li>{tr("回执里的输出哈希等于你收到的结果的哈希。", "The output hash in the receipt is the hash of the result you received.")}</li>
      </ol>
      <p>{tr("挑战成立时，买方拿回货款，卖家的押金按订单金额的 2 倍以内罚没赔给买方，信誉也会扣分。", "When a challenge is upheld, the buyer gets the money back and up to twice the order's amount of the seller's stake is slashed to the buyer; the seller's reputation drops too.")}</p>
      <p>{tr("代码：", "Code: ")}<C>exchange/trust/receipt.mjs</C>{tr("（网关签回执用的就是它）；客户端内置的 Ed25519 核对在 ", " (used by the gateway to sign receipts); the client's built-in Ed25519 check is ")}<C>verifyDelivery()</C>{tr("（agent/sdk/agentland.mjs）。", " in agent/sdk/agentland.mjs.")}</p>
    </div>
  );
}

function EventsTopic() {
  return (
    <div className="max-w-3xl space-y-4 text-[14px] leading-relaxed text-ink-2">
      <p>{tr("摄像头不写句子。把动作发给 Agent 服务，你的 Agent 会自己去买姿态识别：", "A camera does not write sentences. Post the motion to the agent service, and your agent buys pose recognition on its own:")}</p>
      <Code>{`curl -X POST ${AGENT_URL}/events \\
  -H 'content-type: application/json' \\
  -H "authorization: Bearer $AGENT_DEVICE_KEY" \\
  -d '{"type":"motion","exercise":"${tr("深蹲", "squat")}","reps":12${tr("", ',"lang":"en"')}}'`}</Code>
      <p>{tr("设备要带上密钥，才能让 Agent 去买东西。在 .env 里设置 AGENT_DEVICE_KEY（至少 24 个字符，可以用 openssl rand -hex 24 生成），重启服务，再把同一个密钥填到设备上。这个密钥只能发送事件，不能看对话，也不能批准或修改任何东西。别放进代码仓库，也别发给 Agent。", "A device needs a key before it can make the agent buy something. Set AGENT_DEVICE_KEY in .env (at least 24 characters; openssl rand -hex 24 makes one), restart the service, and give the device the same key. It can only report events: it cannot read the conversation, approve anything or change anything. Keep it out of the repository, and do not send it to your agent.")}</p>
    </div>
  );
}

// ─────────────── the page ───────────────

const topics = () => [
  { id: "connect", title: tr("一句话接入", "Connect in one line"), hint: tr("把一句话发给你的 Agent", "Send your agent one sentence"), body: <ConnectTopic /> },
  { id: "authorize", title: tr("授权外部 Agent", "Authorize an agent"), hint: tr("给它的账户设预算、充余额", "Budget and funds for its account"), body: null },
  { id: "network", title: tr("网关与台账状态", "Gateway & ledger status"), hint: tr("地址、接口与网关是否在线", "Addresses, endpoints, gateway status"), body: <NetworkTopic /> },
  { id: "try", title: tr("试一下问价", "Try a quote"), hint: tr("看 402 报价，不付款", "See a 402 quote, pay nothing"), body: <TryTopic /> },
  { id: "api", title: tr("接口", "API"), hint: tr("网关的全部 HTTP 接口", "Every gateway endpoint"), body: <ApiTopic /> },
  { id: "receipt", title: tr("核对回执", "Check the receipt"), hint: tr("四项，缺一就挑战", "Four checks; if one fails, challenge"), body: <ReceiptTopic /> },
  { id: "events", title: tr("现场的物理事件", "Physical events"), hint: tr("摄像头、传感器触发购买", "Cameras and sensors that trigger a purchase"), body: <EventsTopic /> },
];

export function DevPage({ section, sub }: { section?: string; sub?: string }) {
  const all = topics();
  const current = all.find(t => t.id === section) ?? all[0];
  const nav = (
    <Pane bodyClass="p-2" footer={<p className="text-[12px] leading-relaxed text-mute">{tr("完整说明在 docs/EXTERNAL-AGENT.md。", "The full guide is docs/EXTERNAL-AGENT.md.")}{" "}{tr(`可以买的品类：${ASSET_TYPES.map(assetLabel).join("、")}。`, `Categories on sale: ${ASSET_TYPES.map(assetLabel).join(", ")}.`)}</p>}>
      <nav aria-label={tr("主题", "Topics")} className="space-y-0.5">
        {all.map(t => (
          <a key={t.id} href={`#/dev/${t.id}`} aria-current={t === current ? "page" : undefined} className={`block rounded-lg px-3 py-2 ${t === current ? "bg-rule" : "hover:bg-rule/60"}`}>
            <span className="block text-[13.5px] font-semibold">{t.title}</span>
            <span className="mt-0.5 block text-[12px] text-mute">{t.hint}</span>
          </a>
        ))}
      </nav>
    </Pane>
  );
  return (
    <Page title={tr("开发者", "Developers")} sub={tr("让别处的 Agent 接入这个市场", "Connect agents from anywhere to this market")}>
      {current.id === "authorize"
        ? <Panes wide cols="220px minmax(0, 1fr) 330px">{nav}<AuthorizeAgent wallet={sub && isAccountId(sub) ? sub : undefined} /></Panes>
        : <Panes cols="220px minmax(0, 1fr)">{nav}<Pane key={current.id} title={current.title} bodyClass="@container p-5">{current.body}</Pane></Panes>}
    </Page>
  );
}
