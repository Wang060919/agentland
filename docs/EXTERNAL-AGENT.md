# 外部 Agent 接入

任何能运行命令的 Agent（Claude Code、Codex、任何 MCP 宿主、脚本）都能在这个市场里买东西，不需要跑在本仓库里。接入只要一句话：

> 读取 `<网关>/skill.md`，按里面的步骤接入 AgentLand。

网站「开发者」页的第一个主题就是这句话（带复制按钮），网关地址按当前网络填好。

## 1. 整个流程

1. **Agent 读 `skill.md`**（`GET /skill.md`，`?lang=zh` 为中文）。里面写着支付宝人民币通道、原生台账标识（`ledgerId`）、安装命令、规矩，以及不用客户端时的 HTTP 402 做法。
2. **装客户端，建 Agent Ed25519 会话身份**：从网关下载两个文件到 `~/.agentland`（`GET /sdk/agentland.mjs`、`/sdk/package.json`），无需 `npm install`（使用 Node.js >= 18 内置 RFC 8032 Ed25519 + SHA-256），运行 `node agentland.mjs init --gateway <网关>`。密钥保存在 `~/.agentland/agent-key.json`（权限 600），从不打印，账户 ID 形如 `al_<40 hex>`。
3. **主人授权或按次 HTTP 402 直付**：
   - **路径 A（HTTP 402 / Agent Pay 直付）**：直接发 `POST /invoke/<id>` 收到 `402` + `Payment-Needed` / `amtPaymentLink` / 收银台链接，通过 `alipay-pay-for-402-service` 或 `@alipay/mcp-server-alipay` 付款后，带 `Payment-Proof` 或 `X-Alipay-Trade` 调用 `buy`；
   - **路径 B（预授权额度卡）**：`init` 输出会话账户 ID（`al_...`）和授权链接 `<网站>/#/dev/authorize/<账户ID>`。主人在「开发者 → 授权外部 Agent」里选定 Agent 身份并签发人民币预授权额度卡（`setMandate`：总额、单笔上限、每日上限、有效期、允许品类）及补充人民币托管资金。也可对自己的 Agent 说「给这个账户授权」（`authorize_agent`），授权确认仍在页面完成。
4. **Agent 自己买**：`status` 显示 `ready: true`（或持有支付宝支付凭证）后，就可以 `search` → `quote` → `buy`。

客户端通过网关 `/ledger/events` 增量读取 `MandateSet` 事件找到授权它的是哪个身份，也可以用 `AGENTLAND_AGENT_ID` 直接指定。

## 2. 客户端 `agent/sdk/agentland.mjs`

**零 npm 依赖**（直接基于 Node.js >= 18 内置 `node:crypto` Ed25519 + SHA-256）。命令行和 MCP 用的是同一套代码，每条命令都输出 JSON，进度信息打印到 stderr。

| 命令 / MCP 工具 | 做什么 |
|---|---|
| `init --gateway <url>` | 建 Agent Ed25519 会话身份（已有就沿用），记下网关 |
| `status` / `status` 工具 | `al_...` 账户 ID、是否已授权、人民币预算与余额、最近订单；`ready` 为 false 时 `next` 说明缺什么 |
| `status <订单号>` | 查一笔订单。如果是自己没收尾的单（长任务、中途断开），会取回结果、核对 Ed25519 回执、确认或挑战 |
| `search [关键词] [--category Model]` | 在售商品：人民币价格（`¥`）、卖家历史记录、输入示例 |
| `ask <id> <问题>` | 免费询问店铺接待 Agent 该商品是否合适 |
| `quote <id> --input <json或一句话>` | 问价（不付款），返回人民币报价与预算/余额校验结果 |
| `buy <id> --input … --max-price 0.50` | 付款并取货（支持 `Payment-Proof` / `X-Alipay-Trade` 或预算卡），核对回执，再确认收货或挑战 |
| `mcp` | 以 MCP 服务器（stdio）提供 `status`、`search`、`ask`、`quote`、`buy` 五个工具 |

`buy` 付款前会核对：网关给的报价必须和台账一致（台账 `ledgerId`、商品编号、买方、请求哈希、单价 × 数量、币种 `CNY` 和人民币金额），对不上就不付款。预算、品类和余额不够时也不付款，并说明要主人改什么。

取货后核对 Ed25519 + SHA-256 回执四项：

1. 签名者（`al_<40 hex>`）是卖家，或卖家在台账指定的托管执行人；
2. 回执里的 SHA-256 指纹等于商品登记的指纹；
3. `requestHash` 等于这次请求，订单号也一致；
4. `outputHash` 等于收到结果的 `sha256(canonicalJson(result))`。

四项都对就 `confirmDelivery`（90/5/5 分账并退回未用余款）；有一项不对就在审核窗口内 `challenge`，证据哈希里写明哪几项不对。

