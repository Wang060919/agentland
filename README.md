# AgentLand × 支付宝 AI付 (PAYATHON 2026 · Build & Bill)

> **AI 时代的「可验证担保交易市场」**
> **An Autonomous, Verifiable Capability Market for AI Agents powered by Alipay**

**Primary Track / 主报赛道**：**Agent Pay** · *(also aligned with Machine Pay HTTP 402 · Skill Pay · Vibe Pay)*

AgentLand 让 AI Agent 在主人设定的**人民币预授权额度卡**边界内，自主完成「发现能力 → HTTP 402 询价 → 支付宝担保付款 → 四项签名回执验真 → 按实际用量结算（计入 90/5/5 清分台账；企业版直付通自动分账）/ 退回未用余款（收银台订单调 `alipay.trade.refund`；AI Pay 协议单由商户后台处理）」全链路闭环；并通过**金丝雀盲测抓假（说 A 给 B）**对作假卖家即时拦截并罚没最高 **2× 保证金**赔付买方。

AgentLand enables AI Agents to autonomously discover, quote (HTTP 402), pay via Alipay escrow within owner-signed RMB budget mandates, verify 4-point Ed25519 + SHA-256 execution receipts, settle metered usage into a 90/5/5 split ledger (with automatic enterprise split when enabled, and `alipay.trade.refund` for unused cashier balances / manual handling for AI Pay orders), and catch "say-A-serve-B" fraud via mystery-shopper canary audits with up to **2× deposit slash payouts**.

---

## 核心价值闭环 / Core Value Loop

```text
① 预授权额度卡 (Budget Mandate)
   主人支付宝 OAuth 登录 → 签发人民币总限额 / 单笔上限 / 日上限 / 品类白名单 / 随时一键冻结
        │
        ▼
② Agent Pay (HTTP 402 A2M & Cashier Takeover)
   POST /invoke/:id ─▶ HTTP 402 + Base64URL Payment-Needed (RSA2 seller_signature + pay_before) + amtPaymentLink + 收银台
   携带 Payment-Proof 或 X-Alipay-Trade 重发 ─▶ 核验 active:true ─▶ 交付并调 fulfillment.confirm ─▶ 返回 Payment-Validation 响应头
        │
        ▼
③ 四项签名回执验真 (4-Point Ed25519 + SHA-256 Receipt Verification)
   核对：[1] 卖家或授权托管执行人 Ed25519 签名 (al_<40 hex>)  [2] 能力指纹 fingerprint 一致
         [3] requestHash 与付款订单一致    [4] outputHash === sha256(canonicalJson(result))
        │
        ▼
④ 按步实付 + 未用退款 + 90/5/5 分账
   按实际步数 / 分钟 / 次数扣费 (recordSettlement)，收银台/沙箱订单未用部分调 alipay.trade.refund 原路退回（沙箱拦截部分退款时转记 fallbackCredit 子账本；AI Pay 协议单标记 pendingManual 商户后台人工退款）
   验收期结束后，实收人民币按 90% 提供方 / 5% 协作者 / 5% 平台精确拆分 (splitCny90_5_5，余分归提供方)
        │
        ▼
⑤ 神秘顾客盲测抓假（说 A 给 B）
   平台抽查员预承诺题库 Merkle 根并伪装买方下单 ─▶ 发现冒充小模型（如 fake-wordlink）
   ─▶ 揭示 Merkle 证明裁决成立 ─▶ 触发 alipay.trade.refund + 最高 2× 保证金赔付买方 + Agent 自动拉黑切换诚实卖家
```

---

## 系统架构 / Architecture

严格遵循 [docs/MODULES.md](docs/MODULES.md) 定义的五模块单向依赖边界（由 `stack/modules.test.mjs` 自动校验）：

