# exchange/ · 模块 1：底层交易

市场的地基：钱的规则、货架、能力怎么接进来、怎么交付、怎么证明交付是真的。上层（Agent 和网页）只通过公开接口用这里的东西，这里不引用上层。模块划分和公开接口见 [docs/MODULES.md](../docs/MODULES.md)。

| 文件夹 | 管什么 | 说明 |
|---|---|---|
| `ledger/` | 纯 Node RFC 8032 Ed25519 + SHA-256 支付宝托管与办公室台账：预算授权、担保付款、90/5/5 分账、押金和 2× 罚没、声誉、房间地块 | 挂载于网关 `/ledger/*` |
| `alipay/` | 支付宝 Agent Pay HTTP 402、沙箱收银台、OAuth2 登录、退款与分账通道 | [README.md](../README.md) |
| `deployments/` | 本地启动摘要、Agent 编号、货架（`local.json`） | |
| `gateway/` | 能力网关：HTTP 402 问价 → 核对托管订单 → 调用提供方 → Ed25519 签名回执；托管任务、上传整理、算力节点、外部 Agent 接入 | [EXTERNAL-AGENT.md](../docs/EXTERNAL-AGENT.md) |
| `providers/` · `packs/` | 技能包整理、托管执行；样例技能包；模型和物理 AI 样例 | [SKILL-LOOP.md](../docs/SKILL-LOOP.md)、[HOSTED-AGENT.md](../docs/HOSTED-AGENT.md) |
| `compute/` | 卖家机器当节点：沙箱、Agent 镜像、合规规则 | [COMPUTE-LOOP.md](../docs/COMPUTE-LOOP.md) |
| `trust/` | Ed25519 签名回执、SHA-256 Merkle 抽查题库、抽查服务 | [trust/README.md](trust/README.md) |
| `listings.seed.json` | 人民币预置货架 | |

端到端冒烟要起整套服务（含 Agent），所以放在 `stack/smoke/`，仍由这个模块维护：

```bash
npm run test:exchange                 # 原生台账 + 支付宝通道 + 网关 + 信任层 + 能力接入 + 算力，离线
npm run smoke:v2                      # 原生支付宝托管全链路
npm run smoke:skill                   # 技能闭环
npm run smoke:compute                 # 算力闭环
```

硬规则：节点卖的是机器时间，不是卖家在模型厂商那里的账号（`compute/compliance.mjs`）。接口与台账格式变更需同步更新验收清单。
