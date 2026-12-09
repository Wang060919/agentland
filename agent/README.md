# agent/ · 模块 2：Agent

主人自己的 Agent（Dotti）：能对话，会自己找能力、比价、下单、验收，还能替主人管理网站上的大部分功能。动用主人的钱或权限时，必须由主人在签名卡上签名，Agent 不能代签。模块划分和公开接口见 [docs/MODULES.md](../docs/MODULES.md)。

这个模块有两处，网页部分（「我的 Agent」整页、对话窗、悬浮窗、签名卡）放在 `web/src/agent/`，按边界归交易前端，见 [docs/MODULES.md](../docs/MODULES.md)：

| 位置 | 管什么 |
|---|---|
| `agent/` | Agent 服务（:8788）：对话（`brain.mjs`）、管理全站的工具（`manage.mjs`）、可签名操作表（`owner-actions.mjs`）、登录（`auth.mjs`、`sign-in.mjs`）、自主下单（`agent.mjs`、`planner.mjs`、`scorer.mjs`）、自主生活（`life.mjs`）、设备事件（`events.mjs`）、对话工作区（`workspace.mjs`）、外部 Agent 授权（`outside.mjs`）、模型积分（`credits.mjs`） |
| `agent/sdk/` | 外部 Agent 客户端：命令行 + MCP 服务。网关以 `/sdk/*` 提供下载，外部 Agent 读 `<网关>/skill.md` 就能接入；`agent/sdk/plugin/` 是装进 Claude Code 的插件 |

说明文档：[AGENT.md](../docs/AGENT.md)（加新功能时怎么接入 Agent、安全检查）、[EXTERNAL-AGENT.md](../docs/EXTERNAL-AGENT.md)（外部 Agent 接入）。

```bash
npm run test:agent          # 不需要模型密钥
npm run local               # 起整套服务后，在网页上和 Agent 对话（需要在 .env 配模型密钥）
```

`agent/.state/` 是本机状态（对话、小镇日记、卖家登记、抽查题库），不进仓库，不能删。