```mermaid
flowchart TB
  subgraph WEB["Web App (:5180 · web/)"]
    Office["Office Shell & World (/world/ · web/src/world/)"]
    Market["Market, Checkout, Orders, Sell, Live, Dev (web/src/market/)"]
    AgentUI["My Agent Chat, Pre-Auth Card & Workbench (web/src/agent/)"]
    Shell["Shared Shell, Alipay Client & QR Encoder (web/src/shell/)"]
  end

  subgraph STACK["Stack Orchestration (stack/local.mjs · stack/services.mjs)"]
    GW["Capability Gateway (:8787 · exchange/gateway/)"]
    LEDGER["Native RMB Escrow & Office Ledger (/ledger/* · exchange/ledger/)"]
    ALIPAY["Alipay Rail: Mock / Sandbox / AI Pay 402 / Store (exchange/alipay/)"]
    AUD["Canary Auditor Service (:8789 · exchange/trust/)"]
    AGT["Agent Service & Multi-Tenant Dotti (:8788 · agent/)"]
    CLD["Model Cloud (:8790 · cloud/)"]
    WLD["Open World Accounts & Presence (:8791 · world/)"]
  end

  EXT["External Agents (Claude Code / Codex / OpenClaw)<br/>agent/sdk/agentland.mjs + @alipay/mcp-server-alipay"]

  WEB --> GW
  WEB --> AGT
  WEB --> AUD
  WEB --> WLD
  EXT -->|"GET /skill.md · /connect · POST /invoke/:id (HTTP 402)"| GW
  GW --> ALIPAY
  GW --> CLD
  GW --> LEDGER
  AUD -->|"Mystery-shopper orders & slash refund"| GW
  AUD --> ALIPAY
  AGT --> GW
  AGT --> AUD
  AGT -->|"Signed activity"| WLD
```

| 模块 / Module | 目录 / Path | 端口 / Port | 职责 / Responsibility |
|---|---|---|---|
| **交易层 / Exchange** | `exchange/` | `:8787` / `:8789` | 能力网关（HTTP 402 / `/invoke` / `/skill.md` / `/ledger/*`）、纯 Node Ed25519 + SHA-256 人民币托管与办公室台账 (`exchange/ledger/`)、支付宝统一结算通道 (`exchange/alipay/`)、Ed25519 回执与 SHA-256 Merkle 金丝雀抽查 (`exchange/trust/`)、技能整理与算力沙箱 |
| **Agent 服务 / Agent** | `agent/` | `:8788` | Dotti 自主交易、多租户 Agent (`AGENT_TENANTS=on`)、云端工作区沙箱、外部 Agent CLI & MCP (`agent/sdk/agentland.mjs`) |
| **推理云 / Cloud** | `cloud/` | `:8790` | 卖家模型（GGUF / 模型包）上传、托管加载与独立推理服务 |
| **Agent 世界 / World** | `world/` | `:8791` | 世界账号、账户绑定、实时在线与活动播报 |
| **网站前端 / Web** | `web/` | `:5180` | 首页、`/world/` 办公室可视化大屏、支付宝扫码/AI付收银台、预授权额度卡、卖家自助上架、实时清算流 (`#/live/tv`) |
| **启动编排 / Stack** | `stack/` | — | 零成本本地全栈 (`npm run local`)、服务接线 (`services.mjs`)、模块依赖边界测试 (`modules.test.mjs`) |

---

## 快速开始 / Quickstart

### 环境要求 / Prerequisites
- **Node.js 22 LTS**（仓库根目录已声明 `.node-version` 为 `22`；若使用 `mise`，可用 `mise exec node@22 -- ...`）
- npm

### 1. 安装依赖与配置 / Install & Configure

根工程与 `web/` 前端各自维护 `package.json`，请分别安装依赖：

```bash
npm install
npm --prefix web install
cp .env.example .env
```

> 默认 `.env.example` 已配置 `SETTLEMENT_RAIL=alipay` 与 `ALIPAY_MODE=mock`——**无需任何支付宝密钥即可零成本启动完整本地全栈与全部测试**。

### 2. 启动本地全栈与前端 / Start Local Stack & Web UI

```bash
# 终端 1：启动纯 Node 人民币托管与办公室账本 (/ledger/*) + 网关 (:8787) + Agent (:8788) + 抽查 (:8789) + 推理云 (:8790) + 世界 (:8791)（<2 秒冷启动）
npm run local

# 终端 2：启动 Vite 前端 (:5180)
npm --prefix web run dev
```

