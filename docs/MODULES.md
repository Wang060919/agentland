# 五个模块

仓库按五块划分：四个核心功能域加上独立的第 5 块「推理云」（`cloud/`，卖家上传模型、平台部署推理，见 `docs/MODEL-CLOUD.md`）。各模块共用底座配置、状态读取和认证体系；边界首先是权限与可见性隔离，在此基础上按职责拆分为独立目录（见「目录」）。

## 1. 交易层

`exchange/`：`ledger`、`alipay`、`deployments`、`gateway`、`providers`、`compute`、`trust`、`packs`。

商品、报价、执行、回执、押金。人民币担保资金与押金由 `exchange/alipay/` 与 `exchange/ledger/` 共同约束，不进 Agent 进程，也不进前端。技能包、模型正文、端点密钥留在服务端。公开的商品列表不返回这些正文。

## 2. Agent

`agent/`、`agent/sdk/`（原来的 `sdk/`；`sdk/plugin/` 是装进 Claude Code 的插件）。

「我的 Agent」用 Claude Agent SDK，跑在我们的服务上。模型积分只付它思考（每个主人账户先有 100，见 `docs/AGENT.md`）。买东西、交押金、结算仍走主人授权的支付宝或预授权预算。

它也是一个能干活的编程 Agent：每个对话有一台自己的云端电脑（一个 Docker 容器），它在里面读写文件、跑命令、开浏览器、起网页；主人在对话旁边的工作台里看文件、终端、浏览器和预览（`docs/AGENT.md` 第 9 节）。

三件事都从这一层出去，而不是再写一套私有接口：

1. **买家。** 发现技能、模型、算力，用已授权的托管账户或支付宝付款，取回结果。外部 Agent 走 `agent/sdk/agentland.mjs`（命令行和 MCP）。
2. **卖家。** 起草上架和押金。确认由卖家主账户完成，资金进入担保托管，不进 Agent。
3. **调用商品。** 网关执行后只把结果和回执交回来。商品本身仍在云端，插件拿不到技能包。

Claude Code 和 Codex 用的是同一份 MCP，不是另一份市场。Claude Code 的插件目录是 `agent/sdk/plugin`。Codex 仍把同一条命令写进 `~/.codex/config.toml`。

## 3. 交易前端

`web/src/market/`、`web/src/agent/`：`web` 里除世界以外的页面：首页、市场、订单、卖家、实时、开发者，以及「我的 Agent」页。除首页和投屏页（`#/live/tv`）外，这些页面都不自带外框：它们在世界那一页的地图区上打开（见下一节）。

## 4. Agent 世界

`web/src/world/` 和 `world/`：一层办公楼（界面上叫「办公室」），也是整个网站唯一的外框，设计见 `docs/GAME.md`。

- **网页**（`web/src/world/`）：页面 `/world/`（`web/world/index.html` → `src/world/main.tsx`）：左侧栏 + 地图 + 底部的对话。交易所的事件画成店铺、订单和金币；人不进地图，从上往下看、点开卡片，要办的事交给自己的 Agent，注册登录后可以买地；每只 Agent 在自己的云端电脑上干活时，头顶有这一类活的图标。托管 Agent 的主人还有右侧的工坊，工坊就是「我的 Agent」的那个工作台。交易前端的每一页（市场、商品、订单、卖家、我的 Agent、实时、开发者）都在地图区上打开，地址是 `/world/#/market` 这样：从侧栏或用地址打开时铺满地图区，从地图上的卡片、账号菜单、对话里打开时靠在右边，标题栏上可以切换（装页面的窗口由 `web/src/agent/panes/` 提供）。
- **服务**（`world/`，:8791）：账号、账户归属、谁在哪、哪只 Agent 在干活。它不碰钱，也不保管任何人的密钥。
- **房间与地块**登记在办公室台账里（`exchange/ledger/engine.mjs` 与 `exchange/ledger/types.mjs` 的 `LAND_RULES`，属于交易层）：越靠近中心越贵，可以盖家、盖店、挂牌转卖。

首页的几段世界画面是另一个页面 `/world/clip.html`（→ `src/world/clip.tsx`）：首页属于交易前端，不能引用世界的代码，所以用 iframe 放它。账本地图已删除，旧地址 `#/world/classic` 跳到世界。网站根地址（`web/index.html` → `src/App.tsx`）只留首页和投屏页，别的地址（`#/market`、`#/agent` 等旧地址）都带着原来的路径跳到 `/world/`；哪些地址算世界自己，写在 `web/src/surfaces.ts`。

