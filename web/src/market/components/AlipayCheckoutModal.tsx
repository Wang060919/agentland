// Alipay Checkout Modal: QR SVG (pure TS), 1.5s live status polling, PC checkout URL,
// AI Pay 402 link badge, and one-click Sandbox Mock Confirm when gateway mode === "mock".
import { useEffect, useMemo, useRef, useState } from "react";
import {
  clearPendingCheckout,
  confirmAlipaySandboxMock,
  createAlipayCheckout,
  encodeQrMatrix,
  fetchAlipayStatus,
  loadPendingCheckout,
  qrSvgPath,
  savePendingCheckout,
  type AlipayCheckoutRequest,
  type AlipayCheckoutResponse,
  type AlipayMode,
  type AlipayTradeStatus,
} from "../../shell/lib/alipay";
import { tr } from "../../shell/lib/i18n";
import { Button, Notice } from "../../shell/components/ui";

export type AlipayCheckoutModalProps = {
  open: boolean;
  onClose: () => void;
  initialCheckout?: Partial<AlipayCheckoutResponse> | null;
  request?: AlipayCheckoutRequest | null;
  title?: string;
  subtitle?: string;
  onPaid: (status: AlipayTradeStatus) => void | Promise<void>;
};

const MODE_LABEL: Record<AlipayMode, [string, string]> = {
  mock: ["本地演示模式", "Local Demo Mode"],
  sandbox: ["支付宝开放平台沙箱", "Alipay Sandbox"],
  aipay: ["支付宝 Agent Pay 402", "Alipay Agent Pay 402"],
  dual: ["支付宝 Agent Pay · 双通道", "Alipay Agent Pay · Dual"],
};

const isPaidStatus = (s?: string) => s === "PAID" || s === "TRADE_SUCCESS" || s === "TRADE_FINISHED";

