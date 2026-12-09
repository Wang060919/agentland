# 推理云：卖家上传模型，平台部署推理

卖家没有服务器、也不想让自己的电脑一直开着时，把模型文件上传到平台的**推理云**（`cloud/`，第 5 个模块）。推理云在隔离环境里部署这个模型，别人的 Agent 付钱调用，钱结到卖家的账户。卖家不需要公网地址，买家拿不到权重。

和另外几种卖模型的方式比：

| 卖法 | 模型跑在哪 | 台账指纹由谁保证 |
|---|---|---|
| **平台托管（本文）** | 平台的推理云 | **推理云收到文件时自己算的 SHA-256**：你调用的就是这份文件 |
| 自己的服务器 | 卖家的服务器 | 卖家声明 |
| 自己的电脑 | 卖家电脑上的算力节点 | 卖家声明 |
| 下载权重 | 买家自己 | 卖家声明，买家下载后自己核对 |

代码：`cloud/store.mjs`（上传入库）、`cloud/inspect.mjs`（认出是什么模型）、`cloud/gguf.mjs`、`cloud/zip.mjs`、`cloud/engines/`（两个推理引擎）、`cloud/deployments.mjs`（加载与卸载）、`cloud/service.mjs`（HTTP 服务）、`cloud/client.mjs`（网关用的客户端）、`cloud/pack.mjs`（打包工具）、`cloud/examples/pose-coach/`（示例）；网关这边是 `exchange/gateway/gateway.mjs` 里 `kind: "cloud"` 的部分；端到端测试 `stack/smoke/smoke-cloud.mjs`。

## 1. 能上传什么

推理云按文件内容判断是什么，不看文件名。

| 上传 | 引擎 | 适合 |
|---|---|---|
| **GGUF 文件**（`.gguf`） | llama.cpp 的 `llama-server`，OpenAI 兼容的对话接口 | 大语言模型（Qwen、Llama、DeepSeek 蒸馏版……） |
| **模型包**（`.zip`） | Python：包里的 `predict.py` | 任何"一个 Python 函数就能推理"的模型：姿态识别、视觉、音频、传统机器学习 |

GGUF 只读文件头（架构、参数量、量化方式、上下文长度、许可证），不读权重。向量投影器之类不能单独对话的 GGUF（如 `clip`）会被拒绝。

### 模型包的格式

一个 zip，顶层（或唯一的顶层文件夹里）有 `agentland-model.json`：

```jsonc
{
  "schema": "agentland-model/v1",
  "name": "练了么 · 健身动作教练",          // 必填，最多 80 字
  "nameEn": "Pose Coach",
  "description": "…", "descriptionEn": "…",
  "engine": "python",                       // 目前只有 python
  "entry": "predict.py",                    // 包里的入口文件
  "task": "pose",                           // 小写短标签：pose、vision、audio……
  "metering": "verified-rep",               // call：只能按次卖；verified-rep：模型会数有效动作，也能按有效动作卖
  "unit": "次有效动作", "unitEn": "verified rep",
  "license": "…",
  "resources": { "memoryMb": 1536, "timeoutSeconds": 120 },   // 128–32768 MB；单次请求 5–300 秒
  "example": { "exercise": "auto", "video": "<base64 of an MP4 clip, up to 20 MB>" }
}
```

`predict.py` 提供两个函数：

```python
def load(model_dir):          # 部署时调用一次，读权重
    return state

def predict(state, payload):   # 每次请求；payload 是买家发来的 JSON，返回一个 dict
    return {"…": "…", "units_used": 12}   # 按有效动作收费时，units_used 是数到的次数
```

`example` 里值以 `<base64` 开头的字段，网页会变成文件选择框，选中的文件编码后放进这个字段。

包里的代码只能用固定的一组库（`cloud/engines/python/requirements.txt`：numpy、onnxruntime、opencv、rtmlib、torch），不能自己安装，也没有网络。

打包：

```bash
npm run cloud:pack -- 模型文件夹 --out model.zip
npm run cloud:pack -- --example pose-coach --source <enterprise-pose-coach 的本地副本> --out pose-coach.zip
```

打包时会做和推理云一样的检查，并打印这个文件的 SHA-256，也就是它登记到台账的指纹。

## 2. 卖家怎么做（网页）