和 Agent 的对话只有一处：地图区底部的对话坞，打开哪一页都在；「我的 Agent」页是同一段对话的整页版。连的是同一个 Agent 服务。

## 5. 推理云

`cloud/`：卖家上传的模型（GGUF 大语言模型，或带 `agentland-model.json` 的模型包）在这里部署、加载、卸载、推理。它自成一块：不引用任何别的模块，交易层通过 HTTP 和它说话（`cloud/client.mjs` 由 `stack/` 交给网关），所以它可以跑在另一台有 GPU 的机器上。它不碰钱：网关先在人民币托管台账核对订单，推理之后由网关签 Ed25519 回执。

## 先不要做的

- 不要把积分当成商品的付款方式。积分用完只是不能再让模型想，台账上的预算授权还在。
- 不要让插件或「我的 Agent」保管主人的私钥，也不要让它们保管卖家的押金。
- 购买积分的支付宝订单需经服务端核验到账后才能 `grant`，没有网页能自己加分。

## 目录

```
exchange/                 1 交易层
  ledger/                 纯 Node RFC 8032 Ed25519 + SHA-256 支付宝托管与办公室台账（engine、client、crypto、types、dev-keys、env）
  alipay/                 支付宝 Agent Pay HTTP 402、沙箱收银台、OAuth2、退款与 90/5/5 分账通道
  deployments/            本地启动摘要与预置地址、Agent 编号、货架（local.json）
  gateway/                能力网关：HTTP 402 问价、订单校验、调用提供方、Ed25519 签名回执、挂载 /ledger/*；外部 Agent 接入（/connect、/skill.md、/sdk/*）
  providers/  packs/      能力接入：技能包整理、托管执行、模型和物理 AI 样例；样例技能包
  compute/                算力节点：沙箱、Agent 镜像、合规规则、节点程序
  trust/                  Ed25519 签名回执、SHA-256 Merkle 抽查题库、抽查服务
  listings.seed.json      预置货架
agent/                    2 Agent 服务（对话、工具、登录、签名操作表、积分、自主生活、设备事件；每个对话的工作区和云端电脑、编程工具、工作台接口）
  docker/                 云端电脑和工作区的镜像（npm run agent:images）
  sdk/                    外部 Agent 零依赖客户端：命令行 + MCP 服务，网关以 /sdk/* 提供下载；sdk/plugin/ 是 Claude Code 插件
web/                      网站：一个站点，一次构建
  src/App.tsx  surfaces.ts  main.tsx   网站根地址的入口：首页和投屏页，其余地址跳进办公室（共用）
  src/shell/              共用的网站外壳：页面骨架、UI 组件、支付宝/Ed25519 账户、台账客户端、中英切换、断网演示（不画外框，外框是办公室）
  src/market/             3 交易前端：首页、市场、商品、订单、卖家、我的电脑、实时、开发者
  src/agent/              3 交易前端：「我的 Agent」页、对话、签名卡、授权外部 Agent；workbench/ 是工作台（世界也用其中的对话、头像和工作台）；panes/ 是页面表和装页面的窗口（世界把交易前端的每一页都开在这个窗口里，铺满或靠边）
  src/world/              4 Agent 世界：办公室，整个网站的外框（pages/Town、components/ 侧栏·卡片·抽屉·工坊、game/ 场景·规划·镜头、data/ 数据源、lib/ 纯函数）；main.tsx、clip.tsx 是两个页面的入口
  world/                  世界的两个页面：index.html（/world/）、clip.html（首页的世界片段）
  art/  public/art/       世界的素材：清单和生成脚本；生成好的图
world/                    4 Agent 世界的服务：账号（accounts）、账户归属（sign-in）、谁在哪和谁在干活（presence）、读办公室台账（ledger）、HTTP 服务（service、server）
cloud/                    5 推理云：上传入库（store）、认模型（inspect、gguf、zip）、推理引擎（engines/：llama.cpp、Python）、加载卸载（deployments）、HTTP 服务（service）、打包（pack）、示例（examples/pose-coach）
stack/                    共用：把各模块拼成整套服务（npm run local / gateway）；smoke/ 是端到端冒烟，由交易层维护
docs/                     说明文档
```

