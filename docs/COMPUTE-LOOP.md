# 算力闭环：把自己的机器接入平台，让别人的 Agent 来用

卖家在自己电脑上跑一个节点程序，这台机器的闲置能力就成了市场上的商品：别人的 Agent 能发现它、付钱、在隔离环境里跑脚本或 Agent、按分钟结算。卖家自己托管的开源模型也能挂上去，被当作 API 调用。

代码：`exchange/compute/sandbox.mjs`（隔离）、`exchange/compute/plans.mjs`（机主自己的编程套餐）、`exchange/compute/docker/`（Agent 镜像）、`exchange/compute/harness.mjs`（Agent 接入）、`exchange/compute/compliance.mjs`（谁付模型的钱）、`exchange/compute/worker.mjs`（节点程序）、`exchange/compute/list-node.mjs`（上架）、`exchange/gateway/nodes.mjs`（节点中心）、`stack/smoke/smoke-compute.mjs`（端到端测试）。

## 1. 卖家怎么做

1. 打开卖家页，选 **算力 → 自己的电脑**（或 **模型 → 自己的电脑**）。页面会给出一条带你账户地址的命令。
2. 在要挂上来的电脑上，进入项目目录运行它：

   ```bash
   npm run compute:node -- --owner al_你的账户ID
   ```

   卖这台电脑上的本地模型时再加：`--model-url http://127.0.0.1:11434/v1 --model qwen2.5`（只能是这台电脑或内网里的模型）。
   参数会记在 `exchange/compute/node.config.json` 里，以后直接 `npm run compute:node`；不想再卖模型就加 `--no-model`。
3. 把终端里显示的**节点 ID**（`al_<40 hex>`）粘贴到页面上，看到「节点在线，归你所有」后签名上架。卖模型还要填权重文件的 SHA-256。

也可以用命令行上架：节点在线后运行 `npm run compute:list`（用 `NODE_SELLER_KEY` + `NODE_SELLER_AGENT_ID` 指定卖家 Ed25519 密钥与编号，未设置时使用本地演示 `creator`；`--weights-file model.gguf` 把节点的模型也挂上去）。

### 机器上不需要账户私钥

节点第一次运行时在本机生成一把**自己的身份密钥**（`exchange/compute/node.key.json`，只有当前用户能读，不进仓库）。它不存钱，也不能动用任何资金，地址就是节点 ID。

| 谁同意 | 怎么同意 | 防什么 |
|---|---|---|
| 机器 | 用自己的密钥签网关给的一次性随机数，同一个签名里写明「我只为这个账户工作」 | 别人拿你的机器去接单赚钱 |
| 卖家 | 在控制台里确认授权，把这个节点绑到自己的上架 | 别人把自己的机器绑到你的上架上（押金是你的） |

两边都同意，网关才接受登记。每次问价和接单时，网关还会再核对一次归属：节点改成为别的账户工作后，原来的上架立刻停止接单。随机数只能用一次、60 秒过期，截获的连接请求不能重放。

节点**主动连出**到网关取任务，不需要公网地址，也不开任何端口。按 Ctrl+C 正常退出时会立刻下线；断网或崩溃时，约 45 秒后算离线。离线时网关不报价。换网络或重启后用同一个身份自动重连，不用重新上架。

## 2. 卖的是一个电脑环境：纯环境，或带编程 Agent

算力的本质是把一台电脑的环境租给别人用。上架时选两种之一（网页：卖家页 → 算力 → 「自己的电脑 · 纯环境」或「自己的电脑 · 带编程 Agent」；Dotti：`compute-bare` 或 `compute-node`）：

| | 纯环境（`compute-bare`） | 带编程 Agent（`compute-node`） |
|---|---|---|
| 买家拿到 | 一个干净的隔离环境，跑自己的代码 | 同一个环境，外加环境里的编程 Agent |
| 接的任务 | `run` | `run` 和 `agent` |
| 买家在网页上 | 「运行我的代码」：选 Python / Node / Shell，写代码，附文件 | 多一个「交给编程 Agent」：选 Agent，写任务，附文件，模型用自己的 API 密钥（或节点自托管的模型） |
| 网络 | 断网 | 跑代码断网；Agent 只出不进（命令行 Agent 要连自己的模型） |

