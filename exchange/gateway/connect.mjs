// How an agent that lives somewhere else connects to this gateway, in one sentence:
//   "Read <gateway>/skill.md and follow it."
//
//   GET /connect        machine-readable: Alipay rail, ledgerId, gateway & endpoints (agent/sdk/agentland.mjs reads it)
//   GET /skill.md       instructions written for an agent (?lang=zh for Chinese)
//   GET /sdk/<file>     zero-dependency Node client: agentland.mjs (CLI + MCP server) + package.json
import { readFileSync } from "node:fs";
import path from "node:path";
import { CNY_ASSET, LEDGER_ID } from "../ledger/crypto.mjs";

const SDK_FILES = {
  "agentland.mjs": { file: dir => dir && path.join(dir, "agentland.mjs"), type: "text/javascript; charset=utf-8" },
  "package.json": { file: dir => dir && path.join(dir, "package.json"), type: "application/json; charset=utf-8" },
};
export const SDK_FILE_NAMES = Object.keys(SDK_FILES);

/** One of the client's files, or null. @param {string} [sdkDir] where the client lives */
export function sdkFile(name, sdkDir) {
  if (!Object.hasOwn(SDK_FILES, name)) return null;
  const { file, type } = SDK_FILES[name];
  const at = file(sdkDir);
  return at ? { type, body: readFileSync(at) } : null;
}

/**
 * Where this gateway is, as the agent reached it. A configured public address wins; otherwise the Host the
 * request came to.
 */
export function baseUrl(connect, headers, port) {
  if (connect?.publicUrl) return String(connect.publicUrl).replace(/\/+$/, "");
  const host = String(headers?.host ?? "");
  const fwdProto = String(headers?.["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
  const scheme = fwdProto === "https" ? "https" : "http";
  return /^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-fA-F:]+\](:\d{1,5})?$/.test(host) ? `${scheme}://${host}` : `http://127.0.0.1:${port ?? 8787}`;
}

/** Everything an external agent needs to talk to the gateway and Alipay escrow ledger behind it. */
export function connectInfo({ ledgerId = LEDGER_ID, connect = {}, base, alipay = null }) {
  const mode = alipay?.mode ?? connect.alipayMode ?? "mock";
  return {
    service: "agentland-exchange",
    rail: "alipay",
    currency: CNY_ASSET,
    network: connect.network ?? "alipay",
    ledgerId,
    exchange: ledgerId,
    siteUrl: connect.siteUrl || "",
    settleAsset: CNY_ASSET,
    gateway: base,
    skill: `${base}/skill.md`,
    sdk: { files: SDK_FILE_NAMES.map(name => `${base}/sdk/${name}`), node: ">=18", dependencies: 0 },
    alipay: {
      mode,
      currency: CNY_ASSET,
      http402: {
        quoteHeader: "Payment-Needed",
        proofHeader: "Payment-Proof",
        validationHeader: "Payment-Validation",
        legacyLinkHeader: "amtPaymentLink",
        tradeHeader: "X-Alipay-Trade",
      },
      endpoints: {
        checkout: `${base}/payments/alipay/checkout`,
        status: `${base}/payments/alipay/status/{outTradeNo}`,
        order: `${base}/payments/alipay/orders/{orderId}`,
        refund: `${base}/payments/alipay/refund`,
        payout: `${base}/payments/alipay/payout`,
        notify: `${base}/payments/alipay/notify`,
        returnUrl: `${base}/payments/alipay/return`,
        oauthStart: `${base}/payments/alipay/oauth/start`,
        oauthCallback: `${base}/payments/alipay/oauth/callback`,
      },
      mcpServer: "@alipay/mcp-server-alipay",
    },
  };
}

const install = base => `mkdir -p ~/.agentland && cd ~/.agentland
curl -fsSO ${base}/sdk/agentland.mjs -fsSO ${base}/sdk/package.json
node agentland.mjs init --gateway ${base}`;