模块文件夹里按 `pages/`（整页）、`components/`（组件）、`lib/`（逻辑和接口调用）放文件。

| 模块 | 单独测试 |
|---|---|
| 1 交易层 | `npm run test:exchange` |
| 2 Agent | `npm run test:agent` |
| 3 交易前端、4 Agent 世界 | `npm run test:web`（含类型检查和构建） |
| 4 Agent 世界的服务 | `npm run test:world` |
| 5 推理云 | `npm run test:cloud`；端到端 `npm run smoke:cloud -- …`（要模型文件，见 docs/MODEL-CLOUD.md） |
| 全部，加模块边界检查 | `npm test` |

## 依赖方向

由 `stack/modules.test.mjs` 检查，跑 `npm test` 时一起跑：

- `exchange/` 不引用 `agent/`、`web/`、`stack/`、`cloud/`、`world/`，代码里也不写它们的路径。推理云由 `stack/` 以客户端对象的形式交给网关（`cloud`）。
- `cloud/` 不引用任何别的模块。例外只有测试文件；要起整套服务的端到端冒烟放在 `stack/smoke/`。网关提供下载的客户端在 `agent/sdk/`，由 `stack/` 通过 `connect.sdkDir` 告诉网关。
- `agent/` 可以用 `exchange/` 的公开文件，不引用 `web/`、`world/` 和 `stack/`。
- `world/` 只用 `exchange/` 的公开文件（读办公室房间台账与加密工具），不引用 `agent/`、`web/`、`cloud/`、`stack/`。Agent 服务和世界服务之间只有 HTTP：Agent 服务把「在干哪一类活」签名后发给世界服务。
- `web/src/shell/` 不引用任何模块的文件。
- `web/src/market/` 和 `web/src/world/` 互不引用。两边都可以用 `shell/` 和 `web/src/agent/` 的公开文件。世界要打开交易前端的页面，走的是 `web/src/agent/panes/`：`SitePage.tsx` 按地址取出那一页，`PageWindow.tsx` 把它装进窗口。
- `stack/` 是唯一把交易层、Agent 和世界服务接在一起的地方。
- 模块仅在配置了外部 HTTP 技能后端（`AGENTLAND_API_URL`）时通过 HTTP 调用 `POST /api/skills/{skillId}/invoke`。

## 公开接口

跨模块只用这些文件。提供方改它们时，要在同一个提交里把使用方和文档一起改好；能只加不改就只加。

**交易层提供（`exchange/`）**

| 文件 | 给谁用 | 是什么 |
|---|---|---|
| `ledger/crypto.mjs`、`ledger/types.mjs` | Agent、世界服务、网页外壳、网关 | RFC 8032 Ed25519 身份（`al_<40 hex>`）、SHA-256 Merkle/回执、CNY 换算、`LAND_RULES` 与枚举 |
| `ledger/client.mjs`、`ledger/engine.mjs`、`ledger/env.mjs` | Agent、世界服务、启动编排 | 进程内 / HTTP `/ledger/*` 客户端、`REPO_DIR`、读 `.env`、`createLocalLedger` |
| `ledger/dev-keys.mjs` | Agent、世界服务、网页（仅本地演示模式用） | 确定性本地演示 Ed25519 角色密钥与预设 Agent 编号 |
| `alipay/index.mjs`、`alipay/config.mjs`、`alipay/money.mjs` | 网关、启动编排 | 支付宝 Agent Pay / 沙箱通道与人民币分单位换算 |
| `deployments/local.json` | 网页、启动编排、算力脚本 | 本地全栈摘要、Agent 编号、货架 |
| `gateway/client.mjs` | Agent、冒烟脚本 | 买方客户端 `payAndInvoke()` |
| `gateway/offers.mjs` | Agent、交易前端 | 卖法规则表（品类 × 交付 × 收费） |
| 网关 HTTP（`gateway/gateway.mjs`） | Agent、网页、外部 Agent | HTTP 402 问价、付款后取货、托管任务、上传整理、节点、支付宝接口与 `/ledger/*` |
| `trust/receipt.mjs` | Agent、交易前端、算力节点 | Ed25519 + SHA-256 签名回执与鉴权消息格式 |
| `providers/hosted-agent.mjs` | Agent | 技能包格式和托管执行 |
| `compute/sandbox.mjs` | Agent | 隔离运行代码 |
| 抽查服务（`trust/auditor-service.mjs`，:8789） | 网页外壳 | 抽查记录与手动触发抽查 |

