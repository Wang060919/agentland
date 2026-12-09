# AgentLand 启动教程

这份教程讲怎么在一台电脑上把 AgentLand 整套跑起来：纯 Node 人民币托管账本、交易所网关、Agent、抽查、推理云、世界服务和网页。先跑**本地全套**（第 1–5 节），无需真实资金；要切换支付宝沙箱或 Agent Pay 402 模式请看第 7 节。

## 0. 会启动哪些服务

`npm run local` 一条命令起下面这些（冷启动不到 2 秒），网页另起一个：

| 端口 | 服务 | 做什么 | 代码 |
|---|---|---|---|
| 8787 (`/ledger/*`) | 原生人民币托管与办公室账本 | 纯 Node RFC 8032 Ed25519 + SHA-256 防篡改台账（`agentland-alipay-v1` / `agentland-office-v1`），预置人民币货架、预算卡与办公室房间 | `exchange/ledger/` |
| 8787 | 网关 | 卖能力：HTTP 402 人民币报价、支付宝通道、托管执行、Ed25519 签回执、挂载 `/ledger/*` | `exchange/gateway/`、`exchange/alipay/` |
| 8788 | Agent 服务 | 本站托管的 Agent（Dotti）：对话、预算、下单、云端电脑和工作台 | `agent/` |
| 8789 | 抽查服务 | 平台抽查卖家、抓冒充者 | `exchange/trust/` |
| 8790 | 推理云 | 卖家上传的模型在沙箱里推理 | `cloud/` |
| 8791 | 世界服务 | 世界的账号、账户归属、谁在哪、哪些 Agent 在干活 | `world/` |
| 5180 | 网页 | 交易所页面和世界（`/world/`） | `web/` |

各服务怎么拼起来见 [stack/README.md](../stack/README.md)，模块划分见 [MODULES.md](MODULES.md)。

## 1. 准备

| 要装的 | 说明 |
|---|---|
| Node.js 22 LTS（推荐，>= 20） | `node -v` 查看（仓库 `.node-version` 为 `22`） |
| Git | 拉代码 |
| Docker Desktop | Agent 的云端电脑和代码沙箱要用。没有 Docker 也能启动，只是 Agent 没有电脑 |
| 大模型的 API Key | Agent 对话要用。没有 Key 也能启动，只是对话关闭 |

磁盘至少留 5 GB：Agent 电脑的镜像约 2 GB，依赖约 1 GB。

## 2. 第一次：装依赖、配钥匙、建镜像

```bash
git clone https://github.com/Wang060919/agentland.git
cd agentland
npm install                  # 服务端依赖
npm --prefix web install     # 网页依赖
cp .env.example .env         # 本机配置，已在 .gitignore 里，不会提交
```

打开 `.env`，至少填这三项（Agent 的对话模型，任何 OpenAI 兼容的服务都行）：

```bash
LLM_API_KEY=你的 Key
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-flash
```

`.env` 里还有很多可选项，每项上面都有注释；本地全套无需配置外部私钥。**`.env` 里是私钥和 Key，绝不能提交、贴到聊天里或发给别人。**

然后建 Agent 云端电脑的镜像（约 2 GB，只需建一次，Dockerfile 改了才要重建）：

```bash
npm run agent:images
```

国内网络慢时可以换源：

```bash
APT_MIRROR=mirrors.aliyun.com PIP_INDEX_URL=https://mirrors.aliyun.com/pypi/simple NPM_REGISTRY=https://registry.npmmirror.com npm run agent:images
```

可选：推理云要跑卖家上传的 Python 模型包时，先 `npm run cloud:setup`（约 1 GB）；要跑 GGUF 模型，另装 `brew install llama.cpp`。不装也能启动，只是这两种模型跑不了。

## 3. 启动本地全套

开两个终端，都在仓库根目录。

**终端 1：后端全套**

```bash
npm run local
```

纯 Node 原生台账会在 2 秒内初始化完成。看到 `AgentLand Alipay-native local stack is up` 和下面列出的各个地址，就是起好了。这个终端别关。

**终端 2：网页**

```bash
npm --prefix web run dev
```

