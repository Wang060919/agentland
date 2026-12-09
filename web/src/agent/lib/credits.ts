// Model credits (agent/credits.mjs). What the owner has left for the agent to think.
// Buying a listing does not spend these; that still comes out of the authorized budget mandate.
import { agentFetch, agentReady, useAgentAuth } from "./agentAuth";
import { usePoll } from "../../shell/lib/hooks";

export type ModelCredits = { balance: number; spent: number; granted: number; opening: number };

export function useModelCredits() {
  const auth = useAgentAuth();
  return usePoll(async () => {
    if (!agentReady()) return null;
    const res = await agentFetch("/credits");
    if (!res.ok) return null;
    return await res.json() as ModelCredits;
  }, [auth.session?.address], 4000);
}

export async function claimAlipayCredits(outTradeNo: string): Promise<{
  ok: boolean;
  outTradeNo: string;
  granted: number;
  alreadyGranted: boolean;
  balance: number;
}> {
  const res = await agentFetch("/credits/alipay/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ outTradeNo }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.ok === false) {
    throw new Error(String(body?.message || body?.reason || body?.error || `HTTP ${res.status}`));
  }
  return body;
}
