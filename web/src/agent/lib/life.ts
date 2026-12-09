// Client for Dotti's autonomous life (agent/life.mjs via the agent service).
import { agentFetch } from "./agentAuth";
import { tr, type Bi } from "../../shell/lib/i18n";

export type Suggestion = {
  id: string;
  kind: "confirm" | "challenge" | "try" | "audit" | "renew" | "withdraw";
  tone: "ok" | "wait" | "danger";
  at?: string;
  title: Bi;
  body: Bi;
  evidence: [Bi, string | Bi][];
  action: Record<string, any>;
  cta: Bi;
  status: "open" | "running" | "done" | "dismissed";
  result?: Bi & { orderId?: string };
  createdAt: number;
};
export type Life = {
  /** seen by somebody who is not signed in as the owner: no suggestions, no diary */
  visitor?: boolean;
  name: string;
  buyerAgentId: string;
  wallet: string;
  busy: boolean;
  /** `doing`: the kind of work it is on at its computer (code, browse, test …), when it is; the world shows it to everybody */
  activity: { type: "resting" | "thinking" | "looking" | "working" | "walking"; at: string; since: number; line: Bi; doing?: string;
    /** a word with a shop's reception agent; q / a only for the owner */
    talk?: { shop: string; q?: string; a?: string; fit?: "yes" | "maybe" | "no"; answered?: boolean } };
  stats: { visits: number; accepted: number; dismissed: number };
  discovered: Record<string, { at: number; price: string; stake: string; sold: number; lost: number; canary: boolean }>;
  suggestions: Suggestion[];
  history: Suggestion[];
  diary: { at: number; kind: string; zh: string; en: string; listingId?: string; orderId?: string }[];
};

export async function getLife(): Promise<Life> {
  const res = await agentFetch("/life", {}, { open: true });
  if (!res.ok) throw new Error(tr(`Agent 服务没有给出它的日常（${res.status}）`, `The agent service did not return its life (${res.status})`));
  return res.json();
}
export async function acceptSuggestion(id: string, body: Record<string, unknown> = {}): Promise<{ ok: boolean; result?: Bi; error?: Bi }> {
  const res = await agentFetch(`/suggestions/${encodeURIComponent(id)}/accept`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return res.json();
}
export async function dismissSuggestion(id: string): Promise<{ ok: boolean }> {
  const res = await agentFetch(`/suggestions/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
  return res.json();
}
