// Client for the platform canary auditor (exchange/trust/auditor-service.mjs).
import { AGENT_IDS } from "@devkeys";
import { tr, type Bi } from "./i18n";

export const AUDITOR_URL = (import.meta.env.VITE_AUDITOR_URL || "http://127.0.0.1:8789").replace(/\/$/, "");
/** The platform's mystery-shopper agent. */
export const AUDITOR_AGENT_ID: bigint = AGENT_IDS.auditor;

export type Audit = {
  at: number;
  listingId: string;
  name: string;
  nameEn?: string;
  probe: string;
  status: "buying" | "passed" | "slashed" | "provider-failed" | "error";
  orderId?: string;
  verdict?: { pass: boolean; score: number };
  detail?: string;
};
export type ProbeSet = { listingId: string; name: string; nameEn?: string; root: string; probes: number; used: number; reference: string; referenceEn?: string };

export async function listAudits(): Promise<{ sets: ProbeSet[]; audits: Audit[] }> {
  const res = await fetch(`${AUDITOR_URL}/audits`);
  if (!res.ok) throw new Error(tr(`抽查服务返回 ${res.status}`, `Audit service returned ${res.status}`));
  return res.json();
}

export async function runAudit(listingId: string): Promise<{ ok: boolean; audit?: Audit; error?: Bi | string }> {
  const res = await fetch(`${AUDITOR_URL}/audit`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ listingId }) });
  return res.json();
}

const AUDIT: Record<Audit["status"], { zh: string; en: string; tone: "ok" | "danger" | "wait" | "mute" }> = {
  buying: { zh: "抽查中", en: "Auditing", tone: "wait" },
  passed: { zh: "抽查通过", en: "Audit passed", tone: "ok" },
  slashed: { zh: "抽查不符·已罚没", en: "Audit failed · slashed", tone: "danger" },
  "provider-failed": { zh: "卖家执行失败", en: "Seller failed", tone: "mute" },
  error: { zh: "抽查出错", en: "Audit error", tone: "mute" },
};
export const auditLabel = (status: Audit["status"]) => ({ text: tr(AUDIT[status].zh, AUDIT[status].en), tone: AUDIT[status].tone });