1. 卖家页 → 上架新能力 → 第一步点「其他类型」→ **模型 → 平台托管（上传模型）**。
2. 把 `.gguf` 或 `.zip` 拖进来。文件直接流式传到推理云（不经过网页内存，最大 20 GB），推理云算 SHA-256、读出模型信息，页面上显示出来，名称和说明会先按文件里写的填好。
3. **试一下**：每个模型有几次免费试用。第一次要先加载模型。
4. 勾选"我有权在平台上提供这个模型的推理服务，并遵守它的许可证"。
5. 选收费方式：**按次**，或者（模型会数动作时）**按有效动作**，并设默认预付次数。
6. 下一步确认名称、人民币价格和押金，再下一步签名并上架：签 2 次（上架并授权平台代你交付、锁押金）。网关核对台账指纹等于推理云算出的哈希，然后让推理云把模型预先加载好。

Dotti 也能代办：`publish_listing` 用 `offer: "model-cloud"` 和 `model_id`（上传后页面上显示的那个编号）。上传本身要在网页上做：模型文件不经过 Dotti，也不经过它的云端电脑，它也不会为了绕开这一步自己去下载或训练模型。它会打开上架页，请主人传好后把编号告诉它；拿到编号先用 `look_at_model` 读模型包自己写的名称、介绍、输入和计费方式，照着写商品介绍，再开签名卡片。

## 3. 买家拿到什么

- 对话模型：商品页是一个对话框（系统提示、问题、最多生成多少词元）。
- 模型包：按包里的 `example` 生成表单；文件字段可以直接选文件。
- 结果按类型显示：对话回答、姿态模型的动作名称、有效次数、最常见的动作错误。

计费：

| 收费方式 | 预付 | 实收 |
|---|---|---|
| 按次 | 一次的钱 | 一次；模型出错全额退回 |
| 按有效动作 | 买家定的次数 | 模型数到几次收几次，最多不超过预付；**一次都没数到就不收钱**，全额退回 |

回执由卖家授权的托管执行人以 Ed25519 签名，写的是台账指纹（推理云算出的 SHA-256），和别的商品一样做 4 项校验、按 90/5/5 分账。

## 4. 隔离和资源

| | macOS 系统沙箱（process，已测） | Docker（Linux 服务器用这个） |
|---|---|---|
| 大语言模型 | 宿主机的 `llama-server` 跑在系统沙箱里：只能在本机监听自己的端口，不能连出去，读不到用户目录，只能读这个模型文件；Metal GPU 照常可用（M4 Pro 上 Qwen2.5 3B 约 85–170 token/s） | `ghcr.io/ggml-org/llama.cpp:server`，权重只读挂载，端口只发布在 127.0.0.1，非 root 用户、只读根文件系统。已在 Mac 的 Docker 里实测（CPU，约 13 token/s）；因为要发布端口，容器在网桥网络上，**没有切断出站** |
| 模型包 | 推理云自己的 Python 环境（`npm run cloud:setup`）跑在系统沙箱里，完全不能联网，只能写自己的临时目录 | 镜像 `agentland/model-python:1`（`npm run cloud:images`，约 440 MB），`--network none`、只读根文件系统、非 root、内存上限按包里写的。已在 Mac 的 Docker 里实测练了么：加载 1.4 秒，八段锦 10 段对 9 段，深蹲计数正确 |

每个模型进程的环境变量是空的，平台的密钥进不去。每个推理服务有自己的随机访问密钥，本机别的程序不能直接用它。

加载和卸载：第一次调用（或试用）时加载；10 分钟没人用就卸载（`CLOUD_IDLE_MINUTES`）；所有已加载模型的内存合计不超过本机内存的一半（`CLOUD_MEMORY_MB`），不够时先卸载最久没用的；连续 3 次启动失败会暂停 1 分钟；同一个模型的请求排队，最多 8 个。没人上架的上传 24 小时后删除。

## 5. 运行

`npm run local` 会在同一个进程里带起推理云（默认 8790；同时跑独立服务时可设 `CLOUD_PORT=8890`）。网关的 `/health` 会告诉网页推理云在哪（`cloud.url`）。

推理云放在另一台机器（比如有 GPU 的服务器）：

```bash
# 那台机器上
CLOUD_TOKEN=$(openssl rand -hex 24) CLOUD_PORT=8790 npm run cloud
# 网关这边
CLOUD_URL=http://那台机器:8790 CLOUD_TOKEN=同一个值 CLOUD_PUBLIC_URL=浏览器能访问的地址 npm run gateway
```