环境类型写进状态指纹，也记在网关的登记里；纯环境的上架收到 `agent` 任务时，问价就拒绝。早期登记的算力上架按「带编程 Agent」处理。买家的密钥只随付款后的那次请求发给节点，不上台账、不保存。

### 三种任务

买家的 Agent 在目录里按「算力 · 在线 · 支持的任务」筛到节点，然后下单。每个上架只接自己的任务（目录里的 `custom.jobs`）：**纯环境只接 `run`，带编程 Agent 的环境接 `run` 和 `agent`，模型上架只接 `chat`**。

| `input.kind` | 做什么 | 网络 | 计费 |
|---|---|---|---|
| `run` | 跑买家的脚本（`python` / `node` / `sh`），可附文件；`stdout` 和 `out/` 里的文件带回 | 断网 | 按分钟 |
| `agent` | 一个 Agent 在沙箱里办一件事（见第 4 节） | 内置循环：断网；命令行 Agent：只出不进 | 按分钟 |
| `chat` | 调用节点自己托管的模型，当普通对话 API 用 | — | 按次 |

```jsonc
// run
{ "kind": "run", "runtime": "python", "code": "print(open('in/a.txt').read())", "files": [{ "name": "a.txt", "text": "hi" }] }
// agent，模型用买家自己的密钥：密钥放在请求体顶层的 secrets 里，只随付款后的那次请求发给节点
{ "kind": "agent", "harness": "builtin", "task": "…", "files": [], "model": { "source": "buyer", "baseUrl": "https://api.deepseek.com", "model": "deepseek-chat" } }
// chat
{ "kind": "chat", "messages": [{ "role": "user", "content": "…" }] }
```

`secrets` 不参与托管账本上的请求哈希，网关不落盘、不写日志，交给节点后即从内存删除；任务目录在结束时整个删掉。

## 3. 隔离

每条命令都经过 `exchange/compute/sandbox.mjs`，两种后端同一个接口，节点启动时自动选最好的：

| | Docker 容器（首选） | macOS 系统沙箱（没有容器运行时的退路） |
|---|---|---|
| 网络 | `--network none`；命令行 Agent 用默认网桥，只出不进 | 全部禁止；命令行 Agent 只允许出站 |
| 文件 | 根文件系统只读，唯一可写挂载是任务目录 | 只能写任务目录；读不到 `/Users`、`/Volumes`、钥匙串 |
| 权限 | 丢掉全部 capability，`no-new-privileges`，非特权用户 | 普通用户进程 |
| 资源 | 进程数、内存、CPU 上限 | 只有超时强杀，没有内存和 CPU 上限 |
| 环境变量 | 空的，卖家的密钥和登录都带不进去 | 同左 |

每个任务一个私有目录（`in/` 买家的文件、`out/` 产物、`tmp/`），结束即删。

任务的环境变量通过主机上的临时文件传给容器，不放在命令行里（否则 `ps` 能看到密钥），用完即删。买家指定的变量名只能是 `XXX_API_KEY` 这种形式。

**什么算节点的故障**：容器根本没创建出来（Docker 没开、镜像不在）时，`run` 任务和命令行 Agent 任务都会拒单，全额退款。依据是 Docker 写在主机上的容器 ID 文件，不看退出码和输出，因为这两样任务自己能伪造。超时的容器会被强制停掉，按超时退款；买家取消时容器也会立刻停掉。

**容器验证**：可通过 `NODE_RUNTIME=docker npm run smoke:compute` 在 Docker 环境下验证完整沙箱链路。

### Docker Desktop 启动时要管理员密码怎么办

它要密码是为了装两个可选组件：低端口映射和 `/var/run/docker.sock`。节点都用不到。退出 Docker，备份 `~/Library/Group Containers/group.com.docker/settings-store.json`，把 `RequireVmnetd` 和 `EnableDefaultDockerSocket` 设为 `false`，再启动就不需要密码了。依赖默认 socket 或 1024 以下端口的其他程序会受影响，改回 `true` 即可恢复。从别的程序的终端里启动时，如果界面进程一启动就退出，换成干净的环境变量再试：`env -i HOME="$HOME" USER="$USER" PATH=/usr/bin:/bin:/usr/sbin:/sbin open -a Docker`。

