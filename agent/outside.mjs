// External agents the owner connected (Claude Code, Codex, any MCP host): every pre-auth mandate
// under an identity the owner holds, apart from this agent's own session key.
import { ZERO_ACCOUNT } from "../exchange/ledger/crypto.mjs";
import { same } from "./books.mjs";

/** @param {object} deps @param {object} deps.agent agent/agent.mjs instance */
export function createOutsideAgents({ agent }) {
  const history = { nextSeq: 0, logs: [] };
  let reading = null;

  async function read() {
    const fresh = await agent.ledger.getEvents({ fromSeq: history.nextSeq, scope: "exchange", eventName: "MandateSet" });
    for (const ev of fresh) {
      const seq = Number(ev.seq ?? 0);
      if (seq + 1 > history.nextSeq) history.nextSeq = seq + 1;
      history.logs.push(ev);
    }
    return [...history.logs];
  }
  const events = () => (reading ??= read().finally(() => { reading = null; }));

  /** Who holds an agent identity now (null when nobody does). */
  async function ownerOf(agentId) {
    const o = await agent.ledger.ownerOf(BigInt(agentId)).catch(() => null);
    return !o || same(o, ZERO_ACCOUNT) ? null : o;
  }

  /** Every outside agent of `owner`, newest first, with its current pre-auth budget and CNY balance. */
  async function list(owner) {
    const pairs = new Map();
    for (const log of await events()) {
      const wallet = log.args.operator;
      if (same(wallet, agent.account.address)) continue;
      const agentId = BigInt(log.args.buyerAgentId);
      pairs.set(`${agentId}:${wallet.toLowerCase()}`, { agentId, wallet });
    }
    const owners = new Map();
    const mine = [];
    for (const p of pairs.values()) {
      const key = String(p.agentId);
      if (!owners.has(key)) owners.set(key, ownerOf(p.agentId));
      if (same(await owners.get(key), owner)) mine.push(p);
    }
    const rows = await Promise.all(mine.map(async p => {
      const [mandate, [left, today], balance] = await Promise.all([
        agent.read("getMandate", [p.agentId, p.wallet]),
        agent.read("remainingBudget", [p.agentId, p.wallet]),
        agent.ledger.balanceOf(p.wallet),
      ]);
      return { ...p, mandate, left, today, balance, active: !mandate.revoked && Number(mandate.validUntil) * 1000 > Date.now() };
    }));
    return rows.reverse();
  }

  return { list, ownerOf };
}