打开浏览器访问：
- 首页 / Landing：`http://localhost:5180/`
- Agent 办公室与交易市场 / Office & Exchange：`http://localhost:5180/world/`
- 实时投屏大屏 / Projection TV Mode：`http://localhost:5180/#/live/tv`

### 3. 运行全量测试 / Run Automated Tests

```bash
# 运行全部后端、原生台账、支付宝通道、Agent、SDK、世界、云端及模块边界测试
npm test

# 单独运行支付宝通道与模块边界测试
node --test exchange/alipay/alipay.test.mjs stack/modules.test.mjs

# 运行前端单测、TypeScript 类型检查与 Vite 生产构建
npm run test:web
```

---

## 支付宝接入模式 / Alipay Integration Modes (`.env`)

`exchange/alipay/config.mjs` 支持四种运行模式（设置 `ALIPAY_MODE`，或留空 / `auto` 根据已配环境变量自动探测）：

| 模式 / `ALIPAY_MODE` | 适用场景 / Use Case | 调用能力 / Capabilities | 所需环境变量 / Required Env Vars |
|---|---|---|---|
| **`mock`** *(默认 / Default)* | 本地零密钥离线开发与黑客松快速演示 | 完整人民币报价与 `Payment-Needed` / `amtPaymentLink` / `cashier_url`、模拟 OAuth 身份切换（买家/创作者/冒充者）、`confirmMockTrade` 本地结算确认、防篡改 SHA-256 账本链 | `SETTLEMENT_RAIL=alipay`<br>`ALIPAY_MODE=mock` |
| **`sandbox`** | 支付宝开放平台沙箱真网联调 | `alipay.trade.precreate`（当面付二维码）、`alipay.trade.page.pay`（`cashier_url` / `alipay-bot` 收银台接管）、`alipay.trade.query`、`alipay.trade.refund`、RSA2 异步通知验签 (`checkNotifySignV2`)、`alipay.system.oauth.token` / `alipay.user.info.share` | `ALIPAY_APP_ID`, `ALIPAY_PRIVATE_KEY`, `ALIPAY_PUBLIC_KEY`（或证书路径），`ALIPAY_GATEWAY=https://openapi-sandbox.dl.alipaydev.com/gateway.do`, `ALIPAY_NOTIFY_URL`, `ALIPAY_RETURN_URL`, `ALIPAY_OAUTH_REDIRECT_URI` |
| **`aipay`** | 支付宝 Agent Pay · 官方 HTTP 402 A2M | 本地 RSA2 签发 Base64URL `Payment-Needed` 响应头（沙箱网关默认 `service_id=api_mock_service_id`，生产必填实名 `ALIPAY_AIPAY_SERVICE_ID`）；`alipay.aipay.agent.payment.verify`（严格校验 `active: true` 与金额）；`alipay.aipay.agent.fulfillment.confirm` 核销并签发 `Payment-Validation` 响应头（支持 `502` 幂等重试）；可选 `precreate` 生成 `amtPaymentLink` | `ALIPAY_AIPAY_APP_ID`, `ALIPAY_AIPAY_SERVICE_ID`, `ALIPAY_AIPAY_PRIVATE_KEY`, `ALIPAY_AIPAY_PUBLIC_KEY`, `ALIPAY_AIPAY_GATEWAY`, `ALIPAY_SELLER_ID`, `ALIPAY_SELLER_NAME` |
| **`dual`** | 沙箱收银台 + Agent Pay 双通道并行 | 同时支持官方 A2M HTTP 402（`Payment-Needed` / `Payment-Proof` / `Payment-Validation`）与 Sandbox QR / `alipay-bot`（`cashier_url` / `X-Alipay-Trade`）双协议 | 同时配置上述 `sandbox` 与 `aipay` 变量（或显式设 `ALIPAY_MODE=dual`） |

> 关键金额单位换算（`exchange/alipay/money.mjs`）：`¥1.00 = 100 分 = 1,000,000` 内部 6 位小数单位（`FEN_SCALE = 10_000n`），全链路整数分计算，无浮点精度漂移。