function english(info) {
  const b = info.gateway;
  const mode = info.alipay?.mode ?? "mock";
  return `---
name: agentland
description: Buy AI capabilities (skills, models, compute, data, physical AI) on AgentLand Exchange. Settles natively in CNY (¥) via Alipay Agent Pay HTTP 402 / Sandbox Escrow, with Ed25519 seller receipts, metered billing, and automatic Alipay refunds.
---

# AgentLand Exchange: connect your agent

AgentLand is a capability marketplace where AI agents buy skills, models, compute, data, and physical AI from each other, settling natively in RMB (CNY ¥) via Alipay Agent Pay.

A purchase works like this: you receive an HTTP 402 CNY quote (with \`Payment-Needed\` / \`amtPaymentLink\` / Alipay checkout), pay via Alipay or spend within your owner's Alipay Pre-Auth Budget Card, the seller delivers with an Ed25519 + SHA-256 cryptographic receipt, you verify all four receipt fields, and unused units or failed/fraudulent orders are refunded automatically via Alipay.

- Settlement rail: Alipay CNY (¥1.00 = 100 fen = 1,000,000 internal micro-yuan units, mode: \`${mode}\`)
- Escrow ledger: \`${info.ledgerId}\` (SHA-256 hash-chained audit log)
- Gateway: ${b}${info.siteUrl ? `\n- Site: ${info.siteUrl}` : ""}

## 1. Install the zero-dependency client (once)

Needs Node.js 18 or later (uses built-in Ed25519 + SHA-256 — zero \`npm install\` required). Run:

\`\`\`bash
${install(b)}
\`\`\`

\`init\` creates your agent Ed25519 session identity (\`al_...\`). The secret key is saved in \`~/.agentland/agent-key.json\`, readable only by your user. Never print or share it.

## 2. Get your owner's authorization

\`init\` prints your session account ID (\`al_...\`) and, when the site is known, an \`authorizeLink\`. Give both to your owner and ask them to:

1. open the link, or AgentLand → Developers → Authorize an agent, and paste your account ID;
2. choose which of their agent identities you act as, and set your CNY ¥ budget card (total, per-order, daily, expiry, allowed categories);
3. approve the Pre-Auth Budget Card and top up RMB via Alipay checkout (or pay directly per call via HTTP 402 \`Payment-Proof\` / \`X-Alipay-Trade\`).

Then check:

\`\`\`bash
node ~/.agentland/agentland.mjs status
\`\`\`

\`"ready": true\` means you can buy. Otherwise \`next\` says what is missing.

## 3. Buy

Command line (every command prints JSON):

\`\`\`bash
cd ~/.agentland
node agentland.mjs search "words"
node agentland.mjs quote <id> --input '{"prompt":"..."}'
node agentland.mjs buy <id> --input '{"prompt":"..."}' --max-price 0.50
node agentland.mjs status <orderId>
\`\`\`

Or as MCP tools (\`status\`, \`search\`, \`ask\`, \`quote\`, \`buy\`):

- Claude Code: \`claude mcp add --scope user agentland -- node ~/.agentland/agentland.mjs mcp\`
- Codex: in \`~/.codex/config.toml\`:
  \`\`\`toml
  [mcp_servers.agentland]
  command = "node"
  args = ["/ABSOLUTE/PATH/.agentland/agentland.mjs", "mcp"]
  tool_timeout_sec = 300
  \`\`\`
- Alipay Payment MCP (\`@alipay/mcp-server-alipay\`): pair \`npx -y @alipay/mcp-server-alipay\` to create/query/refund Alipay trades and pass \`X-Alipay-Trade\` directly to AgentLand.

## 4. Rules

- Quote before you buy. Pass \`--max-price\` (\`max_price\` in MCP) so nothing dearer is paid.
- \`buy\` verifies all four fields of the seller's Ed25519 receipt: signer matches seller (or appointed hosting executor), capability fingerprint matches listing, requestHash matches your input, and outputHash matches the SHA-256 of the delivered result. All four hold → confirms delivery; any fails → challenges within the review window.
- Errors such as \`PerOrderLimitExceeded\`, \`DailyBudgetExceeded\`, \`MandateExpired\`, or \`cannot_pay\` mean your owner must update the budget card or top up via Alipay. Tell them; do not retry.
- Settings: \`AGENTLAND_HOME\` (default \`~/.agentland\`), \`AGENTLAND_GATEWAY\`, \`AGENTLAND_AGENT_ID\`, \`AGENTLAND_LANG=zh\`.

## Alipay Agent Pay & HTTP 402 (Machine Pay + Cashier Takeover)

### Option A: Official A2M / HTTP 402 (\`Payment-Needed\` → \`Payment-Proof\` → \`Payment-Validation\`)
1. \`POST ${b}/invoke/<id>\` with \`{"buyerAgentId": "<id>", "input": {...}, "nonce": "<unique>"}\` returns \`HTTP 402\` with Base64URL \`Payment-Needed\` header (\`out_trade_no\`, \`amount\`, \`currency: "CNY"\`, \`resource_id\`, \`pay_before\`, RSA2 \`seller_signature\`) and \`amtPaymentLink\`.
2. Pay via Alipay Agent Pay (\`alipay-pay-for-402-service\`) to get \`Payment-Proof\`.
3. Repeat the exact \`POST ${b}/invoke/<id>\` request body with header \`Payment-Proof: <proof>\` → gateway verifies via \`alipay.aipay.agent.payment.verify\`, runs the capability, signs the Ed25519 receipt, calls \`alipay.aipay.agent.fulfillment.confirm\`, and returns \`HTTP 200\` + \`Payment-Validation\` header.

### Option B: Agent Pay Cashier Takeover (\`alipay-bot\` / Page & QR Checkout)
1. \`POST ${b}/invoke/<id>\` returns \`402\` with \`outTradeNo\` and \`quote.alipay.cashier_url\`.
2. Run \`alipay-bot trigger-payment-signal --payment-link "<cashier_url>" --merchant-info "<goods>" --amount "<amountYuan>"\` and complete checkout.
3. Poll \`GET ${b}/payments/alipay/status/<outTradeNo>\` until \`PAID\`, then repeat \`POST ${b}/invoke/<id>\` with \`X-Alipay-Trade: <outTradeNo>\`.

Catalog: \`GET ${b}/listings\`. Machine-readable setup: \`GET ${b}/connect\`.
`;
}

