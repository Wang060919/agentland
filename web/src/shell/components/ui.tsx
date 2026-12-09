import { useState, type ReactNode } from "react";
import { addressUrl, txUrl } from "../lib/config";
import { assetLabel, statusLabel, formatAmount, short, type OrderStatus } from "../lib/ledger";
import { tr } from "../lib/i18n";

export const ASSET_COLOR: Record<string, string> = {
  Skill: "var(--color-skill)",
  Model: "var(--color-model)",
  Compute: "var(--color-compute)",
  Data: "var(--color-data)",
  Physical: "var(--color-physical)",
};

export function AssetChip({ type }: { type?: string }) {
  if (!type) return null;
  return (
    <span className="inline-flex items-center gap-1.5 text-[12px] text-ink-2">
      <span className="size-2 rounded-full" style={{ background: ASSET_COLOR[type] }} />
      {assetLabel(type)}
    </span>
  );
}

export function Hash({ value, kind = "hash", head = 6, tail = 4 }: { value?: string; kind?: "hash" | "tx" | "address"; head?: number; tail?: number }) {
  const [copied, setCopied] = useState(false);
  if (!value) return <span className="text-mute">—</span>;
  const link = kind === "tx" ? txUrl(value) : kind === "address" ? addressUrl(value) : "";
  const text = <span className="num">{short(value, head, tail)}</span>;
  return (
    <span className="inline-flex items-center gap-1 text-[12.5px]" title={value}>
      {link ? <a href={link} target="_blank" rel="noreferrer" className="underline decoration-dotted underline-offset-2 hover:text-seal">{text}</a> : text}
      <button
        type="button"
        aria-label={tr("复制", "Copy")}
        className="text-mute hover:text-ink text-[11px]"
        onClick={() => { navigator.clipboard?.writeText(value); setCopied(true); setTimeout(() => setCopied(false), 1200); }}
      >
        {copied ? tr("已复制", "Copied") : tr("复制", "Copy")}
      </button>
    </span>
  );
}

export function Amount({ value, asset, className = "" }: { value?: bigint | string; asset?: string; className?: string }) {
  return <span className={`num ${className}`}>{formatAmount(value as any, asset)}</span>;
}

/** Small verification seal. tone: seal (verified), mute (absent), danger. */
export function Seal({ children, tone = "seal", title }: { children: ReactNode; tone?: "seal" | "mute" | "ok" | "danger" | "wait"; title?: string }) {
  const color = { seal: "var(--color-seal)", mute: "var(--color-mute)", ok: "var(--color-ok)", danger: "var(--color-seal-deep)", wait: "var(--color-wait)" }[tone];
  return <span className="stamp" style={{ color, opacity: tone === "mute" ? 0.55 : 1 }} title={title}>{children}</span>;
}

const STATUS_TONE: Record<OrderStatus, "ok" | "wait" | "danger" | "mute" | "seal"> = {
  Funded: "wait", Accepted: "wait", Delivered: "wait", Challenged: "danger",
  Settled: "ok", Refunded: "mute", Rejected: "mute", Slashed: "danger",
};
export function StatusSeal({ status }: { status: OrderStatus }) {
  return <Seal tone={STATUS_TONE[status]}>{statusLabel(status)}</Seal>;
}

export function Button({ children, onClick, tone = "ink", disabled, busy, type = "button", className = "" }: {
  children: ReactNode; onClick?: () => void; tone?: "ink" | "seal" | "ghost" | "danger"; disabled?: boolean; busy?: boolean; type?: "button" | "submit"; className?: string;
}) {
  const styles = {
    ink: "bg-ink text-card hover:bg-ink-2",
    seal: "bg-seal text-card hover:bg-seal-deep",
    danger: "border border-seal-deep text-seal-deep hover:bg-seal-deep hover:text-card",
    ghost: "border border-line text-ink hover:border-ink",
  }[tone];
  return (
    <button type={type} onClick={onClick} disabled={disabled || busy} className={`inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md px-3.5 py-2 text-[13.5px] font-semibold transition disabled:opacity-45 disabled:cursor-not-allowed ${styles} ${className}`}>
      {busy && <span className="size-2 rounded-full bg-current animate-pulse" />}
      {children}
    </button>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <div className={`rounded-xl border border-line bg-card ${className}`}>{children}</div>;
}

export function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="mb-3 flex items-end justify-between gap-4">
      <h2 className="text-[15px] font-semibold tracking-wide">{children}</h2>
      {aside}
    </div>
  );
}

export function Notice({ tone = "info", onClose, children }: { tone?: "info" | "error" | "ok"; onClose?: () => void; children: ReactNode }) {
  const cls = { info: "border-line bg-rule/60 text-ink-2", error: "border-seal-deep/40 bg-seal/10 text-seal-deep", ok: "border-ok/40 bg-ok/10 text-ok" }[tone];
  if (!onClose) return <div className={`rounded-lg border px-3.5 py-2.5 text-[13px] ${cls}`}>{children}</div>;
  return (
    <div role="status" className={`flex items-start justify-between gap-4 rounded-lg border px-3.5 py-2.5 text-[13px] ${cls}`}>
      <div className="min-w-0 break-words">{children}</div>
      <button type="button" onClick={onClose} className="shrink-0 font-semibold underline underline-offset-2">{tr("知道了", "Dismiss")}</button>
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[12.5px] font-semibold text-ink-2">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11.5px] text-mute">{hint}</span>}
    </label>
  );
}

export const inputCls = "w-full rounded-md border border-line bg-paper px-3 py-2 text-[13.5px] outline-none focus:border-ink";

export function Meter({ label, remaining, total, asset }: { label: string; remaining: bigint; total: bigint; asset?: string }) {
  const pct = total > 0n ? Number((remaining * 1000n) / total) / 10 : 0;
  const tone = pct < 15 ? "var(--color-seal-deep)" : pct < 40 ? "var(--color-wait)" : "var(--color-ok)";
  return (
    <div>
      <div className="mb-1 flex justify-between text-[12.5px]">
        <span className="text-ink-2">{label}</span>
        <span className="num">{formatAmount(remaining, asset)} <span className="text-mute">/ {formatAmount(total, asset, false)}</span></span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-rule">
        <div className="h-full rounded-full transition-all" style={{ width: `${Math.min(100, pct)}%`, background: tone }} />
      </div>
    </div>
  );
}