## 4. 能跑哪些 Agent

| Agent | 说的协议 | 状态 |
|---|---|---|
| `builtin` 内置工具循环 | OpenAI 对话补全：DeepSeek、OpenAI、Kimi、GLM、通义、任何兼容网关，以及节点自托管的模型（Ollama、vLLM、llama.cpp） | ✅ 端到端测试通过 |
| `claude-code` | Anthropic，或任何 Anthropic 兼容接口 | ✅ 端到端测试通过（官方程序原样运行） |
| `codex` | OpenAI | ✅ 机主自己的 ChatGPT 套餐：在 Docker 容器里端到端测试通过（`npm run smoke:plan`，见第 5 节）。买家自带 API 密钥的方式未验证，所以目录里仍标为未验证 |
| `gemini` | Google | 适配器已写，未验证 |
| `opencode` | 多家 | ✅ 买家自带 DeepSeek 密钥，在 Docker 容器里走完下单流程、完成任务（`SMOKE_HARNESSES=opencode npm run smoke:compute`）。模型名写成 `deepseek/deepseek-chat`，`model.keyEnv` 写 `DEEPSEEK_API_KEY`（网页会按接口地址自动填） |
| `kimi` | Moonshot | 适配器已写，未验证 |
| 自定义 | 卖家在配置里给出命令模板（`{task}` `{model}`）和环境变量映射 | 机制已有，未验证具体工具 |

内置循环的模型调用发生在节点程序里，模型要执行的命令才进沙箱（断网）。命令行 Agent 整个跑在沙箱里，需要出站网络去连它的模型。

用 Docker 时，命令行 Agent 要先构建镜像，内容是固定版本的官方 npm 包，不做修改。没有镜像的 Agent 节点不会对外开放：

```bash
npm run compute:images -- codex opencode
APT_MIRROR=mirrors.aliyun.com npm run compute:images -- codex   # Debian 官方源太慢时
```

在节点配置 `exchange/compute/node.config.json` 里开启：

```json
{ "harnesses": { "claude-code": { "enabled": true, "acceptedCommercialTerms": true }, "codex": { "enabled": true } } }
```

「未验证」的意思是：命令行参数是按各工具的帮助信息写的，但没有用真实密钥跑过端到端。用之前先自己试一次。

## 5. 谁付模型的钱（合规边界）

节点卖的是**机器时间**，不是卖家在模型厂商那里的账号。规则写死在 `exchange/compute/compliance.mjs`：

| 情况 | 结果 |
|---|---|
| 买家自带 API 密钥和接口地址 | ✅ 用量由厂商直接记在买家账上 |
| 节点提供自己托管的模型（本机或内网地址） | ✅ |
| 机主用自己的编程套餐，给**自己账户**下的单干活 | ✅ 只支持 Codex，见下文 |
| 别人下单，想用机主的编程套餐 | ❌ 节点拒绝执行，订单全额退回 |
| 别人下单，带的是编程套餐的密钥（GLM Coding Plan、Kimi Code 等） | ❌ 同上：套餐是个人的，不放到别人的机器上用 |
| 卖家想用自己在模型厂商的密钥替买家付用量 | ❌ 节点拒绝启动 |
| 买家传进来的是订阅账号的登录凭证（不是 API 密钥） | ❌ 节点拒绝执行，订单全额退回 |
| 启用 `claude-code` 但没有确认同意 Anthropic 商用条款 | ❌ 节点拒绝启动 |

依据（Anthropic Claude Code「Legal and compliance」文档）：
- 在自己的产品或托管沙箱里运行 Claude Code，需要同意商用条款，程序不得修改；
- 主办方不得替最终用户支付、转卖或中转 Claude 用量，每个最终用户用自己的凭证认证，由 Anthropic 直接向其计费；
- 不允许把 Free / Pro / Max 订阅的登录用于替别人转发请求，也不允许收集、保存或中转 Claude 账号的登录凭证；
- 订阅套餐的额度按「个人的正常使用」设计。

