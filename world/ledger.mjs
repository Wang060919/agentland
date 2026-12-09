// The office world's side of the Alipay escrow ledger: reading office plot rules, checking agent
// operator mandates, and (local demo mode only) crediting demo CNY balance so newcomers can claim plots.
import { CNY_ASSET, sameAccount } from "../exchange/ledger/crypto.mjs";

/** What a demo account is topped up to on local mode: ¥300.00 (enough for a Ring-3 ¥50 plot and more). */
export const DRIP = { cny: 300_000_000n, lowCny: 60_000_000n };

/** Read the office plot rules from the ledger; returns null when office plots are not enabled. */
export async function landAt(ledger, landId) {
  if (!ledger || !landId) return null;
  try {
    const rules = await ledger.landRead("rules");
    return rules ? { ...rules, landId } : null;
  } catch {
    return null;
  }
}

/**
 * "Did this agent's owner authorize this session key for it?" — checks the ledger's pre-auth mandate
 * for (agentId, operator) that its owner has not revoked.
 */
export function operatorReader(ledger) {
  return async (agent, operator) => {
    const m = await ledger.getMandate(BigInt(agent), operator);
    return sameAccount(m.operator, operator) && !m.revoked;
  };
}

/**
 * Demo CNY top-up (local mode only): tops up a linked account when its balance falls below ¥60.00.
 * Never enabled in live/production Alipay modes.
 */
export function demoCreditTopUp(ledger) {
  let queue = Promise.resolve();
  return accountId => (queue = queue.catch(() => {}).then(async () => {
    const balance = await ledger.balanceOf(accountId);
    let given = 0n;
    if (balance < DRIP.lowCny) {
      given = DRIP.cny - balance;
      await ledger.demoCredit(accountId, given);
    }
    return {
      cny: given.toString(),
      currency: CNY_ASSET,
      balance: { cny: (balance + given).toString() },
    };
  }));
}
