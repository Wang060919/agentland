// Giving an account an agent identity of its own. Whoever buys, sells, or wants a home
// in the world for their agent needs one.
import { writeExchange, type SignerClient } from "./identity";

export type AgentCard = { name: string; description: string; type: "provider" | "buyer" };

/** Register an agent owned by `wallet` and return its number. */
export async function registerAgentFor(wallet: SignerClient, _card: AgentCard): Promise<string> {
  const res = await writeExchange(wallet, "registerAgent", []);
  return String(res.result);
}