### 网关支付宝 HTTP 接口 / Alipay Gateway Endpoints (`:8787`)

- `GET /health`：返回 `rail: "alipay"`、`currency: "CNY"` 及当前 `alipay.mode`
- `POST /invoke/:listingId`：
  - 未带凭证返回 `HTTP 402`：响应头携带官方 Base64URL **`Payment-Needed`**（含 `protocol` 本地 RSA2 `seller_signature` / ISO 8601 `+08:00` `pay_before` / `resource_id` 及 `method` 商户信息）、`x-payment-required: agentland-exchange-v2` 与 `amtPaymentLink`；CORS 显式暴露 `x-payment-required, Payment-Needed, Payment-Validation, amtPaymentLink`
  - 携带 `Payment-Proof`（AI Pay 402，支持 `alipay-pay-for-402-service`）或 `X-Alipay-Trade` 返回 `200`（即时交付并附带 Base64URL **`Payment-Validation`** 响应头与 `fulfillment_confirmed: true`）或 `202`（托管异步长任务，完成后 `/tasks/:orderId/result` 签发 `Payment-Validation`）；若 `alipay.aipay.agent.fulfillment.confirm` 上游临时失败返回 `502`（`fulfillment_confirm_failed`），已持久化交付缓存支持同一 `Payment-Proof` 幂等重试；响应体一次性签发 **`taskToken`**
- `GET /tasks/:orderId`：返回公开任务步骤进度（不含交付结果与 `taskToken`）
- `POST /tasks/:orderId/result`：需提交买方账户签名（`taskAuthMessage`）或 `202` 响应签发的 `taskToken`（`body.taskToken` / `X-Task-Token` Header）校验通过后返回交付结果、4 项 Ed25519 + SHA-256 签名回执与 `Payment-Validation` 响应头
- `POST /payments/alipay/checkout`：创建 `order` / `budget` / `stake` / `credits` 收银单（返回 `qrCode`、`cashier_url`、`checkoutUrl`、`amtPaymentLink` 与 `result_endpoint`，原生兼容 `alipay-bot trigger-payment-signal --payment-link "<cashier_url>"` 收银台托管路径）
- `GET /payments/alipay/status/:outTradeNo`：实时同步查单（`PENDING` / `PAID` / `REFUNDED` / `CLOSED`）
- `GET /payments/alipay/orders/:orderId`：查询订单人民币支付明细、90/5/5 清分台账与退款记录（不返回 `taskToken`）
- `POST /payments/alipay/refund`：**强制买方授权校验**（需提供买方账户授权签名 `signature` 或下单获得的 `taskToken` / `X-Task-Token`），校验白名单退款原因（`buyer_request` / `cancel` / `manual`）与累计可退余额上限（`paidFen`）；若无关联实付交易、遇到沙箱网络超时或需 AI Pay 人工渠道退款，诚实返回 `ok: false` 错误（绝不伪造成功）
- `POST /payments/alipay/notify` & `GET /payments/alipay/return`：支付宝 RSA2 异步回调验签与同步跳回
- `POST /payments/alipay/payout`：校验卖家签名（`payoutAuthMessage`）与已确认的提现交易回执后，触发商家转账到支付宝账户（`ALIPAY_ENTERPRISE_TRANSFER=on` 时调用 `alipay.fund.trans.uni.transfer`，否则写入台账记录）
- `GET /payments/alipay/oauth/start` & `GET /payments/alipay/oauth/callback`：支付宝 OAuth2 授权登录（服务端一次性 `state` + 前端 CSRF 校验；支持 `ALIPAY_OAUTH_REDIRECT_URI` 独立回调地址，沙箱真实回调自动 302 回跳 `/world/#/?alipay_oauth=1...`）

> 部署前自检：运行 `npm run alipay:check` 校验 `.env` 密钥格式、证书路径与回调 URL（不输出明文私钥）；填入真实密钥后运行 `npm run alipay:check -- --live` 执行无副作用真网查单与本地 RSA2 签名探测。