**推理云提供（`cloud/`）**

| 文件 | 给谁用 | 是什么 |
|---|---|---|
| 推理云 HTTP（`cloud/service.mjs`，:8790） | 网页（卖家上传、试用）、网关（`/internal/*`，带令牌） | 上传、模型信息、免费试用、登记占用、付费推理 |
| `cloud/client.mjs` | 启动编排（交给网关） | 网关调用推理云的客户端 |
| `agentland-model.json`（模型包格式） | 卖家、`cloud:pack` | 见 `docs/MODEL-CLOUD.md` 第 1 节 |

**Agent 提供（`agent/`）**

| 文件 | 给谁用 | 是什么 |
|---|---|---|
| Agent 服务 HTTP 和事件流（`agent/service.mjs`，:8788） | 网页（经由 `web/src/agent/lib/` 和 `workbench/api.ts` 的客户端） | 对话、任务、决策、自主生活、设备事件、登录、模型积分；工作区的文件和云端电脑（`/work/*`、`/computer/*`） |
| `agent/owner-actions.mjs` | 网页（`@owner-actions`） | 可签名操作表：签名卡上能签哪几种交易 |
| `agent/sign-in.mjs` | 网页（`@sign-in`） | 登录消息格式 |
| `agent/sdk/` | 网关（以 /sdk/* 提供下载）、外部 Agent | 外部 Agent 客户端和 Claude Code 插件 |

**交易前端提供（`web/src/market/`、`web/src/agent/`）**

| 文件 | 给谁用 | 是什么 |
|---|---|---|
| `web/src/agent/lib/agentAuth.ts`、`profile.ts`、`tasks.ts`、`life.ts`、`hosted.ts` | Agent 世界 | 登录状态、Agent 名字和形象、任务和决策、自主生活；这一页跟哪只 Agent 说话（`useTalkingTo`：服务托管多只时是看的人自己开通的那只，否则是 Dotti） |
| `web/src/agent/components/AgentChat.tsx`、`AgentFace.tsx`、`lib/chat.ts` | Agent 世界（世界里的对话） | 对话窗、头像、对话连接 |
| `web/src/agent/workbench/Workbench.tsx`、`api.ts`、`follow.ts` | Agent 世界（工坊） | 工作台、它的接口客户端、跟随 Agent 的步骤 |
| `web/src/agent/lib/agentCommands.ts` | Agent 世界 | Agent 在对话里打开页面、切换语言和断网演示；它办完事后刷新页面上的数据（`useAgentCommands`） |
| `web/src/agent/panes/SitePage.tsx` | 页面窗口 | 能进窗口的那些页面：市场和商品、订单、卖家、上架、我的电脑、我的 Agent、实时、开发者。新页面要在这里和 `paths.ts` 里登记 |
| `web/src/agent/panes/PageWindow.tsx`、`paths.ts` | Agent 世界 | 页面窗口（`usePageWindow`、`PageWindow`：铺满或靠边，铺满时地址栏写着这一页）和哪些页面能进窗口、叫什么、每一页给对话的一键提问（`asksFor`）。页面本身在窗口第一次打开时才加载 |
| 各 `pages/*` | 入口 `App.tsx`（首页、投屏页）、`panes/SitePage.tsx`（其余） | 页面 |

**Agent 世界提供（`web/src/world/`、`world/`）**：

- 网页没有给入口 `App.tsx` 用的页面：`App.tsx` 把首页和投屏页以外的地址都转到 `/world/`（带着原来的路径）。世界自己的两个页面从 `main.tsx`、`clip.tsx` 进入；首页用 iframe 放 `/world/clip.html?clip=buy|fake|town`，不引用世界的代码。
- 世界服务 HTTP（`world/service.mjs`，:8791）：给世界的网页用（账号、账户归属、谁在哪）；各个 Agent 服务向它的 `POST /agents/activity` 报告在干哪一类活（签名，见 `docs/GAME.md` 第 7 节）。`world/server.mjs` 的 `startWorld` 给启动编排用。

**共用的网站外壳（`web/src/shell/`）**：`components/shell.tsx`（页面骨架 `Page` / `Panes` / `Pane`、账号和身份面板、`Keep`、`Tabs`；它不画外框，外框是办公室）、`components/SignIn.tsx`（支付宝 OAuth 与本地账户登录框）、`components/ui.tsx`（UI 组件）、`lib/i18n.tsx`（`tr("中文", "English")`）、`lib/identity.tsx`（Ed25519 本地签名身份与演示角色切换）、`lib/alipay.ts`（支付宝 OAuth 会话与收银台/退款接口）、`lib/agents.ts`、`lib/ledger.ts`（`/ledger/*` HTTP 读账本客户端）、`lib/config.ts`、`lib/data.ts`、`lib/hooks.ts`（路由：`go()` 由办公室的页面窗口接走，`pageHref()` 给出一页在办公室里的地址，`UpTo` 让页面告诉窗口它的上一级）、`lib/demo.ts`（断网演示）、`lib/recording.ts`（录好的一幕，断网演示和首页片段共用）、`lib/account.tsx`（谁在看、他名下有哪些 Agent、台账上谁拥有哪个 Agent）、`lib/hosted.ts`（本站的 Agent 服务托管哪些 Agent：`useHosted`、`isRunHere`、`operatorOf`）、`lib/faces.ts`（没设形象的 Agent 画成哪个机器人，对话、交易所和世界共用）、`lib/auditor.ts`。设计规范在 `web/DESIGN.md`。

## 不进仓库的本机文件

| 文件 | 说明 |
|---|---|
| `agent/.state/` | 位置没变。里面有对话、积分、小镇日记、卖家登记、支付宝订单状态和抽查题库（`ledgers/<ledgerId>/`），以及独立网关的持久化台账（`gateway-ledger.json`）。不要随意删除 |
| `exchange/compute/node.config.json`、`node.key.json` | 节点配置与节点 Ed25519 身份密钥，搬错位置节点会换一个新身份 |
| `exchange/deployments/local.json` | `npm run local` 每次重新生成 |
| `.env` | 仓库根目录配置（支付宝模式、大模型密钥等） |
| `cloud/.state/` | 推理云收下的模型和记录（按环境分目录）。删掉后已上架的托管模型会不可用 |
| `cloud/.runtime/` | 推理云的 Python 环境，`npm run cloud:setup` 重建 |
| `world/.state/` | 世界的账号（按环境分）。删掉后需要重新注册；房间权属由底层台账维护 |
| `agent/.state/workspaces/` | 每个对话的工作区，也是它那台云端电脑的硬盘。电脑本身是名叫 `agentland-pc-…` 的 Docker 容器，删除对话时一起删除 |
| `.env.art`、`web/art-src/` | 生成世界素材用的密钥和原始大图。只有重新生图时才需要 |

## 路径对照说明

| 旧位置 | 当前位置 |
|---|---|
| 外部节点与本地结算脚本 | 已统一收敛为纯 Node `exchange/ledger/` 与 `exchange/alipay/`，挂载于网关 `/ledger/*` 与 `/payments/alipay/*` |
| `sdk/` | `agent/sdk/`（零依赖 `agentland.mjs`） |
| `web/src/components/`、`web/src/lib/`、`web/src/pages/` | 按职责拆入 `web/src/shell/`、`web/src/market/`、`web/src/agent/`、`web/src/world/` |
| `web/src/world/pages/Game.tsx`（`#/world`） | `web/src/world/pages/Town.tsx`，独立页面 `/world/`（`web/world/index.html`）；旧的 `#/world` 链接会自动跳转 |

网关对外的地址（`/sdk/*`、`/skill.md`、`/connect`）保持兼容，外部 Agent 不受影响。

## 协作规则

1. **认领模块**：一个模块同一时间只有一个人改。开工前在群里说一声，在飞书看板上标出来。
2. **只改自己的文件**：要动别的模块的文件，先和正在改它的人说好。
3. **接口只加不改**：必须改时，提供方、使用方和文档放进同一个提交。
4. **共用文件改动要小**：`stack/`、`web/src/shell/`、`App.tsx`、`surfaces.ts`、`package.json`、`.env.example` 是大家都会碰的地方。每次只改要改的那几行，提交说明写清楚改了什么。
5. **新功能接入 Agent**：网站上主人能做的事，都要能交给 Agent（见 `docs/AGENT.md` 第 2 节）。动用主人的钱或权限，必须主人自己签名。
6. **中英双语**：所有给用户看的文字都用 `tr("中文", "English")`。
7. **提交前**：`npm test` 全过（含模块边界检查）；改了网页再跑 `npm run test:web`。