打开 <http://localhost:5180>。

保持这两个终端窗口运行即可（分别运行本机栈与前端开发服务器）。

## 4. 确认都起来了

```bash
for p in 8787 8788 8789 8790 8791; do printf "%s -> " $p; curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:$p/health; done
curl -s -o /dev/null -w "web -> %{http_code}\n" http://localhost:5180/
```

六行都是 `200` 就对了。再在浏览器里看三处：

| 地址 | 应该看到 |
|---|---|
| <http://localhost:5180/> | 首页：网站是什么，和进办公室的入口 |
| <http://localhost:5180/world/> | 办公室（即世界），整个网站都在这一页里：左边是侧栏，右边是地图。不登录也能看；点侧栏的「交易所」，市场里有预置的商品 |
| <http://localhost:5180/world/#/agent> | 办公室里的「我的 Agent」页：能和 Dotti 对话；点「工作台」能看到它的云端电脑 |

想确认 Agent 的电脑能用：在对话里让它「在你的云端电脑上运行 `echo ok` 并告诉我输出」。第一次会开机，约 10 秒；终端里有输出、显示「成功」就好了。

## 5. 第一次进去做什么

- **交易所**：本地模式零配置。通过登录面板「支付宝 OAuth 授权登录」或「演示身份快速切换」（买家 / 创作者 / 冒充者）即可体验人民币担保交易。
- **世界**：在 `/world/` 注册一个账号就有自己的小人，也可直接绑定支付宝演示身份。账号菜单里可领体验额度并体验预授权额度卡与分账流程。
- **Agent**：对话里可以让它搜市场、买东西（要在你签的预算内）、上架技能、在云端电脑上写代码和跑命令。

## 6. 停止和重启

- 停：在两个终端里按 `Ctrl+C`。后端会先停各项服务再退出台账。关掉终端、或由别的程序发 SIGTERM 停它也一样；健身那件商品用的姿态识别服务（8792）会跟着停，本地栈被强行杀掉时它也会在一两秒内自己退出。启动时如果 8792 已经被占，会打印一段提示，说明怎么查出并停掉占着端口的进程。
- Agent 的云端电脑是 Docker 容器，名字以 `agentland-pc-` 开头。闲置 20 分钟自动休眠（`AGENT_COMPUTER_IDLE_MINUTES` 可改），删掉对话会连电脑一起删。查看：`docker ps --filter name=agentland-pc`。
- **每次 `npm run local` 都会初始化全新的内存人民币托管与办公室台账**：房间、订单、余额以及你自己上架的商品都会从头开始（若需要跨重启保留台账状态，可用 `npm run gateway` 启动持久化台账到 `agent/.state/gateway-ledger.json`）。对话记录和 Agent 的文件在 `agent/.state/`，世界的账号在 `world/.state/`，这两处会留下来。
- 重启后网页第一次请求可能报 401：这是旧的登录令牌失效，页面会自动重新登录，刷新一次即可。

## 7. 切换支付宝沙箱与 Agent Pay 402 模式

本地全套默认运行在 `ALIPAY_MODE=mock` 下。如需连接支付宝开放平台沙箱、官方 Agent Pay HTTP 402（`Payment-Needed` / `Payment-Proof` / `Payment-Validation`）或双通道并行，在根目录 `.env` 中配置对应密钥与模式后重启 `npm run local` 即可：

```bash
# 方式 A：支付宝开放平台沙箱当面付 / PC 收银台 / OAuth2
ALIPAY_MODE=sandbox
ALIPAY_APP_ID=...
ALIPAY_PRIVATE_KEY=...
ALIPAY_PUBLIC_KEY=...

# 方式 B：支付宝官方 Agent Pay HTTP 402（A2M）
ALIPAY_MODE=aipay
ALIPAY_AIPAY_APP_ID=...
ALIPAY_AIPAY_SERVICE_ID=...
ALIPAY_AIPAY_PRIVATE_KEY=...
ALIPAY_AIPAY_PUBLIC_KEY=...

# 方式 C：双通道并行
ALIPAY_MODE=dual
```

更多环境变量、防篡改台账与接口契约见仓库根目录 [README.md](../README.md)。