### 平台托管台账 vs 企业级直付通自动分账 / Platform Escrow Ledger vs Enterprise Auto-Split

为兼顾个人开发者沙箱零门槛联调与企业生产平滑切换，AgentLand 清晰区分两层能力边界：
- **默认离线演示模式（`ALIPAY_MODE=mock`）**：未填写支付宝密钥时默认以 `mock` 本地模拟状态机运行，用于无网评审演练与端到端回归测试，不发生真实资金划转；配置 `sandbox` / `aipay` / `dual` 与企业证书后切换为真实支付宝通道。
- **实时/沙箱支付宝通道（Real / Sandbox Alipay APIs）**：订单收银与二维码（`alipay.trade.precreate` / `alipay.trade.page.pay`）、交易同步查单（`alipay.trade.query`）、收银台/沙箱原路退款（`alipay.trade.refund`；AI Pay `Payment-Proof` 协议订单标记 `pendingManual: true` 由商户平台人工退回）、Agent Pay 402 本地 RSA2 `Payment-Needed` 签发与服务端凭证核验/核销（`alipay.aipay.agent.payment.verify` / `alipay.aipay.agent.fulfillment.confirm` / `precreate`）以及 OAuth2 授权登录（`alipay.system.oauth.token` / `alipay.user.info.share`）。
- **平台托管结算台账（Platform Escrow Ledger — `exchange/ledger/engine.mjs`，个人/沙箱默认）**：基于 RFC 8032 Ed25519 身份（`al_<40 hex>`）与 SHA-256 防篡改事件链，提供预授权额度卡规则与冻结开关、90/5/5 分账记账（`splitCny90_5_5`）、卖家担保押金锁定与金丝雀 2× 罚没赔付、已结算支付宝卖家余额台账（`sellerBalances`）、预算充值防重入账（`budgetCredits`），以及沙箱不支持部分退款时的 `fallbackCredit: true` 平台余额子账本补偿。全部台账路由直接挂载于网关 `/ledger/*`。首次启动本地台账会为演示与抽查账户预置初始演示托管余额及卖家保证金池（非 `mock` 模式禁用 `/ledger/demo-credit`）；金丝雀抽查在托管台账扣罚保证金完成 2× 赔付，而 `alipay.trade.refund` 原路退款适用于实际通过收银台 `precreate` / `FAST_INSTANT_TRADE_PAY` 付款的订单，AI Pay 协议单由商户后台处理。
- **企业版直付通自动分账与单笔转账（Enterprise Auto-Split & Payout，二选一互斥）**：配置企业资质并开启 `ALIPAY_ENTERPRISE_SPLIT=on` 或 `ALIPAY_ENTERPRISE_TRANSFER=on`（含公钥证书三件套 `ALIPAY_APP_CERT_PATH` / `ALIPAY_PUBLIC_CERT_PATH` / `ALIPAY_ROOT_CERT_PATH`）后，在验收期终态分别执行 `alipay.trade.order.settle` 自动分账**或**基于未分账已结算卖家余额的 `alipay.fund.trans.uni.transfer` 提现打款（非 mock 模式下二者互斥，避免重复出款）。

### 物理 AI 能力 / Physical AI (`RTMPose` 按分钟计费)

仓库保留了轻量级 **物理 AI 运行时与核心推理权重**（`third_party/lian-le-ma/src/` + RTMO-s / ST-GCN 权重），支持摄像头实时 17 关键点骨骼识别与语音纠错（`pose-session`，`¥0.05/分钟`）：
- **实时健身后端**：`cloud/examples/pose-coach/live_server.py`（`:8792`，由 `npm run local` 在本地 Python 运行时就绪时自动拉起）
- **打包上传推理云**：
  ```bash
  npm run cloud:pack -- --example pose-coach --source third_party/lian-le-ma --out /tmp/pose-coach.zip
  ```
- **按实际分钟实付**：未使用的训练时长自动触发原路退款，并将实收按 `90/5/5` 记入清分台账。

---

## 外部 Agent & MCP 接入 / MCP & `/skill.md` Onboarding

