// Runtime configuration — pure Alipay Agent Pay & RMB Escrow Ledger.
//   VITE_GATEWAY_URL      capability gateway & escrow ledger (default http://127.0.0.1:8787)
//   VITE_AGENT_URL        the owner's agent service          (default http://127.0.0.1:8788)
//   VITE_WORLD_URL        the pixel office world service     (default http://127.0.0.1:8791)

export type SettlementRail = "alipay";
export const SETTLEMENT_RAIL: SettlementRail = "alipay";
export const IS_ALIPAY = true;
export const IS_LOCAL = true;
export const NETWORK = "local" as const;
export const LEDGER_ID = "agentland-alipay-v1";

export const GATEWAY_URL = (import.meta.env.VITE_GATEWAY_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
export const AGENT_URL = (import.meta.env.VITE_AGENT_URL || "http://127.0.0.1:8788").replace(/\/$/, "");
/** The open world's own service (world/): accounts, whose account is whose, who is walking where. */
export const WORLD_URL = (import.meta.env.VITE_WORLD_URL || "http://127.0.0.1:8791").replace(/\/$/, "");

/** This document is the town's scene page for the homepage (world/clip.html): it plays the recording as recorded,
 *  with nobody looking — no account, no sign-in, no profile read — and asks no service anything. */
export const CLIP_PAGE = typeof location !== "undefined" && location.pathname.endsWith("/world/clip.html");

export const txUrl = (_hash: string) => "";
export const addressUrl = (_address: string) => "";

/** Rail name for display, in the current language (import tr lazily to avoid a cycle). */
export const networkName = (tr: (zh: string, en: string) => string) =>
  tr("支付宝 Agent Pay 结算通道", "Alipay Agent Pay Rail");