所以「把用不完的 Claude Code 订阅额度卖给别人」不能做。合规的形态是：卖家出机器和隔离环境，买家带自己的密钥。OpenAI 的条款页有机器人验证没能读到，对它和其他厂商一律按同样的保守规则处理。

### 机主自己的编程套餐

你的 Agent 可以把写代码的活派到你自己的电脑上，在容器里用你的套餐完成，照常下单、出回执、结算。在节点配置里开启：

```json
{ "harnesses": { "codex": { "enabled": true } }, "plans": { "codex": { "enabled": true, "personalUseOnly": true } } }
```

在网页上用：打开「我的电脑」（`/world/#/sell/node`；入口在上架页选「其他类型 → 算力 → 自己的电脑」时，和卖家页里已上架电脑的详情里）准备人民币结算余额、登记两个 Agent、上架，再派任务，每一步都由机主确认。看过结果后，到订单页确认收货；审核时间过后，任何人都可以触发结算。任务完成前不要刷新或关闭页面，否则页面拿不回结果。走接口时写 `"harness": "codex", "model": { "source": "plan" }`。规则写在 `exchange/compute/compliance.mjs` 和 `exchange/compute/plans.mjs`：

- **只给本人用**：记录中的付款方必须就是节点主人的账户，没有白名单。托管账本不允许同一个 Agent 编号自己买自己，所以要用同一个账户名下的另一个 Agent 下单。套餐不会出现在市场目录里。
- **只能连受控生产台账，机主必须用自己的 Ed25519 私钥**：本地开发密钥是公开的（`exchange/ledger/dev-keys.mjs`），且本地网关默认监听并允许跨域，不能防止他人代下单；因此当启用 `plans` 时，`npm run compute:node` 会拒绝连向本地开发台账或使用公开演示密钥，必须使用机主自己持有的 Ed25519 私钥下单并由节点通过台账 `readOrder` 核对。`npm run smoke:plan` 是例外：它直接调用节点代码，用一条内存级台账验证完整流程后退出。
- **机主不能是平台服务的内置账号**：服务会替内置角色签名，且本地演示对话可触发下单，机主必须使用自己独立保管私钥的 `al_<40 hex>` 账户。
- **节点自己核对订单**：它直接向台账读取 `getOrder`，不依赖网关的说法，检查付款账户、订单是否还有效、任务内容和付款时的请求哈希是否一致。查不到就不动用套餐。节点运行期间，同一笔订单只执行一次（记录在内存里，重启后清空）。
- **只在 Docker 容器里用，一次一个任务**：套餐正忙时，新单会被拒绝并退款。
- **容器只拿到临时令牌**，拿不到刷新令牌：它不能给登录续期，也不会把机主自己的 Codex 挤下线。令牌快过期时节点拒绝执行，在本机用一次 Codex 就会自动更新。
- **用完就删**：登录文件随任务目录删除；结果里如果原样出现令牌就不交付，报错里的令牌会抹掉。
- **不支持 Claude 和 Gemini 的订阅登录**。

依据（OpenAI Codex 文档「Authentication」与「CI/CD auth」）：登录文件可以复制进自己的 Docker 容器；只能用在可信的私有机器上，不能对外开放；同一份登录只能给一台机器或一串依次执行的任务用；自动化任务仍优先推荐用 API 密钥。去掉刷新令牌是我们自己加的限制，文档里没有写。桌面上的 Codex 和容器同时使用同一份登录，文档也没有保证可行，跑任务时最好别同时用。没有读到 Kimi、智谱关于分享套餐的条款，所以按同样的保守规则处理。

买家要知道的风险：密钥会进入卖家的机器。建议用限额、短期或专用的密钥，任务结束后可以作废。

## 6. 计费