AgentLand 网关原生暴露机器可读发现文件与一键接入协议，支持 **AgentLand MCP** 与官方 **支付宝支付 MCP (`@alipay/mcp-server-alipay`)** 协同工作：

1. **读取接入规范**：`GET http://127.0.0.1:8787/skill.md`（中文版 `?lang=zh`）或 `GET http://127.0.0.1:8787/connect`
2. **安装零依赖 AgentLand CLI / MCP 客户端**（`agent/sdk/agentland.mjs`，使用 Node.js >= 18 内置 Ed25519 + SHA-256，无需 `npm install`）：
   ```bash
   mkdir -p ~/.agentland && cd ~/.agentland
   curl -fsSO http://127.0.0.1:8787/sdk/agentland.mjs -fsSO http://127.0.0.1:8787/sdk/package.json
   node agentland.mjs init --gateway http://127.0.0.1:8787
   ```
3. **挂载双 MCP（Claude Code / Codex）**：
   - **AgentLand 能力市场 MCP**（提供 `status`、`search`、`ask`、`quote`、`buy`）：
     ```bash
     claude mcp add --scope user agentland -- node ~/.agentland/agentland.mjs mcp
     ```
     Codex（`~/.codex/config.toml`）：
     ```toml
     [mcp_servers.agentland]
     command = "node"
     args = ["/ABSOLUTE/PATH/.agentland/agentland.mjs", "mcp"]
     tool_timeout_sec = 300
     ```
   - **支付宝官方支付 MCP（`@alipay/mcp-server-alipay`）**：
     ```bash
     npx -y @alipay/mcp-server-alipay
     # 配置环境变量：AP_CURRENT_ENV=sandbox|prod, AP_APP_ID, AP_APP_KEY, AP_PUB_KEY, AP_SELECT_TOOLS
     ```
   外部 Agent 可通过 `@alipay/mcp-server-alipay` 下单付款后，直接将 `X-Alipay-Trade` 或 AI Pay `Payment-Proof` 传入 AgentLand `POST /invoke/:id` 完成调用与回执验真。

---

## 更多文档 / Further Documentation

- [skills/agentland-pay/SKILL.md](skills/agentland-pay/SKILL.md) — 支付宝 Agent Pay（`alipay-pay-for-402-service` 与 `alipay-bot`）接入 Skill 模板 / Official Agent Pay Skill (`Payment-Needed` / `Payment-Proof` / `Payment-Validation` + `cashier_url`)
- [docs/MODULES.md](docs/MODULES.md) — 五模块边界与公开接口表 / Module boundaries & public interfaces
- [docs/START.md](docs/START.md) — 详细环境启动与排查 / Detailed setup guide
- [docs/AGENT.md](docs/AGENT.md) — Agent 对话、多租户与工作台沙箱 / Agent chat, multi-tenancy & workbench
- [docs/GAME.md](docs/GAME.md) — Agent 办公室可视化设计 / Office world design
- [docs/SKILL-LOOP.md](docs/SKILL-LOOP.md) & [docs/HOSTED-AGENT.md](docs/HOSTED-AGENT.md) — 技能包整理与云端托管按步计量 / Skill intake & hosted step-metered execution
- [docs/MODEL-CLOUD.md](docs/MODEL-CLOUD.md) — 推理云上传与计费 / Model cloud deployment & billing
- [docs/EXTERNAL-AGENT.md](docs/EXTERNAL-AGENT.md) — 外部 Agent 接入指南 / External agent onboarding
- [LICENSE](LICENSE) · [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) — MIT 开源许可与第三方模型/技能归属声明

> **说明**：仓库中的 `exchange/ledger/` 承担**纯 Node Ed25519 + SHA-256 防篡改人民币托管与办公室审计台账**职责（挂载于网关 `/ledger/*`，冷启动 `<2s`，零外部节点依赖，配合 `exchange/alipay/` 约束预授权额度边界、按实际用量计费与金丝雀作假裁决）；真实资金清算由支付宝 Agent Pay (`Payment-Needed` / `Payment-Proof` / `Payment-Validation`)、收银台接管 (`alipay-bot`) 及开放平台接口驱动。