## 8. 常用开关

都写在 `.env` 里，或者放在命令前面（如 `WORLD=off npm run local`）：

| 变量 | 作用 |
|---|---|
| `PORT`、`AGENT_PORT`、`AUDITOR_PORT`、`CLOUD_PORT`、`WORLD_PORT`、`POSE_LIVE_PORT` | 改各服务的端口 |
| `WORLD=off` | 不起世界服务 |
| `AGENT_COMPUTER=off` | Agent 不开云端电脑 |
| `AGENT_COMPUTER_IDLE_MINUTES` | 云端电脑闲置多久休眠，默认 20 |
| `LIFE_TICK_MS` | Dotti 多久自己做一件事，本地默认 7000，`0` 关掉 |
| `AGENT_CUSTOMERS=off` | 只让主人登录 Agent，不接待顾客 |
| `AGENTLAND_API_URL` | 可选外部 HTTP 技能执行后端地址，默认 `http://127.0.0.1:8000`（见第 9 节） |
| `SITE_URL` | 网页的地址，写进给外部 Agent 的说明里 |
| `IMAGE_API_URL`、`IMAGE_API_KEY`、`IMAGE_MODEL` | 卖家上架新技能后，网关用这个生图模型（OpenAI 兼容，默认 gpt-image-2.5）给它画一张展台图，约半分钟出来，办公室和交易所都换上；没配就用通用展台。也可以写在根目录的 `.env.art`（出图管线用的同一份）。`LISTING_ART=off` 关掉 |

网页用的是 `VITE_` 开头的变量（`VITE_GATEWAY_URL`、`VITE_AGENT_URL`、`VITE_WORLD_URL`、`VITE_AUDITOR_URL`），说明在 `web/src/shell/lib/config.ts` 开头。更多 Agent 的选项见 [AGENT.md](AGENT.md)。

## 9. 技能执行方式与可选外部技能后端

AgentLand 中的技能商品支持三种执行方式：

1. **云端托管 Agent（默认推荐）**：技能包存放在服务端（如 `exchange/packs/resume-check/`，或通过 `/skills/intake` 拖入上传），由 `exchange/providers/hosted-agent.mjs` 在隔离工作区按实际步数执行并签发 Ed25519 回执。
2. **内置/自建端点**：如 `exchange/providers/inkwork.mjs` 或卖家注册的自定义 HTTP 端点。
3. **可选外部技能后端（`agentland-skill`）**：若卖家接入配置了 `provider: "agentland-skill"` 的外部技能，网关会通过 `AGENTLAND_API_URL`（默认 `http://127.0.0.1:8000`）请求 `POST /api/skills/{skillId}/invoke`（正文 `{ inputs }`）。若调用失败，网关会自动拒单并触发退款（`exchange/providers/agentland-skill.test.mjs`）。公开预置商品和托管技能无需部署此后端。

`exchange/listings.seed.json` 中的 8 个公开预置商品为 `inkwork-drawing`、`resume-checkup`、`wordlink-inference`、`wordlink-weights-license`、`pose-session`、`gpu-minute`、`chronicle-data` 和 `fake-wordlink`。目录中另有 `echo`，标记为 `devOnly: true`，仅用于本地开发联调。非 mock 生产环境中，`echo` 的 `ledgerListingId` 为 `null`。

## 10. 常见问题

| 现象 | 原因和办法 |
|---|---|
| `npm run local` 报端口被占用 | 上一次没停干净，或别的程序占着。查是谁：`lsof -nP -iTCP:8787 -sTCP:LISTEN`，停掉它再启动 |
| 启动信息里 chat 是 `off` | `.env` 里没有 `LLM_API_KEY` |
| 对话正常，但 Agent 说没有电脑 | Docker 没开，或还没 `npm run agent:images` |
| 网页上某个服务的灯不亮 | 对应的服务没起或崩了，看终端 1 的报错 |
| 测试中有 Docker 用例被跳过 | 本机未启动 Docker 或未构建 `agentland/workbench:1` / `agentland/model-python:1` 镜像，纯原生单测与支付宝通道测试不受影响 |
