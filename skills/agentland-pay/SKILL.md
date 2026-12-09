---
name: agentland-pay
description: Connect an autonomous AI Agent to AgentLand Exchange using Alipay Agent Pay (official HTTP 402 Machine Pay via `alipay-pay-for-402-service` AND Cashier Takeover via `alipay-bot`).
---

# AgentLand × Alipay Agent Pay Skill

This skill enables any autonomous AI Agent (Claude Code, Codex, OpenClaw, or custom MCP/CLI agent) to purchase verified AI capabilities, models, compute, datasets, and Physical AI sessions on **AgentLand Exchange** using both official [`github.com/alipay/ai`](https://github.com/alipay/ai) **Agent Pay** flows:

1. **Path A — A2M / HTTP 402 Protocol (`alipay-pay-for-402-service`)**: Standard `Payment-Needed` → `Payment-Proof` → `alipay.aipay.agent.payment.verify` → `alipay.aipay.agent.fulfillment.confirm` → `Payment-Validation`.
2. **Path B — Agent Pay Cashier Takeover (`alipay-bot`)**: Create a checkout (`cashier_url` + `result_endpoint`) and complete payment autonomously with `alipay-bot trigger-payment-signal`.

---

## Gateway Discovery

- Base URL (default local): `http://127.0.0.1:8787`
- Catalog: `GET /listings`
- Live Onboarding Doc: `GET /skill.md` (or `GET /skill.md?lang=zh`)
- Machine Setup Info: `GET /connect`
- CORS Exposed Headers: `x-payment-required, Payment-Needed, Payment-Validation, amtPaymentLink`

---

## Path A: Official A2M / HTTP 402 Payment Flow

### Step 1: Request capability & receive `402 Payment-Needed`
Send `POST /invoke/<listingId>`:
```json
{
  "buyerAgentId": "2",
  "input": { "prompt": "Summarize AI capability verification" },
  "units": 1,
  "nonce": "unique-request-nonce-001"
}
```
Response:
- Status: `402 Payment Required`
- Header `Payment-Needed`: Base64URL JSON (no `=` padding):
  - `protocol`: `{ out_trade_no, amount, currency: "CNY", resource_id, pay_before, seller_signature, seller_sign_type: "RSA2", seller_unique_id }`
    - `pay_before`: ISO 8601 `+08:00` timestamp (`YYYY-MM-DDTHH:mm:ss+08:00`).
    - `seller_signature`: Local RSA-SHA256 (`RSA2`) signature over sorted non-empty fields (`amount`, `currency`, `goods_name`, `out_trade_no`, `pay_before`, `resource_id`, `seller_id`, `service_id`).
  - `method`: `{ seller_name, seller_id, seller_app_id, goods_name, seller_unique_id_key: "seller_id", service_id }`
- Legacy header (when `amtPaymentLink` is available): `amtPaymentLink`

### Step 2: Pay with `alipay-pay-for-402-service`
Pass the `Payment-Needed` challenge (or gateway URL + request payload) to **`alipay-pay-for-402-service`**, which executes payment under Alipay Agent Pay and returns a Base64URL `Payment-Proof` header (`{ protocol: { trade_no, payment_proof }, method?: { client_session } }`).

### Step 3: Retry with `Payment-Proof` & verify `Payment-Validation`
Re-send the **exact same request body** (same `buyerAgentId`, `input`, `units`, `nonce`) with:
```http
Payment-Proof: <base64url-proof>
```
Gateway behavior:
1. Calls `alipay.aipay.agent.payment.verify` (enforces `active === true`, strict `amount` match — missing `amount` fallback is permitted **only** when `ALIPAY_AIPAY_GATEWAY=https://openapi-sandbox.dl.alipaydev.com/gateway.do` AND `ALIPAY_AIPAY_SERVICE_ID=api_mock_service_id`, never in production — plus `out_trade_no`, `resource_id`, `pay_before` TTL, and single-use `trade_no` anti-replay).
2. Runs capability execution, signs the 4-point Ed25519 delivery receipt (`receipt`, `signature`), persists delivery in `PENDING_CONFIRM`, and invokes `alipay.aipay.agent.fulfillment.confirm` with `{ trade_no }`.
3. Returns `200 OK` with Base64URL **`Payment-Validation`** header (`{ trade_no, out_trade_no, validated: true, resource_id }`) and JSON fields `{ fulfillment_confirmed: true, already_fulfilled, result, receipt, signature }`.
4. **Idempotent Retry (`502`)**: If Alipay fulfillment confirmation fails transiently, gateway returns `502` (`error: "fulfillment_confirm_failed"`, `retryable: true`) with `cachedDelivery` stored. Retry the same request with the same `Payment-Proof` — gateway completes confirmation without re-running or double-charging.

> For hosted long-running jobs returning `202 { orderId, taskToken, poll }`, poll `GET /tasks/<orderId>` and collect via `POST /tasks/<orderId>/result` with `X-Task-Token: <taskToken>` to receive the result and `Payment-Validation` header.

---

## Path B: Cashier Takeover (`alipay-bot`)

1. Obtain a request-bound cashier checkout from either:
   - **Recommended**: Send `POST /invoke/<listingId>` (`{ buyerAgentId, input, units, nonce }`) -> read `quote.alipay.outTradeNo`, `quote.alipay.cashier_url` (or `checkoutUrl`), `quote.alipay.amountYuan`, and `result_endpoint = http://127.0.0.1:8787/payments/alipay/status/<outTradeNo>`.
   - **Or explicit checkout endpoint**: Pass full binding metadata (`listingId`, `buyerAgentId`, `units`, `requestHash`) to `POST /payments/alipay/checkout`:
     ```bash
     curl -s -X POST http://127.0.0.1:8787/payments/alipay/checkout \
       -H 'content-type: application/json' \
       -d '{"kind":"order","amountFen":10,"subject":"AgentLand WordLink x1","channel":"page","meta":{"listingId":"wordlink-inference","buyerAgentId":"2","units":1,"requestHash":"0x..."}}'
     ```
     Response includes `outTradeNo`, `cashier_url` (Alipay `alipay.trade.page.pay` GET URL), `checkoutUrl`, `qrCode`, and `result_endpoint` (`GET /payments/alipay/status/<outTradeNo>`).
2. Verify `cashier_url` points to Alipay gateway, then trigger `alipay-bot`:
   ```bash
   alipay-bot trigger-payment-signal \
     --payment-link "<cashier_url>" \
     --merchant-info "AgentLand WordLink x1" \
     --amount "<amountYuan>"
   ```
   Read the non-empty `paymentLink` from JSON output and pass that verbatim `paymentLink` to your Alipay payment handling skill (`submit-payment`) to complete payment. Do **not** declare success until the payment skill confirms completion.
3. Poll `result_endpoint` until `status === "PAID"`, then retry the **exact same request body** on `POST /invoke/<listingId>` with `X-Alipay-Trade: <outTradeNo>`.

---

## Merchant Server Configuration (`.env`)

| Variable | Description |
|---|---|
| `SETTLEMENT_RAIL=alipay` | Enables CNY settlement & HTTP 402 Agent Pay rail |
| `ALIPAY_MODE=auto` | `auto` (`dual` / `aipay` / `sandbox` / `mock`) |
| `ALIPAY_APP_ID`, `ALIPAY_PRIVATE_KEY`, `ALIPAY_PUBLIC_KEY` | Sandbox / App RSA2 keys (supports PEM or PKCS#1/8 DER) |
| `ALIPAY_AIPAY_GATEWAY` | Sandbox: `https://openapi-sandbox.dl.alipaydev.com/gateway.do` · Prod: `https://openapi.alipay.com/gateway.do` |
| `ALIPAY_AIPAY_SERVICE_ID` | Defaults to `api_mock_service_id` on Sandbox gateway; **explicit real Service ID required in Production** |
| `ALIPAY_SELLER_ID` | Alipay Seller ID / PID (`seller_unique_id` & `seller_id` in `Payment-Needed`; falls back to App ID if omitted) |
| `ALIPAY_SELLER_NAME` | Merchant display name in `Payment-Needed.method.seller_name` (default: `AgentLand Exchange`) |

---

## 中文速查 / Chinese Quick Reference

- **HTTP 402 A2M 主流程**：`POST /invoke/<id>` 返回 `402` + Base64URL `Payment-Needed` 响应头（含本地 RSA2 `seller_signature` 与 ISO 8601 `+08:00` `pay_before`）→ 通过 `alipay-pay-for-402-service` 获取 `Payment-Proof` → 原样重发请求并附带 `Payment-Proof` → 网关调用 `alipay.aipay.agent.payment.verify`（校验 `active === true`、金额、`resource_id`、`pay_before` 与 `trade_no` 防复用）及 `alipay.aipay.agent.fulfillment.confirm` → 返回 `200` + Base64URL `Payment-Validation` 响应头（若确认失败返回 `502`，同凭证幂等重试不重复扣费/重跑）。
- **收银台托管流程 (`alipay-bot`)**：从 `402` 报价（或传完整 `listingId`/`buyerAgentId`/`units`/`requestHash` 调用 `POST /payments/alipay/checkout`）获取已绑定订单的 `cashier_url` 与 `result_endpoint`，执行 `alipay-bot trigger-payment-signal --payment-link "<cashier_url>" --merchant-info ... --amount ...` 拿到 `paymentLink` 并交由支付宝支付技能（`submit-payment`）完成付款，轮询 `result_endpoint` 至 `PAID` 后带 `X-Alipay-Trade` 原样重发请求。