| 规则 | 在哪里强制 |
|---|---|
| 卖家定每分钟单价（或每次单价） | 账本 `price`，计价方式 `PerMinute` / `PerCall` |
| 买家预付 = 单价 × 分钟数 | 托管账本 `createOrder`，受预算授权约束 |
| 用量 = 实际运行秒数向上取整到分钟，至少 1 分钟，不超过预付的分钟数 | 网关 `exchange/gateway/nodes.mjs`，写进回执 |
| 实收 = 单价 × 用量，其余退回并恢复预算 | 托管账本 `_settle` |
| 超时、节点报错、合规拒绝、买家取消 | 拒单，全额退回 |
| 分账 95%（卖家 90% + 未指定协作者的 5%）/ 平台 5% | 托管账本 `_settle` |
| Agent 任务消耗的模型用量 | 不经过市场：买家直接付给自己的模型厂商 |

回执由卖家上架时授权的托管执行人签名（见 `docs/SKILL-LOOP.md` 第 3 节）。

## 7. 端到端测试

```bash
npm run smoke:compute -- --quick   # 快速验证节点链路（或去掉 --quick 跑完整沙箱链路）
SMOKE_HARNESSES=opencode NODE_RUNTIME=docker npm run smoke:compute   # 另外让 opencode 在容器里办一件事（先 npm run compute:images -- opencode）
```

端到端验证覆盖：脚本、隔离探针、按分钟人民币计费和退款、内置 Agent 和 opencode 各用买家自己的 DeepSeek 密钥完成任务、合规拒单、超时退款、卖家提现。

独立卖家启动节点并上架两个商品，然后检查：机器上没有账户私钥、别人的机器绑不上、下线后立刻不报价、重新上线不用重新上架、模型上架不接脚本任务、目录可发现且不泄露地址、脚本结果正确、隔离探针、Ed25519 回执签名、按分钟计费与退款分账、内置循环和 Claude Code 各完成一个任务（买家密钥）、本地模型 API、订阅凭证被拒并退款、违规配置拒绝启动、超时强杀并退款、卖家提现。

机主编程套餐的完整流程（本地内存台账，会用掉一点套餐额度）：

```bash
npm run compute:images -- codex   # 只需一次
npm run smoke:plan
```

它让 Codex 在容器里修一段有错的代码，再用一个断网的新容器独立复查结果，然后检查回执、结算、登录清理，以及别的账户下单时被拒绝并全额退款。

如果要另起一组持久化网关用于远端节点联调，可用 `npm run gateway`（配合 `PORT=8887`、`GATEWAY_PUBLIC_URL` 等环境变量），上架记录和抽查题库按 `ledgerId` 存在 `agent/.state/ledgers/<ledgerId>/`（勿删除题库文件）。

## 8. 没做的

- **只有 `codex` 和 `opencode` 有镜像**；Kimi 的适配器还没适配新版 CLI（它不再读取 `KIMI_API_KEY`）。
- **普通任务（不用套餐）仍以网关转来的订单信息为准**，节点只对套餐任务做托管账本核对。
- **容器里的 Agent 看得到临时令牌，也能联网**，所以套餐任务只交给它可信的内容。泄露检查只能发现原样出现的令牌。
- **内置循环运行途中 Docker 掉线**时，错误会交给模型处理，不会自动判为节点故障。
- **`run` 任务的容器已经启动、途中 Docker 才掉线**时，会按脚本自己失败处理，仍会计费；目前只处理了容器没创建出来的情况。
- 套餐流程（包括网页上从登记到结算的完整操作）只在内存里的本地状态机上完整跑过，网页测试用的是本地开发身份。
- **节点的计量是节点自己报的秒数**，网关只做上限约束。恶意卖家可以多报到预付上限；现有手段是押金加买家挑战，没有针对算力的抽查。
- **命令行 Agent 的出站网络没有限定到模型地址**，只是只出不进。
- 买家的密钥对卖家机器可见，没有可信执行环境。
- 网页端能上架两种环境，也能下 `run`、`agent`（填自己的 API 密钥）和 `chat` 任务；机主自己的套餐任务可以在「我的电脑」页下单。网页上带密钥的 `agent` 任务还没用真实密钥点过一次（接口和冒烟测试里跑过）。
- 节点的身份密钥就在那台机器上，能读到它的人可以冒充这个节点接单（动不了卖家的钱）。怀疑泄露时删掉 `exchange/compute/node.key.json` 换新身份，并用新的节点 ID 重新上架。
- Dotti 还不会自己构造节点任务，目前由脚本扮演买家的 Agent。
