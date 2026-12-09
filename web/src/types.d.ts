declare module "@ledger/crypto.mjs" {
  export const ZERO_ACCOUNT: string;
  export const ZERO_HASH: `0x${string}`;
  export const CNY_ASSET: string;
  export const LEDGER_ID: string;
  export const LAND_ID: string;
  export function isAccountId(v: unknown): v is string;
  export function normalizeAccountId(v: string): string;
  export function sameAccount(a?: string | null, b?: string | null): boolean;
  export function isHexHash(v: unknown): v is `0x${string}`;
  export function isSecretKey(v: unknown): v is `0x${string}`;
  export function isSignature(v: unknown): v is string;
  export function sha256Hex(input: string | Uint8Array): `0x${string}`;
  export function hashPayload(value: unknown): `0x${string}`;
  export function generateSecretKey(): `0x${string}`;
  export function accountFromKey(secretHex: string): {
    accountId: string;
    address: string;
    publicKey: string;
    secretKey: `0x${string}`;
    signMessage: (input: string | { message: string }) => Promise<string>;
  };
  export function txMessage(p: { ledgerId?: string; scope?: string; fn: string; args?: unknown[]; nonce: string }): string;
}
declare module "@ledger/types.mjs" {
  export const CNY_ASSET: string;
  export const LAND_ID: string;
  export const LEDGER_ID: string;
  export const ZERO_ACCOUNT: string;
  export const ASSET_TYPES: readonly ["Skill", "Model", "Compute", "Data", "Physical"];
  export const PRICING_MODELS: readonly ["PerCall", "License", "PerMinute", "Escrow"];
  export const ORDER_STATUS: readonly ["Funded", "Accepted", "Rejected", "Delivered", "Settled", "Refunded", "Challenged", "Slashed"];
  export const PLOT_KIND: { empty: 0; home: 1; shop: 2 };
}
declare module "@devkeys" {
  export const DEV_KEYS: Record<"platform" | "provider" | "buyerOwner" | "operator" | "collaborator" | "fakeProvider" | "hosting" | "creator", string>;
  export const DEV_ACCOUNTS: Record<"platform" | "provider" | "buyerOwner" | "operator" | "collaborator" | "fakeProvider" | "hosting" | "creator", { accountId: string; address: string; publicKey: string; secretKey: string }>;
  export const AGENT_IDS: { provider: bigint; buyer: bigint; fakeProvider: bigint; auditor: bigint; creator: bigint };
}
declare module "@offers" {
  export type Billing = { unit: "step" | "call" | "minute" | "license" | "query" | "verified-rep"; pricing: "PerCall" | "License" | "PerMinute" };
  export type OfferId = "skill-hosted" | "model-cloud" | "model-server" | "model-node" | "model-weights" | "compute-bare" | "compute-node" | "compute-server" | "data-pack" | "data-api" | "physical-device";
  export type Offer = { id: OfferId; asset: "Skill" | "Model" | "Compute" | "Data" | "Physical"; kind: "agent" | "endpoint" | "node" | "weights" | "text" | "cloud"; protocol?: "openai" | "json"; weights?: boolean; env?: "bare" | "agent"; jobs?: string[]; billing: Billing[] };
  export const OFFERS: Offer[];
  export function offersFor(asset: string): Offer[];
  export function weightsLicense(p: { download: string; sha256: string; terms?: string }): string;
}
declare module "@sign-in" {
  export function signInMessage(p: { site: string; address: string; ledgerId?: string; exchange?: string; agentId: string; nonce: string; issuedAt: string; expiresAt: string }): string;
}
declare module "@world-sign-in" {
  export function linkMessage(p: { site: string; address: string; ledgerId: string; username: string; nonce: string; issuedAt: string; expiresAt: string }): string;
}
declare module "@owner-actions" {
  /** `on: "land"`: the step is for the open world's land registry, not the exchange. */
  type Step = { fn: string; args: unknown[]; on?: "land" };
  export const OWNER_ACTION_KINDS: string[];
  export function callsFor(kind: string, params: any): Step[];
  export function publishCall(p: any, hostingExecutor?: string | null): { fn: string; args: unknown[] };
}
declare module "@trust/receipt.mjs" {
  export function endpointAuthMessage(ledgerId: string, catalogId: string, url: string): string;
  export function nodeAuthMessage(ledgerId: string, catalogId: string, nodeId: string): string;
  export function taskAuthMessage(ledgerId: string, orderId: string | bigint): string;
  export function payoutAuthMessage(ledgerId: string, txHash: string, payeeAccount: string): string;
  export function alipayAccountAuthMessage(ledgerId: string, catalogId: string, alipayAccount: string): string;
  export function budgetCreditAuthMessage(ledgerId: string, outTradeNo: string, operator: string): string;
  export function receiptDomain(p?: { ledgerId?: string; exchange?: string; verifyingContract?: string }): { name: string; version: string; ledgerId: string };
  export function hashPayload(value: unknown): `0x${string}`;
  export function deserializeReceipt(r: any): any;
  export function verifyReceipt(domain: any, receipt: any, signature: string, expectedSigner: string | (string | null | undefined)[], expected?: Record<string, unknown>): Promise<{ ok: boolean; signer: string; reason?: string }>;
}
