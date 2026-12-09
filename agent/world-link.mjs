// Tells the pixel office's world service what this agent is working on, so everybody sees it at work:
// an icon over its head and a lit workshop. Only the coarse work kind ("code", "browse", "test" …)
// goes out — never filenames, commands, or URLs.
//
// Signed with the Ed25519 operator session key authorized in the ledger. The world service verifies
// both the signature and the mandate (world/service.mjs).

/**
 * The exact lines signed. world/sign-in.mjs constructs the exact same lines;
 * stack/world-link.test.mjs enforces parity.
 * @param {{ ledgerId: string, agent: string, doing: string|null, at: number }} p   `at` in milliseconds
 */
export function workMessage({ ledgerId, agent, doing, at }) {
  return [
    "AgentLand world: what my agent is working on right now.",
    "This moves no money and gives no permission to spend.",
    "",
    `Agent: ${agent}`,
    `Doing: ${doing ?? "nothing"}`,
    `At: ${at}`,
    `Ledger: ${String(ledgerId).toLowerCase()}`,
  ].join("\n");
}

/**
 * @param {object} p
 * @param {string} p.url
 * @param {{ account: { address: string, signMessage: Function }, buyerAgentId: bigint|number|string, ledgerId?: string, exchange?: string }} p.agent
 * @param {{ activity: () => { doing?: string|null } }} p.life
 * @param {number} [p.everyMs]
 */
export function createWorldLink({ url, agent, life, fetch = globalThis.fetch, now = () => Date.now(), everyMs = 6000, log = () => {} }) {
  const base = String(url).replace(/\/+$/, ""), id = String(agent.buyerAgentId);
  const agentLedgerId = String(agent.ledgerId ?? agent.exchange ?? "").toLowerCase();
  let world = null; // { ledgerId } once verified, or false if mismatched
  let told = null, toldAt = 0, stamp = 0, holdUntil = 0, asking = false, quiet = false, timer = null;
  const ask = async (at, init) => {
    const res = await fetch(`${base}${at}`, { ...init, signal: AbortSignal.timeout(5000) });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(body?.error ?? `HTTP ${res.status}`), { status: res.status });
    return body;
  };

  async function beat() {
    if (asking || world === false || now() < holdUntil) return null;
    const doing = life.activity().doing ?? null;
    if (doing === told && (!doing || now() - toldAt < everyMs)) return null;
    asking = true;
    try {
      if (!world) {
        const c = await ask("/config");
        const worldLedger = String(c?.ledgerId ?? c?.exchange ?? "").toLowerCase();
        if (worldLedger !== agentLedgerId) {
          world = false;
          log(`[world-link] the world at ${base} is on another ledger than this agent: its work is not shown there`);
          return null;
        }
        world = { ledgerId: c.ledgerId ?? c.exchange };
      }
      const at = stamp = Math.max(now(), stamp + 1);
      const signature = await agent.account.signMessage({ message: workMessage({ ledgerId: world.ledgerId, agent: id, doing, at }) });
      await ask("/agents/activity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agent: id, operator: agent.account.address, doing, at, signature }),
      });
      told = doing; toldAt = now();
      if (quiet) { quiet = false; log("[world-link] the world hears of the agent's work again"); }
      return { doing };
    } catch (error) {
      if (!quiet) { quiet = true; log(`[world-link] the world is not told what the agent is working on: ${error?.message ?? error}`); }
      holdUntil = now() + (error?.status === 403 ? 60_000 : everyMs);
      return null;
    } finally { asking = false; }
  }

  return {
    beat,
    start(ms = 1500) { if (!timer) { timer = setInterval(() => { void beat(); }, ms); timer.unref?.(); } },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}