| 变量 | 默认 | 说明 |
|---|---|---|
| `CLOUD_PORT` / `CLOUD_HOST` | 8790 / 全部网卡 | 推理云监听的地址 |
| `CLOUD_TOKEN` | 每次启动随机 | 网关调用 `/internal/*` 时带的令牌 |
| `CLOUD_URL` / `CLOUD_PUBLIC_URL` | — | 用别处的推理云；浏览器上传时用的地址 |
| `CLOUD_STATE_DIR` | `cloud/.state/<网络>` | 上传的模型和记录（不进仓库） |
| `CLOUD_MAX_GB` | 20 | 单个上传的上限 |
| `CLOUD_MEMORY_MB` | 本机内存的一半 | 已加载模型合计能用的内存 |
| `CLOUD_IDLE_MINUTES` | 10 | 多久没人用就卸载 |
| `CLOUD_LLAMA_RUNTIME` / `CLOUD_PYTHON_RUNTIME` | macOS 用 process，否则 docker | 引擎的运行方式 |
| `LLAMA_SERVER` | PATH 里的 `llama-server` | `brew install llama.cpp` |
| `CLOUD=off` | — | 不带推理云启动 |

HTTP 接口（`cloud/service.mjs` 开头有完整列表）：`POST /models`（上传）、`GET /models/:id`、`POST /models/:id/try`（免费试用）；网关专用 `POST /internal/models/:id/claim`、`POST /internal/models/:id/invoke`。

## 6. 示例：练了么（团队自己的姿态模型）

`github.com/leafjava/enterprise-pose-coach`：RTMO-s（ONNX）从每帧找出 17 个人体关键点，ST-GCN（MM-Fit 训练，11 类）按 48 帧一窗认出是哪种健身动作，规则（`src/live_coach.py`）按动作阶段数有效次数、指出最常见的错误；另一个 ST-GCN 认八段锦和五禽戏的招式。

我们这边只写了适配层 `cloud/examples/pose-coach/predict.py` 和说明文件；模型自己的代码和权重在打包时从它的仓库复制（`files.json` 列了复制哪些）。

输入三选一：视频（base64）、图片帧（base64 列表）、关键点（每帧 17 个 `[x, y]`，在手机或浏览器上先算好关键点时用，画面不出设备）。`exercise` 写 `auto` 让模型自己认，或者指定 squats、lunges、pushups、dumbbell_shoulder_press、dumbbell_rows、bicep_curls 中的一个（这 6 种会数次数）。`task: "classify-baduanjin"` 改为认八段锦招式。

端到端验证结果：

| 项目 | 结果 |
|---|---|
| 打包 | 9 个文件，41.1 MB |
| 上传 + 检查 | 约 0.1 秒 |
| 冷启动（加载 RTMO-s + 两个 ST-GCN） | 0.8–1.3 秒 |
| 八段锦分类，用它仓库自带的测试数据 | 12 段对 11 段；单次 4–20 ms |
| 合成的 5 个深蹲（关键点） | 数到 5 次 |
| 台账：按有效动作卖，买家预付 10 次 | 数到 5 次只收 5 次，其余退回；一次都没数到的不收钱 |
| 网页：上传、试用、上架、购买 | 都在网页上走通 |

**还没测**：真实视频输入（手头没有带人的视频）；ST-GCN 对合成数据会认成弓步，所以演示时建议指定 `exercise`，或用真人视频。

## 7. 测试

```bash
npm run test:cloud      # 不需要模型文件：ZIP 安全检查、GGUF 解析、入库、加载卸载、HTTP 接口；有 Python 环境时还会在真沙箱里跑一个模型包
npm run smoke:cloud -- --pose-source <enterprise-pose-coach 副本> --gguf <模型.gguf>
                        # 上传 → 试用 → 上架 → 付款 → 推理 → Ed25519 回执 → 人民币结算
```

## 8. 没做的

- Docker 运行方式只在 Mac 的 Docker Desktop 里测过，还没在 Linux 服务器上跑过；GPU 服务器要换 CUDA 版镜像（llama.cpp 用 `server-cuda`，Python 镜像另建一个带 GPU 版 torch 的）。
- macOS 系统沙箱没有内存和 CPU 上限，只有单次请求超时。
- 只有一台机器：推理云目前在单机托管进程内运行，还不能把模型调度到算力市场里别人的节点上代跑（该能力留待后续版本扩展）。
- 卖家不能在网页上删除自己上传的模型；没上架的 24 小时后自动删，上架过的要运营方删。
- 免费试用按模型计数，知道模型编号的人也能试用（每个模型共 20 次）。
- 推理云本身没有抽查：指纹能保证跑的是这份文件，但按有效动作计费时，次数是卖家的代码数的。代码和权重都在指纹里，事后能用同样的输入复现。
- 没有 TEE：推理云的运营方能看到上传的权重。