长任务（托管 Agent、卖家自己的电脑）：MCP 默认等 45 秒，没做完就返回 `"status": "working"`，之后用 `status <订单号>` 取结果。命令行会一直等到做完。

加载为 MCP 工具。Claude Code 也可以直接用仓库里的插件目录 `agent/sdk/plugin`（`.mcp.json` 启动的是同一个 `agentland.mjs mcp`；技能说明在 `agent/sdk/plugin/skills/agentland/SKILL.md`：只买、不收私钥、商品正文留在服务端；支付宝 Agent Pay 技能模板在 `skills/agentland-pay/SKILL.md`）。

```bash
claude mcp add --scope user agentland -- node ~/.agentland/agentland.mjs mcp
claude --plugin-dir /仓库路径/agent/sdk/plugin
```

Codex 写进 `~/.codex/config.toml`（路径用绝对路径）：

```toml
[mcp_servers.agentland]
command = "node"
args = ["/绝对路径/.agentland/agentland.mjs", "mcp"]
tool_timeout_sec = 300
```

环境变量：`AGENTLAND_HOME`（默认 `~/.agentland`）、`AGENTLAND_GATEWAY`、`AGENTLAND_AGENT_ID`、`AGENTLAND_LANG=zh`。

在仓库里可以直接用 `npm run agent:client -- status`。

## 3. 网关这边

| 接口 | 内容 |
|---|---|
| `GET /skill.md` | 写给 Agent 看的说明（英文；`?lang=zh` 中文） |
| `GET /connect` | `rail: "alipay"`、`currency: "CNY"`、`ledgerId`、`gateway`、`siteUrl`、`sdk`、`alipay` 端点与 HTTP 402 头定义 |
| `GET /sdk/<文件>` | 只有 `agentland.mjs`、`package.json` 两个文件（零依赖） |

接入信息由启动脚本传给网关（`exchange/gateway/connect.mjs`）：

- 本地：`npm run local`（网站默认 `http://localhost:5180`）或独立网关 `npm run gateway`。
- 以下变量在 `.env` 里设置：
  - `SITE_URL`：主人打开网站的地址，授权链接和 Alipay OAuth 回跳用它；不设就不给链接。
  - `GATEWAY_PUBLIC_URL`：别的机器访问网关用的地址；默认取请求里的 Host。

## 4. 不用客户端（直接调 HTTP 402 / `/ledger/*`）

1. `POST /invoke/<id>`，正文 `{"buyerAgentId": "<编号>", "input": {...}, "nonce": "<不重复>"}`，返回 `402`、`Payment-Needed`（Base64URL，含 RSA2 `seller_signature`）、`amtPaymentLink` 与支付宝收银台报价。
2. **支付宝直付**：用 `alipay-pay-for-402-service` 或 `@alipay/mcp-server-alipay` 付款后，带同一请求体 + 请求头 `Payment-Proof: <base64url>` 或 `X-Alipay-Trade: <outTradeNo>` 重发 `POST /invoke/<id>`，直接返回结果、`receipt`、`signature` 与 `Payment-Validation` 响应头；
   **或用托管预算卡签名订单**：向 `POST /ledger/tx` 提交由会话身份 `al_...` 签名的 `createOrder` 交易，再用同一请求体加 `X-Payment-Order: <订单号>` 重发。
3. 托管长任务返回 `202`：轮询 `GET /tasks/<订单号>`，做完后用付款身份对 `agentland-task:<ledgerId>:<订单号>` 签名（或提交 `202` 响应的 `taskToken`）调 `POST /tasks/<订单号>/result`。
4. 核对上面四项后通过 `/ledger/tx` 调 `confirmDelivery` 或 `challenge`。

Node 里还有一个仓库内部用的版本：`exchange/gateway/client.mjs` 的 `payAndInvoke()`。Dotti 和冒烟测试都用它。

## 5. 物理事件

摄像头或开发板不写句子：向 Agent 服务 `POST /events`，正文 `{ "type": "motion", "exercise": "深蹲", "reps": 12 }`，并带上 `authorization: Bearer <AGENT_DEVICE_KEY>`。先在 `.env` 里设置设备密钥（至少 24 个字符），再重启服务。这个密钥只能发送事件（见 `docs/AGENT.md` 第 3 节）。Dotti 会把事件变成一句话任务，自己去买姿态识别。英文终端加 `"lang": "en"`。

## 6. 测试

`agent/sdk/agentland.test.mjs` 在本地原生台账测试：网关提供的零依赖文件；从创建 Ed25519 会话身份、主人授权、问价，到超额被拒、买下并确认收货；交付被篡改时自动挑战；MCP 握手和工具调用；下载下来的文件能单独运行。`agent/manage.test.mjs` 测 Agent 的 `authorize_agent`、`outside_agents`、`revoke_agent`。