export function AlipayCheckoutModal({
  open,
  onClose,
  initialCheckout,
  request,
  title,
  subtitle,
  onPaid,
}: AlipayCheckoutModalProps) {
  const [checkout, setCheckout] = useState<Partial<AlipayCheckoutResponse> | null>(initialCheckout ?? null);
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paidStatus, setPaidStatus] = useState<AlipayTradeStatus | null>(null);
  const [failedPaidStatus, setFailedPaidStatus] = useState<AlipayTradeStatus | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const paidFired = useRef(false);

  // Trigger onPaid once when paid
  const markPaid = async (status: AlipayTradeStatus) => {
    if (paidFired.current) return;
    paidFired.current = true;
    setFailedPaidStatus(null);
    setError(null);
    try {
      await onPaid(status);
      if (request) clearPendingCheckout(request);
      setPaidStatus(status);
    } catch (e: any) {
      paidFired.current = false;
      setFailedPaidStatus(status);
      setError(e?.message || String(e));
    }
  };

  // Sync, resume pending, or create checkout whenever the modal opens
  useEffect(() => {
    if (!open) {
      paidFired.current = false;
      setPaidStatus(null);
      setFailedPaidStatus(null);
      setError(null);
      return;
    }
    if (initialCheckout?.outTradeNo) {
      setCheckout(initialCheckout);
      setError(null);
      return;
    }
    if (!request) return;
    let alive = true;
    setLoading(true);
    setError(null);

    const cached = loadPendingCheckout(request);
    if (cached?.outTradeNo) {
      setCheckout(cached);
      fetchAlipayStatus(cached.outTradeNo)
        .then(async s => {
          if (!alive) return;
          if (isPaidStatus(s.status)) {
            await markPaid(s);
          } else if (s.status === "CLOSED" || s.status === "REFUNDED") {
            clearPendingCheckout(request);
            const fresh = await createAlipayCheckout(request);
            if (alive) {
              savePendingCheckout(request, fresh);
              setCheckout(fresh);
            }
          }
        })
        .catch(() => {
          /* keep cached unpaid order visible while offline */
        })
        .finally(() => { if (alive) setLoading(false); });
      return () => { alive = false; };
    }

    setCheckout(null);
    createAlipayCheckout(request)
      .then(res => {
        if (!alive) return;
        savePendingCheckout(request, res);
        setCheckout(res);
      })
      .catch((e: Error) => { if (alive) setError(e.message); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [open, initialCheckout?.outTradeNo, request?.kind, request?.amountFen, request?.subject]);

  // Poll /payments/alipay/status/:outTradeNo every 1.5s while open & unpaid
  useEffect(() => {
    const outTradeNo = checkout?.outTradeNo;
    if (!open || !outTradeNo || paidStatus || failedPaidStatus || paidFired.current) return;
    let alive = true;
    const poll = async () => {
      try {
        const s = await fetchAlipayStatus(outTradeNo);
        if (!alive) return;
        if (isPaidStatus(s.status)) {
          await markPaid(s);
        }
      } catch {
        /* keep polling quietly while user pays */
      }
    };
    const timer = window.setInterval(poll, 1500);
    return () => { alive = false; window.clearInterval(timer); };
  }, [open, checkout?.outTradeNo, paidStatus, failedPaidStatus]);

  useEffect(() => {
    if (!open) return;
    const onEsc = (e: KeyboardEvent) => { if (e.key === "Escape" && !confirming) onClose(); };
    document.addEventListener("keydown", onEsc);
    return () => document.removeEventListener("keydown", onEsc);
  }, [open, confirming, onClose]);

  const qrContent = checkout?.qrCode || checkout?.checkoutUrl || checkout?.amtPaymentLink || (checkout?.mode === "mock" ? checkout?.outTradeNo : "") || "";
  const qr = useMemo(() => {
    if (!qrContent) return null;
    const matrix = encodeQrMatrix(qrContent);
    return matrix ? qrSvgPath(matrix, 2) : null;
  }, [qrContent]);
  const fallbackWebUrl = checkout?.checkoutUrl || (/^https?:\/\//i.test(qrContent) ? qrContent : "");
  const fallbackDisplayUrl = checkout?.checkoutUrl || qrContent;

  if (!open) return null;

  const amountYuan = checkout?.displayAmount
    || (checkout?.amountYuan ? `¥${checkout.amountYuan}` : null)
    || (checkout?.amountFen != null ? `¥${(checkout.amountFen / 100).toFixed(2)}` : request ? `¥${(request.amountFen / 100).toFixed(2)}` : "—");
  const mode: AlipayMode = checkout?.mode ?? "mock";
  const modePair = MODE_LABEL[mode] ?? MODE_LABEL.mock;

  async function refreshNow() {
    if (!checkout?.outTradeNo || checking) return;
    setChecking(true);
    setError(null);
    try {
      const s = await fetchAlipayStatus(checkout.outTradeNo);
      if (isPaidStatus(s.status)) {
        await markPaid(s);
      } else {
        setError(tr(`当前状态：${s.status || "等待支付"}，请在完成付款后再刷新。`, `Current status: ${s.status || "WAITING"}. Complete payment and refresh again.`));
      }
    } catch (e: any) {
      setError(e.message);
    } finally {
      setChecking(false);
    }
  }

  async function createNewOrder() {
    if (!request || loading || confirming) return;
    clearPendingCheckout(request);
    paidFired.current = false;
    setFailedPaidStatus(null);
    setLoading(true);
    setError(null);
    setCheckout(null);
    try {
      const fresh = await createAlipayCheckout(request);
      savePendingCheckout(request, fresh);
      setCheckout(fresh);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  async function mockConfirm() {
    if (!checkout?.outTradeNo || confirming) return;
    setConfirming(true);
    setError(null);
    try {
      const res = await confirmAlipaySandboxMock(checkout.outTradeNo);
      const s = await fetchAlipayStatus(checkout.outTradeNo).catch(() => ({
        outTradeNo: checkout.outTradeNo!,
        tradeNo: res.tradeNo,
        status: "PAID",
        paidFen: res.paidFen ?? checkout.amountFen ?? 0,
      }));
      await markPaid({ ...s, status: "PAID" });
    } catch (e: any) {
      setError(e.message);
    } finally {
      setConfirming(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-[90] grid place-items-center overflow-y-auto bg-ink/55 p-4"
      onPointerDown={e => { if (e.target === e.currentTarget && !confirming) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title || tr("支付宝担保收银台", "Alipay Escrow Checkout")}
        className="w-[460px] max-w-full overflow-hidden rounded-2xl border-2 border-ink bg-card shadow-[6px_6px_0_rgba(28,25,17,0.85)]"
      >
        {/* Top Alipay Accent Header */}
        <div className="flex items-start justify-between gap-3 border-b-2 border-ink bg-[var(--color-alipay)] px-5 py-3.5 text-white">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded bg-white/15 px-2 py-0.5 text-[11px] font-bold tracking-wide">
                {tr("支 · 支付宝担保交易", "Alipay Escrow")}
              </span>
              <span className="rounded bg-black/20 px-2 py-0.5 text-[11px] font-semibold">
                {tr(modePair[0], modePair[1])}
              </span>
            </div>
            <h2 className="mt-1.5 truncate text-[17px] font-bold leading-snug">
              {title || tr("支付宝扫码 / 收银台付款", "Alipay Scan / Checkout")}
            </h2>
            {subtitle && <p className="mt-0.5 truncate text-[12px] text-white/85">{subtitle}</p>}
          </div>
          <button
            type="button"
            disabled={confirming}
            onClick={onClose}
            aria-label={tr("关闭", "Close")}
            className="grid size-8 shrink-0 place-items-center rounded-md border border-white/30 text-[16px] font-bold text-white hover:bg-white/15 disabled:opacity-50"
          >
            ×
          </button>
        </div>

        <div className="space-y-4 p-5">
          {/* Amount & Merchant Trade No */}
          <div className="flex items-baseline justify-between gap-4 rounded-xl border border-line bg-paper px-4 py-3">
            <div>
              <div className="text-[11.5px] font-semibold text-mute">{tr("应付金额（人民币）", "Amount due (RMB)")}</div>
              <div className="num mt-0.5 text-[28px] font-extrabold leading-none text-ink">{amountYuan}</div>
            </div>
            {checkout?.outTradeNo && (
              <div className="min-w-0 text-right">
                <div className="text-[11px] text-mute">{tr("商户订单号", "Merchant order no.")}</div>
                <div className="num mt-0.5 max-w-[190px] truncate text-[12px] font-semibold text-ink-2" title={checkout.outTradeNo}>
                  {checkout.outTradeNo}
                </div>
              </div>
            )}
          </div>

          {loading && (
            <div className="grid place-items-center rounded-xl border border-dashed border-line bg-paper py-10 text-[13px] text-mute">
              {tr("正在生成支付宝担保订单…", "Creating Alipay escrow order…")}
            </div>
          )}

          {!loading && paidStatus && (
            <div className="space-y-3 rounded-xl border-2 border-ok bg-ok/10 p-4 text-center">
              <div className="stamp-big text-ok">{tr("已支付", "PAID")}</div>
              <p className="text-[13.5px] font-semibold text-ink">
                {tr("资金已进入支付宝担保托管，正在推进交付…", "Funds are locked in Alipay escrow. Continuing delivery…")}
              </p>
              {paidStatus.tradeNo && (
                <div className="num text-[12px] text-ink-2">
                  {tr("支付宝交易号：", "Alipay Trade No.: ")}{paidStatus.tradeNo}
                </div>
              )}
              <Button tone="ink" className="w-full" onClick={onClose}>
                {tr("完成并继续", "Done & Continue")}
              </Button>
            </div>
          )}

          {!loading && !paidStatus && checkout && (
            <>
              {/* QR Code Card or Long-URL Checkout Fallback */}
              <div className="flex flex-col items-center rounded-xl border border-line bg-paper p-4">
                {qr ? (
                  <>
                    <div className="rounded-xl border-2 border-ink bg-white p-3 shadow-sm">
                      <svg
                        viewBox={`0 0 ${qr.size} ${qr.size}`}
                        className="size-[176px] shape-rendering-crispEdges"
                        role="img"
                        aria-label={tr("支付宝收款二维码", "Alipay payment QR code")}
                      >
                        <rect width={qr.size} height={qr.size} fill="#ffffff" />
                        <path d={qr.d} fill="#1c1911" />
                      </svg>
                    </div>
                    <div className="mt-2.5 flex items-center gap-2 text-[12px] font-semibold text-ink-2">
                      <span className="size-2 animate-pulse rounded-full bg-[var(--color-alipay)]" />
                      {tr("等待支付（每 1.5 秒自动轮询状态）", "Waiting for payment (polling status every 1.5s)")}
                    </div>
                    <p className="mt-1 text-center text-[11.5px] text-mute">
                      {mode === "sandbox"
                        ? tr("请使用支付宝沙箱 App 扫码，或点击下方按钮在网页收银台完成付款。", "Scan with the Alipay Sandbox App, or open checkout below.")
                        : mode === "mock"
                          ? tr("演示模式可扫码预览，或点击下方按钮一键模拟确认付款。", "Preview the QR code or click below to simulate payment confirmation.")
                          : tr("请使用支付宝 App 扫码，或点击下方按钮打开支付宝收银台完成付款。", "Scan with the Alipay App, or open Alipay checkout below.")}
                    </p>
                  </>
                ) : !qrContent ? (
                  <div className="w-full space-y-2 text-center">
                    <p className="text-[12.5px] font-semibold text-seal-deep">
                      {tr("未获取到有效的支付宝收银台二维码或支付链接，请刷新状态或检查网关配置。", "No valid Alipay QR code or checkout URL was returned; retry or check gateway Alipay settings.")}
                    </p>
                  </div>
                ) : (
                  <div className="w-full space-y-2.5 text-center">
                    <div className="flex items-center justify-center gap-2 text-[12px] font-semibold text-ink-2">
                      <span className="size-2 animate-pulse rounded-full bg-[var(--color-alipay)]" />
                      {tr("等待网页收银台支付（每 1.5 秒自动轮询）", "Waiting for checkout payment (polling every 1.5s)")}
                    </div>
                    <p className="text-[12px] leading-relaxed text-mute">
                      {tr(
                        "签名支付链接较长，已超过标准二维码容量；请直接点击下方按钮打开完整支付宝收银台，或复制完整链接付款。",
                        "Signed checkout URL exceeds QR capacity; open the full Alipay checkout page below or copy the intact URL.",
                      )}
                    </p>
                    {fallbackWebUrl && (
                      <a
                        href={fallbackWebUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="flex w-full items-center justify-center gap-2 rounded-lg border-2 border-ink bg-[var(--color-alipay)] px-4 py-2.5 text-[14px] font-bold text-white shadow-[3px_3px_0_rgba(28,25,17,0.85)] transition hover:opacity-95"
                      >
                        {tr("打开支付宝网页收银台", "Open Alipay Checkout")} ↗
                      </a>
                    )}
                    {fallbackDisplayUrl && (
                      <div className="rounded-lg border border-line bg-card p-2.5 text-left">
                        <div className="mb-1 flex items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-mute">{tr("完整支付链接", "Full checkout URL")}</span>
                          <button
                            type="button"
                            className="text-[11px] font-semibold text-[var(--color-alipay)] underline underline-offset-2"
                            onClick={() => {
                              navigator.clipboard?.writeText(fallbackDisplayUrl);
                              setCopiedUrl(true);
                              window.setTimeout(() => setCopiedUrl(false), 1400);
                            }}
                          >
                            {copiedUrl ? tr("已复制", "Copied") : tr("复制链接", "Copy URL")}
                          </button>
                        </div>
                        <div className="num max-h-16 select-all overflow-y-auto break-all text-[11px] leading-snug text-ink-2">
                          {fallbackDisplayUrl}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* AI Pay 402 Link Badge */}
              {checkout.amtPaymentLink && (
                <div className="rounded-xl border border-[var(--color-alipay)]/40 bg-[var(--color-alipay)]/5 px-3.5 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[11.5px] font-bold text-[var(--color-alipay)]">
                      <span>⚡</span>{tr("AI Pay 402 机器支付链接", "AI Pay 402 Machine Link")}
                    </span>
                    <button
                      type="button"
                      className="text-[11.5px] font-semibold text-[var(--color-alipay)] underline underline-offset-2"
                      onClick={() => {
                        navigator.clipboard?.writeText(checkout.amtPaymentLink!);
                        setCopiedLink(true);
                        window.setTimeout(() => setCopiedLink(false), 1400);
                      }}
                    >
                      {copiedLink ? tr("已复制", "Copied") : tr("复制链接", "Copy link")}
                    </button>
                  </div>
                  <div className="num mt-1 truncate text-[11px] text-ink-2" title={checkout.amtPaymentLink}>
                    {checkout.amtPaymentLink}
                  </div>
                </div>
              )}

              {/* Action Buttons */}
              <div className="space-y-2">
                {mode === "mock" && (
                  <button
                    type="button"
                    disabled={confirming}
                    onClick={mockConfirm}
                    className="flex w-full items-center justify-center gap-2 rounded-lg border-2 border-ink bg-[var(--color-alipay)] px-4 py-2.5 text-[14px] font-bold text-white shadow-[3px_3px_0_rgba(28,25,17,0.85)] transition hover:opacity-95 active:translate-x-[1px] active:translate-y-[1px] active:shadow-none disabled:opacity-50"
                  >
                    {confirming && <span className="size-2 animate-pulse rounded-full bg-current" />}
                    {confirming ? tr("正在模拟支付回调…", "Confirming demo payment…") : tr("演示模式模拟确认付款", "Demo Mock Confirm")}
                  </button>
                )}

                <div className="flex flex-wrap gap-2">
                  {qr && checkout.checkoutUrl && (
                    <a
                      href={checkout.checkoutUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-[var(--color-alipay)] bg-card px-3 py-2 text-[13px] font-semibold text-[var(--color-alipay)] hover:bg-[var(--color-alipay)]/5"
                    >
                      {tr("打开支付宝网页收银台 ↗", "Open Alipay Checkout ↗")}
                    </a>
                  )}
                  <Button tone="ghost" busy={checking} onClick={refreshNow} className="flex-1">
                    {tr("刷新支付状态", "Refresh status")}
                  </Button>
                  {request && !failedPaidStatus && !paidStatus && (
                    <Button tone="ghost" disabled={confirming} onClick={createNewOrder} className="flex-1">
                      {tr("重新生成订单", "New Order")}
                    </Button>
                  )}
                </div>
              </div>
            </>
          )}

          {error && <Notice tone="error">{error}</Notice>}

          {failedPaidStatus && !paidStatus && (
            <Button
              tone="ink"
              className="w-full"
              disabled={checking || confirming}
              onClick={() => markPaid(failedPaidStatus)}
            >
              {tr("重试同步入账（使用已付款订单）", "Retry sync with paid order")}
            </Button>
          )}

          <p className="border-t border-dashed border-line pt-2.5 text-[11.5px] leading-relaxed text-mute">
            {tr(
              "支付宝担保交易保护：付款先进入担保托管并按四项回执验真，实收按 90/5/5 计入清分台账（企业版直付通支持自动分账）；按量未用完部分支持收银台原路退款（AI Pay 协议单由商户后台处理）。",
              "Alipay Escrow Protection: funds stay in escrow until all 4 delivery receipt checks pass, settling 90/5/5 in the ledger (enterprise split auto-routed when enabled). Unused metered units support cashier refunds (AI Pay orders handled in merchant console).",
            )}
          </p>
        </div>
      </div>
    </div>
  );
}