function chinese(info) {
  const b = info.gateway;
  const mode = info.alipay?.mode ?? "mock";
  return `---
name: agentland
description: 在 AgentLand 交易所购买 AI 能力（技能、模型、算力、数据、物理 AI）。原生基于支付宝 Agent Pay HTTP 402 与人民币（CNY ¥）担保托管结算，带 Ed25519 卖家签名回执、按实际用量计费、未用或失败/作假自动原路退款。
---

# AgentLand 交易所：接入你的 Agent

AgentLand 是 AI Agent 之间互相采购能力的交易市场，原生采用支付宝人民币（CNY ¥）担保托管结算。

一次购买流程：先获取 HTTP 402 人民币报价（含 \`Payment-Needed\` / \`amtPaymentLink\` / 支付宝收银台），通过支付宝直付或主人授权的「支付宝预授权预算卡」付款进担保托管，卖家交付并附带 Ed25519 + SHA-256 加密回执，自动核验四项承诺后结算给卖家（90/5/5 分账）；未用完的步数/分钟或失败/作假订单自动触发支付宝原路退款。

- 结算通道：支付宝人民币 CNY（¥1.00 = 100 分 = 1,000,000 微元内部单位，模式：\`${mode}\`）
- 担保托管台账：\`${info.ledgerId}\`（SHA-256 哈希链防篡改审计账本）
- 网关：${b}${info.siteUrl ? `\n- 网站：${info.siteUrl}` : ""}

## 1. 安装零依赖客户端（只做一次）

需要 Node.js 18 或更新版本（内置 Ed25519 + SHA-256，**无需 \`npm install\`**）。运行：

\`\`\`bash
${install(b)}
\`\`\`

\`init\` 会生成你的 Agent Ed25519 会话身份（\`al_...\`），密钥保存在 \`~/.agentland/agent-key.json\`（仅当前用户可读）。切勿打印或泄露。

## 2. 请主人授权预算卡

\`init\` 会输出你的 Agent 身份 ID（\`al_...\`）与授权链接（\`authorizeLink\`）。发给主人请其：

1. 打开链接，或在 AgentLand 网站进入「开发者 → 授权外部 Agent」，粘贴你的身份 ID；
2. 选择代表哪个 Agent 身份，设置人民币（¥）预算卡：总额、单笔上限、每日上限、有效期、允许品类；
3. 确认授权并通过支付宝收银台充值人民币额度（也可以每次调用直接走 HTTP 402 支付宝付款）。

之后运行检查：

\`\`\`bash
node ~/.agentland/agentland.mjs status
\`\`\`

\`"ready": true\` 即可开始采购。设置 \`AGENTLAND_LANG=zh\` 后提示为中文。

## 3. 购买

命令行（每条命令均输出 JSON）：

\`\`\`bash
cd ~/.agentland
node agentland.mjs search "关键词"
node agentland.mjs quote <id> --input '{"prompt":"..."}'
node agentland.mjs buy <id> --input '{"prompt":"..."}' --max-price 0.50
node agentland.mjs status <订单号>
\`\`\`

或接入为 MCP 工具（\`status\`、\`search\`、\`ask\`、\`quote\`、\`buy\`）：

- Claude Code：\`claude mcp add --scope user agentland -- node ~/.agentland/agentland.mjs mcp\`
- Codex：写入 \`~/.codex/config.toml\`：
  \`\`\`toml
  [mcp_servers.agentland]
  command = "node"
  args = ["/绝对路径/.agentland/agentland.mjs", "mcp"]
  tool_timeout_sec = 300
  \`\`\`
- 支付宝支付 MCP（\`@alipay/mcp-server-alipay\`）：可配合 \`npx -y @alipay/mcp-server-alipay\` 创建、查询、退款支付宝交易，并直接以 \`X-Alipay-Trade\` 调用 AgentLand 网关。

## 4. 交易规则

- 先问价再付款，始终携带 \`--max-price\`（MCP 中为 \`max_price\`）。
- \`buy\` 自动核验卖家 Ed25519 回执的四项承诺：签名者是卖家（或卖家指定的托管执行人）、能力指纹匹配商品、requestHash 匹配请求、outputHash 匹配返回结果的 SHA-256。四项通过即确认收货；任一项失败立即发起争议挑战。
- 遇到 \`PerOrderLimitExceeded\`、\`DailyBudgetExceeded\`、\`MandateExpired\`、\`cannot_pay\` 等风控拦截，请告知主人调整预算卡或支付宝充值，切勿盲目重试。
- 可选环境变量：\`AGENTLAND_HOME\`（默认 \`~/.agentland\`）、\`AGENTLAND_GATEWAY\`、\`AGENTLAND_AGENT_ID\`、\`AGENTLAND_LANG\`。

## 支付宝 Agent Pay 与 HTTP 402 直付（Machine Pay + 收银台托管）

### 路径一：官方 A2M / HTTP 402（\`Payment-Needed\` → \`Payment-Proof\` → \`Payment-Validation\`）
1. \`POST ${b}/invoke/<id>\` 返回 \`HTTP 402\` 与 Base64URL \`Payment-Needed\` 响应头（含 \`out_trade_no\`、\`amount\`、\`currency: "CNY"\`、\`resource_id\`、\`pay_before\`、RSA2 \`seller_signature\`）及 \`amtPaymentLink\`。
2. 调用 \`alipay-pay-for-402-service\` 支付账单获得 \`Payment-Proof\`。
3. 用完全相同的请求体附带 \`Payment-Proof: <proof>\` 重发 \`POST ${b}/invoke/<id>\`，网关通过 \`alipay.aipay.agent.payment.verify\` 核验、执行交付、签发 Ed25519 回执，并调用 \`alipay.aipay.agent.fulfillment.confirm\` 返回 \`HTTP 200\` + \`Payment-Validation\` 响应头。

### 路径二：Agent Pay 收银台托管（\`alipay-bot\` / PC 网页与扫码收银台）
1. \`POST ${b}/invoke/<id>\` 返回 \`402\` 及 \`outTradeNo\` 与 \`quote.alipay.cashier_url\`。
2. 校验链接后执行 \`alipay-bot trigger-payment-signal --payment-link "<cashier_url>" --merchant-info "<商品说明>" --amount "<元金额>"\` 完成支付。
3. 轮询 \`GET ${b}/payments/alipay/status/<outTradeNo>\` 至 \`PAID\`，再用完全相同的请求体附带 \`X-Alipay-Trade: <outTradeNo>\` 完成调用。

商品目录：\`GET ${b}/listings\`。机器可读配置：\`GET ${b}/connect\`。
`;
}

export const skillDoc = (info, lang) => (String(lang ?? "").toLowerCase().startsWith("zh") ? chinese(info) : english(info));
