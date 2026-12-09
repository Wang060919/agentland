// Client for the agent service (agent/service.mjs).
import { agentFetch } from "./agentAuth";
import { tr, type Bi } from "../../shell/lib/i18n";
export { AGENT_URL } from "../../shell/lib/config";

export type DecisionStep = {
  need: Bi | string;
  input?: unknown;
  units?: number;
  status: string;
  reason?: Bi | string;
  chosen?: { id: string; name: string; nameEn?: string; amount: string };
  candidates?: { id: string; name: string; nameEn?: string; amount: string; score: number | null; excluded: Bi | string | null }[];
  demandId?: string;
  orderId?: string;
  result?: unknown;
  verified?: boolean;
  error?: string;
};
export type Decision = {
  id: string;
  task: string;
  status: string;
  planner?: string | null;
  note?: Bi | string | null;
  steps: DecisionStep[];
  log: { at: number; zh?: string; en?: string; text?: string }[];
  startedAt?: number;
  finishedAt?: number;
  error?: string;
};

export async function submitTask(task: string): Promise<string> {
  const res = await agentFetch("/tasks", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task }) });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || tr(`Agent 服务返回 ${res.status}`, `Agent service returned ${res.status}`));
  return body.id;
}
export async function getDecision(id: string): Promise<Decision> {
  const res = await agentFetch(`/decisions/${id}`);
  if (!res.ok) throw new Error(tr(`Agent 服务返回 ${res.status}`, `Agent service returned ${res.status}`));
  return res.json();
}
export async function listDecisions(): Promise<Decision[]> {
  const res = await agentFetch("/decisions");
  if (!res.ok) throw new Error(tr(`Agent 服务返回 ${res.status}`, `Agent service returned ${res.status}`));
  return (await res.json()).decisions;
}

const STEP: Record<string, { zh: string; en: string; tone: "ok" | "wait" | "danger" | "mute" }> = {
  scoring: { zh: "比价中", en: "Comparing", tone: "wait" },
  demand: { zh: "发需求单", en: "Posting demand", tone: "wait" },
  paying: { zh: "付款下单", en: "Paying", tone: "wait" },
  settled: { zh: "已验收结算", en: "Confirmed & settled", tone: "ok" },
  "awaiting-review": { zh: "待主人验收", en: "Awaiting owner review", tone: "wait" },
  challenged: { zh: "已发起挑战", en: "Challenged", tone: "danger" },
  refunded: { zh: "卖家失败·已退款", en: "Seller failed · refunded", tone: "mute" },
  "no-seller": { zh: "没有可买的", en: "Nothing to buy", tone: "mute" },
  blocked: { zh: "授权已撤销", en: "Mandate revoked", tone: "danger" },
};
export function stepStatus(status: string) {
  const s = STEP[status];
  return s ? { label: tr(s.zh, s.en), tone: s.tone } : { label: status, tone: "wait" as const };
}
export const logText = (l: { zh?: string; en?: string; text?: string }) => tr(l.zh ?? l.text ?? "", l.en ?? l.text ?? l.zh ?? "");
