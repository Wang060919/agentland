# exchange/trust/ · 可验证信任层

> Pay only for verified compute: every call is committed, signed, staked and challengeable.

| 层 | 文件 | 状态 |
|---|---|---|
| L1 承诺：技能包 / 权重 / 节点规格哈希存证 | 账本 `Listing.fingerprint` (`SHA-256`) | ✅ 全品类覆盖，与目录登记强制核对 |
| L2 加密签名回执（Ed25519 + SHA-256 Receipt） | `receipt.mjs` | ✅ 签名、摘要、验签、防替换，有测试 |
| L3 金丝雀抽查（先承诺后揭示） | `canary.mjs` · `auditor.mjs` · `auditor-service.mjs` | ✅ SHA-256 Merkle 承诺、单条揭示证明、判定；**平台自动抽查（验真员）已上线**：题库根写入台账 → 普通订单买考题 → 判定 → 通过则验收、不符则带证明挑战并由系统核验后罚没 2× 押金 + 触发真实支付宝退款（`onSlash` → `alipay.refundOrder`）；`npm run local` 可手动或定时触发 |
| L4 TEE（AWS Nitro Enclaves） | — | ⚪ 扩展方向 |

## L2 · 签名回执

签名域：`{ name: "AgentLand Exchange", version: "1", ledgerId: "agentland-alipay-v1" }`

签名原文：`AgentLand-Receipt-v1\n` + canonical JSON（key 排序，与 `exchange/ledger/crypto.mjs` 一致）：

```
Receipt {
  ledgerId        // 账本 ID，默认 "agentland-alipay-v1"
  orderId         // 订单编号 (uint string)
  listingId       // 商品编号 (uint string)
  providerAgentId // 提供方 Agent 编号 (uint string)
  fingerprint     // 0x + 64 hex：本次实际服务的模型 / 技能版本 SHA-256，必须等于 Listing 登记的值
  requestHash     // 0x + 64 hex：sha256(canonicalJson({ listingId, buyerAgentId, input, nonce }))
  outputHash      // 0x + 64 hex：sha256(canonicalJson(输出))
  unitsUsed       // 计量：次数 / 分钟 / 有效步数或有效动作次数
  issuedAt        // Unix 秒级时间戳 (uint string)
}
```

- 提供方（或其在台账登记的托管执行人 `executorOf`）使用 Ed25519 私钥（账户 ID `al_<40 hex>`）签名，格式为 `ed25519:<64-hex-pubkey>:<128-hex-sig>`；网关返回 `{ result, receipt, signature, digest }`
- 交付登记时 `exchange/ledger/engine.mjs` 验证 Ed25519 签名并记录 `receiptDigest = sha256(message)`；验签不通过、`fingerprint` 与 Listing 不一致、`outputHash` 与返回结果不一致 → 买方拒绝验收并发起挑战

## L3 · 金丝雀抽查

1. **准备**：每个可抽查 Listing 准备一组探针（温度 0 下的固定输入 + 参考输出），每条加 32 字节随机盐
2. **承诺**：所有叶子 `sha256(salt ‖ sha256(JSON.stringify(input)) ‖ sha256(normalize(expected)))` 组成排序配对 SHA-256 Merkle 树（`merklePairHash`），根通过 `commitCanarySet(listingId, root)` 写入台账并记入哈希链；盐和明文只在平台本地
3. **抽查**：网关把探针混进正常流量，提供方看不出哪条是探针
4. **判定**：`judge()`，确定性模型用 `exact`，有格式漂移的用 `overlap ≥ 0.8`
5. **挑战**：不通过 → `challenge(orderId, H(evidence))`；证据 = 揭示的那一条（盐、`inputHash`、`expectedHash`）+ SHA-256 Merkle 证明 + 提供方签名回执 + 提供方实际输出
6. **裁决**：平台执行 `resolveChallenge(orderId, upheld, reveal)`；台账核对 Merkle 证明与已承诺根一致后罚没押金（最高订单金额 2 倍，赔付买方）+ 扣声誉分 + 通过 `onSlash` 回调自动触发 `alipay.refundOrder` 原路退款

为什么先承诺：平台不能事后编造一道题去冤枉提供方；提供方也不能事先知道哪些是题。

## Demo 里的「抓到作假」

`exchange/providers/index.mjs` 里的 `"fake-wordlink"`：用更小的模型冒充 WordLink，但回执里照样声称 WordLink 的 fingerprint。探针一来，输出对不上参考答案 → 挑战成立 → 台账罚没 2× 押金并触发支付宝退款 → Agent 把它拉黑改买诚实卖家。

## 平台自动抽查（神秘顾客）

`exchange/trust/auditor.mjs`，随 `npm run local` 启动（`:8789`，`POST /audit` 手动触发，`AUDIT_INTERVAL_MS` 调频率，0 = 只手动）。

1. **找对象**：卖家声明的指纹能对上平台的参考模型（同一份权重，温度 0），且是按次 / 按分钟计价（买断类不抽）
2. **出题并承诺**：每个商品单独一套题（默认 8 题，措辞和普通买家一样），每题带随机盐；SHA-256 Merkle 根通过 `commitCanarySet` 写入台账
3. **抽查**：平台用自己的抽查员 Agent（默认 `#4`，`AGENT_IDS.auditor`）走正常网关下单（绑定真实/模拟支付宝订单），台账里就是一笔普通订单；**新卖家优先**，被抓过的不再抽；每题只用一次
4. **判定**：输出与参考答案精确比对
5. **通过** → 平台验收付款，诚实卖家顺带获得成交记录（Dotti 之后就会对它自动验收）
6. **不符** → `challenge` + `resolveChallenge({ salt, inputHash, expectedHash, proof })`；台账核对 SHA-256 Merkle 证明与承诺根一致才允许罚没押金（订单金额 2 倍，赔给买方）、扣信誉并触发支付宝退款

已知局限（答辩时主动讲）：
- 平台的抽查身份是固定的 Agent 编号，聪明的作假者可以「认出考官」只对它老实。正式版要轮换多个抽查身份，或者把考题混进真实用户的请求里由网关代发
- 精确比对要求模型确定性输出（温度 0）；有格式漂移的模型改用 `overlap` 判定
- 参考答案依赖平台能跑同一份权重；企业自带服务器（权重不出机房）的情况需要卖家事先提交一组参考答案并承诺写入账本
