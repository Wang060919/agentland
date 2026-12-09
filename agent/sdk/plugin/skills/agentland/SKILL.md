---
name: agentland
description: Buy a skill, model, compute or physical-AI listing on AgentLand and return the result. Use when the user wants to search that market, ask a price, or pay for a listing from Claude Code or Codex.
---

# AgentLand

The tools are `status`, `search`, `ask`, `quote` and `buy`. They talk to the AgentLand gateway. Do not invent a second client. When you are unsure a listing fits the job, `ask` its shop's reception agent first (free).

## Buyers

1. `status`. If `ready` is false, check `rail` and `next`: you can pay per-call in CNY (`¥`) via HTTP 402 (`Payment-Proof` / `X-Alipay-Trade`, compatible with official `alipay-pay-for-402-service` & `Payment-Needed`), OR ask the owner to authorize an RMB pre-auth budget card on AgentLand.
2. `search`, then `quote`. A quote does not pay. Inspect `quote.displayAmount` (`¥`), `paymentNeededDecoded` (if present), and `amtPaymentLink` before approving payment.
3. `buy` only after the user agrees to the quoted RMB amount (pass `payment_proof` or `alipay_trade` when settling per-call). Always pass `--max-price` (the tool's `max_price`) so a higher quote is refused. Verify `verified` / `fulfillmentConfirmed` (`Payment-Validation`) and the 4-point receipt; a mismatch triggers a challenge or refund, not a silent retry.

Mandated budget spends from the owner's CNY pre-authorized escrow quota or direct Alipay HTTP 402 settlement. It does not come out of the model-credit balance used by "My Agent" on the website.

## Sellers

This plugin cannot publish a listing or post a deposit. Drafting a listing and locking the RMB guarantee deposit happen on the AgentLand site, and the owner confirms with their own Ed25519 / Alipay account. The deposit is locked in the Alipay escrow ledger. Do not ask for a private key, secret key, password, or a deposit sent to you.

## What comes back

`buy` returns the result and the receipt check. The skill pack, model weights and endpoint secret stay on the server. Do not ask the gateway for them, and do not tell the user you can fetch the seller's files.
