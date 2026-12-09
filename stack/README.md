# stack/ · 启动编排（共用）

把各模块拼成一整套服务。这是唯一同时引用下层（`exchange/`）和上层（`agent/`）的地方。网关要提供给外部 Agent 下载的客户端在 `agent/sdk/`，也由这里告诉网关（`connect.sdkDir`）。模块划分见 [docs/MODULES.md](../docs/MODULES.md)。一步步的启动教程见 [docs/START.md](../docs/START.md)。

| 文件 | 做什么 |
|---|---|
| `services.mjs` | 按配置起网关（:8787，含挂载在 `/ledger/*` 的原生支付宝托管与办公室台账）、Agent 服务（:8788）、抽查服务（:8789）、推理云（:8790，`cloud/`；设 `CLOUD_URL` 时改用别处的推理云）和世界服务（:8791，`world/`；`WORLD=off` 不起）。Agent 服务向世界服务报告在干哪一类活：世界在别处时设 `WORLD_URL`，`WORLD_LINK=off` 不报告 |
| `local.mjs` | `npm run local`：纯 Node Ed25519 + SHA-256 支付宝托管与办公室台账（`/ledger/*`，<2 秒冷启动）+ 预置人民币货架 + 各项服务，零成本 |
| `gateway.mjs` | `npm run gateway`：只起网关（:8787）与持久化防篡改人民币台账（`agent/.state/gateway-ledger.json`） |
| `smoke/` | 端到端冒烟（`npm run smoke:v2` / `smoke:skill` / `smoke:compute` / `smoke:plan` / `smoke:cloud` / `node stack/smoke/smoke-tenants.mjs`），直接在内存级原生支付宝托管台账跑完交易闭环 |
| `modules.test.mjs` | 检查模块之间的引用方向，随 `npm test` 运行 |
| `world-link.test.mjs` | Agent 服务和世界服务两头接起来测：两边签的是同一段话，Agent 说得出的每一种活世界都认，一开工世界里就看得到、收工就熄灯 |

服务的本机状态放在 `agent/.state/`，世界的账号在 `world/.state/`。Agent 的云端电脑要先构建镜像（`npm run agent:images`，约 2 GB），没有镜像时对话照常，只是没有电脑。上公网的部署脚本以后也放在这里。
