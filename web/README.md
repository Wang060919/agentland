# web/ · AgentLand Exchange 前端

设计说明见 [DESIGN.md](DESIGN.md)。

源码按模块分（见 [docs/MODULES.md](../docs/MODULES.md)）：

| 文件夹 | 模块 | 页面 |
|---|---|---|
| `src/shell/` | 共用的网站外壳：页面骨架（`Page`、`Panes`、`Pane`）、UI 组件、账户、状态读取、中英切换、断网演示。它不画外框，外框是办公室 | |
| `src/market/` | 模块 3 · 交易前端 | 首页 `#/` 和投屏 `#/live/tv` 单独成页；其余都在办公室里打开：`/world/#/market`、`/world/#/listing/:id`、`/world/#/order/:id`、`/world/#/sell`、`/world/#/sell/node`、`/world/#/live`、`/world/#/dev` |
| `src/agent/` | 模块 3 · 交易前端里 Agent 的部分：「我的 Agent」页、对话（办公室底部的对话坞也是它）、签名卡、授权外部 Agent；`workbench/` 是工作台（文件、终端、浏览器、预览）；`panes/` 是页面表和办公室里装页面的窗口（铺满 / 靠边） | `/world/#/agent` |
| `src/world/` | 模块 4 · Agent 世界：界面上叫办公室，一层办公楼式的地图加左侧栏（素材在 `public/art/`，由 `art/` 里的清单和脚本生成） | `/world/`：整个网站唯一的外框，上面这些页面都在它的地图区上打开；交易所的旧地址（`#/market`、`#/agent` 等）和 `#/world`、`#/world/classic` 都跳到这里 |

`src/App.tsx`（网站根地址：只有首页和投屏页，其余地址跳进办公室）、`src/surfaces.ts` 和 `src/main.tsx` 是根地址的入口；办公室的入口是 `src/world/main.tsx`。`market/` 和 `world/` 互不引用，都可以用 `shell/` 和 `agent/` 的公开文件。

```bash
# 终端 1（仓库根目录）：零成本本地全栈 —— 原生 Ed25519 + SHA-256 人民币托管账本 (/ledger/*) + 预置货架 + 网关 :8787（<2 秒启动）
npm run local
# 终端 2
cd web && npm install && npm run dev      # http://localhost:5180 是首页，办公室在 http://localhost:5180/world/
```

拉了新代码以后先跑一次 `npm install`：工作台用了一批新的库（编辑器 Monaco、终端 xterm.js、Markdown 的 streamdown、PDF.js、docx-preview、pptx-preview、read-excel-file、react-zoom-pan-pinch）。其中大的几个（编辑器、Markdown、各种文档的查看器）用到时才加载。

页面：首页 `#/` · 办公室 `/world/`。其余页面都在办公室里打开，地址是 `/world/#` 加路径：市场 `/market` · 商品详情与「让 Agent 买一次」 `/listing/:id` · 订单收据 `/order/:id` · 我的 Agent `/agent` · 卖家 `/sell` · 实时大屏 `/live` · 开发者 `/dev`（一句话接入、授权外部 Agent `/dev/authorize`、台账与通道状态、试一下问价、接口）。从侧栏或用地址打开时页面铺满地图区，从地图上的卡片或对话里打开时靠在右边，标题栏可以切换（见 `docs/GAME.md` 第 4 节）。旧地址 `#/market` 这样的写法会自动跳过来。

本地演示模式下在办公室侧栏底部的账号菜单「账号与身份」里切换支付宝买家 / 卖家 / 独立卖家 / 冒充卖家，或切换到本地托管调试身份（`al_<40 hex>`，仅在本机有效）。部署时通过 `VITE_GATEWAY_URL`、`VITE_AGENT_URL`、`VITE_WORLD_URL`、`VITE_AUDITOR_URL` 对接对应网关与后端服务（见 `web/src/shell/lib/config.ts`）。

前端不碰任何外部托管私钥，用户口令经 PBKDF2 衍生密钥加密演示身份或通过支付宝 OAuth 授权登录。签预算、撤销预算只对 Agent 主人开放；在市场直接购买时，默认走支付宝担保结算流程（HTTP 402 / 收银台扫码），不走预授权额度。
