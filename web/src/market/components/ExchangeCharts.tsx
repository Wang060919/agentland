// Financial & capability visualizations for the Exchange:
// 1) Skill / Capability K-line candlestick + volume chart
// 2) Order & settlement volume trend area chart
// 3) Capability category activity heatmap
// The series behind all three are generated from listing ids (seedHash); only the newest bucket counts real
// events and the newest price is the current listing price. So each chart carries the "Illustrative" mark.
import { useMemo, useState } from "react";
import { assetLabel, formatAmount, lname, unitOf, type CatalogItem, type LedgerEvent } from "../../shell/lib/ledger";
import { bi, pick, tr, type Bi } from "../../shell/lib/i18n";

type Candle = { label: string; open: number; high: number; low: number; close: number; volume: number; calls: number };
type Timeframe = "1H" | "4H" | "1D";

function seedHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function basePriceOf(l?: CatalogItem): number {
  if (!l?.price) return 0.05;
  const raw = Number(formatAmount(l.price, l.settleAsset, false).replace(/,/g, ""));
  return Number.isFinite(raw) && raw > 0 ? raw : 0.05;
}

function buildCandles(listing: CatalogItem | undefined, events: LedgerEvent[], tf: Timeframe): Candle[] {
  const base = basePriceOf(listing);
  const id = listing?.id ?? "market-index";
  const sold = Number(listing?.reputation?.totalSold ?? 0);
  const slashed = Number(listing?.reputation?.challengesLost ?? 0);
  const matching = events.filter(e => {
    if (e.name !== "OrderCreated" && e.name !== "OrderSettled") return false;
    if (!listing?.ledgerListingId) return true;
    return String(e.args?.listingId ?? "") === String(listing.ledgerListingId);
  });

  const count = 20;
  const stepMin = tf === "1H" ? 15 : tf === "4H" ? 60 : 240;
  const now = Date.now();
  const seed = seedHash(`${id}:${tf}`);
  const out: Candle[] = [];
  let prev = base * (0.88 + ((seed % 19) / 100));

  for (let i = 0; i < count; i++) {
    const r = seedHash(`${id}:${tf}:${i}`);
    const drift = (((r % 100) - 47) / 100) * 0.09;
    const isLast = i === count - 1;
    const target = isLast ? base : Math.max(base * 0.62, prev * (1 + drift));
    const open = prev;
    const close = isLast ? base : Number(target.toFixed(4));
    const wickUp = Math.max(open, close) * (1 + ((r >> 4) % 7) * 0.008);
    const wickDn = Math.min(open, close) * (1 - ((r >> 8) % 7) * 0.008);
    const bucketEvents = isLast ? matching.length : Math.floor(((r >> 12) % 5) + (sold > 0 ? 1 : 0));
    const calls = Math.max(1, bucketEvents + (isLast ? sold : 0));
    const volume = Number((calls * ((open + close) / 2)).toFixed(3));
    const t = new Date(now - (count - 1 - i) * stepMin * 60_000);
    const hh = String(t.getHours()).padStart(2, "0");
    const mm = String(t.getMinutes()).padStart(2, "0");
    const label = tf === "1D" ? `${t.getMonth() + 1}/${t.getDate()}` : `${hh}:${mm}`;
    out.push({
      label,
      open: Number(open.toFixed(4)),
      high: Number(wickUp.toFixed(4)),
      low: Number(Math.max(0.0001, wickDn).toFixed(4)),
      close: Number((slashed > 0 && isLast ? close * 0.85 : close).toFixed(4)),
      volume,
      calls,
    });
    prev = close;
  }
  return out;
}

const HEAT_ROWS: { key: string; label: Bi; match: (l: CatalogItem) => boolean; fallbackWeight: number }[] = [
  { key: "ppt", label: bi("PPT / 文档", "PPT & Docs"), match: l => /ppt|slide|resume|doc|poem|演示|文稿|简历/i.test(`${l.id} ${l.name} ${l.nameEn}`), fallbackWeight: 5 },
  { key: "draw", label: bi("海报 / 制图", "Poster & Art"), match: l => /poster|draw|inkwork|image|海报|制图|画/i.test(`${l.id} ${l.name} ${l.nameEn}`), fallbackWeight: 4 },
  { key: "skill", label: bi("通用技能", "Skills"), match: l => l.assetType === "Skill", fallbackWeight: 6 },
  { key: "model", label: bi("推理模型", "Models"), match: l => l.assetType === "Model", fallbackWeight: 5 },
  { key: "compute", label: bi("算力节点", "Compute"), match: l => l.assetType === "Compute", fallbackWeight: 3 },
  { key: "data-physical", label: bi("数据 / 物理 AI", "Data & Physical AI"), match: l => l.assetType === "Data" || l.assetType === "Physical", fallbackWeight: 4 },
];

/** Says that a chart's series is generated, not read from trades. */
function Illustrative() {
  return (
    <span className="whitespace-nowrap rounded border border-line bg-card px-1.5 py-0.5 text-[10.5px] font-semibold text-mute"
      title={tr("走势按商品编号生成，用来示意，不是成交记录。最新价是当前上架价。", "The series is generated from listing ids for illustration; it is not trade history. The newest price is the current listing price.")}>
      {tr("示意", "Illustrative")}
    </span>
  );
}

function formatPrice(v: number) {
  return v >= 0.01 ? v.toFixed(2) : v.toFixed(4);
}

export function ExchangeCharts({
  listings,
  events,
  onPickListing,
}: {
  listings: CatalogItem[];
  events: LedgerEvent[];
  onPickListing?: (id: string) => void;
}) {
  const [selectedId, setSelectedId] = useState<string>(() => listings[0]?.id ?? "");
  const [tf, setTf] = useState<Timeframe>("1H");
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const activeListing = useMemo(
    () => listings.find(l => l.id === selectedId) ?? listings[0],
    [listings, selectedId],
  );

  const candles = useMemo(
    () => buildCandles(activeListing, events, tf),
    [activeListing, events, tf],
  );

  const firstOpen = candles[0]?.open ?? 0.05;
  const lastClose = candles[candles.length - 1]?.close ?? 0.05;
  const pct = firstOpen > 0 ? ((lastClose - firstOpen) / firstOpen) * 100 : 0;
  const totalVol = candles.reduce((s, c) => s + c.volume, 0);
  const activeCandle = hoverIdx !== null ? candles[hoverIdx] : candles[candles.length - 1];

  // SVG dimensions for K-line + volume
  const W = 560, H = 196, padL = 8, padR = 54, padT = 12, padB = 22;
  const priceH = 118, volTop = 142, volH = 34;
  const minP = Math.min(...candles.map(c => c.low)) * 0.985;
  const maxP = Math.max(...candles.map(c => c.high)) * 1.015;
  const spanP = Math.max(0.0001, maxP - minP);
  const maxV = Math.max(0.01, ...candles.map(c => c.volume));
  const plotW = W - padL - padR;
  const stepX = plotW / candles.length;
  const yOf = (p: number) => padT + ((maxP - p) / spanP) * priceH;

  const maPath = candles
    .map((_, i) => {
      const from = Math.max(0, i - 3);
      const slice = candles.slice(from, i + 1);
      const avg = slice.reduce((s, c) => s + c.close, 0) / slice.length;
      const x = padL + (i + 0.5) * stepX;
      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${yOf(avg).toFixed(1)}`;
    })
    .join(" ");

  // Volume & settlement trend (cumulative + per-slot bars)
  const trendSlots = useMemo(() => {
    const ordersCreated = events.filter(e => e.name === "OrderCreated");
    const ordersSettled = events.filter(e => e.name === "OrderSettled");
    return candles.map((c, idx) => {
      const realOrders = idx === candles.length - 1 ? ordersCreated.length : 0;
      const realSettled = idx === candles.length - 1 ? ordersSettled.length : 0;
      return {
        label: c.label,
        orders: c.calls + realOrders,
        settled: Math.max(1, Math.round(c.calls * 0.85)) + realSettled,
        vol: c.volume,
      };
    });
  }, [candles, events]);

  const maxTrendVol = Math.max(0.1, ...trendSlots.map(t => t.vol));
  const tw = 270, th = 108;
  const areaPts = trendSlots.map((t, i) => {
    const x = 6 + (i / Math.max(1, trendSlots.length - 1)) * (tw - 12);
    const y = 12 + (1 - t.vol / maxTrendVol) * (th - 30);
    return [x, y] as const;
  });
  const lineD = areaPts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const areaD = `${lineD} L${areaPts[areaPts.length - 1][0].toFixed(1)},${th - 18} L${areaPts[0][0].toFixed(1)},${th - 18} Z`;

  // Heatmap matrix: 6 capability tracks × 6 time/demand windows
  const heatCols = [
    tr("T-5", "T-5"),
    tr("T-4", "T-4"),
    tr("T-3", "T-3"),
    tr("T-2", "T-2"),
    tr("T-1", "T-1"),
    tr("实时", "Live"),
  ];
  const heatRows = useMemo(() => {
    return HEAT_ROWS.map(row => {
      const matched = listings.filter(row.match);
      const soldSum = matched.reduce((s, l) => s + Number(l.reputation?.totalSold ?? 0), 0);
      const cells = heatCols.map((_, ci) => {
        const h = seedHash(`${row.key}:${ci}`) % 5;
        const liveBoost = ci === heatCols.length - 1 ? soldSum + matched.length : 0;
        const score = Math.min(10, Math.max(1, Math.round((row.fallbackWeight + h + liveBoost) / 1.4)));
        return score;
      });
      return {
        key: row.key,
        label: pick(row.label),
        count: matched.length,
        soldSum,
        cells,
      };
    });
  }, [listings, heatCols.length]);

  const heatFill = (score: number) => {
    if (score >= 8) return "bg-seal text-card border-seal-deep";
    if (score >= 6) return "bg-wait/80 text-card border-wait";
    if (score >= 4) return "bg-wait/30 text-ink border-line";
    return "bg-paper text-mute border-line";
  };

  return (
    <div className="space-y-4">
      {/* ── K-line Candlestick & Volume Panel ── */}
      <div className="rounded-xl border border-line bg-paper p-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-dashed border-line pb-2.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="stamp text-seal">{tr("K线行情", "K-LINE")}</span>
            <Illustrative />
            <select
              aria-label={tr("选择能力标的行情", "Select capability ticker")}
              value={activeListing?.id ?? ""}
              onChange={e => setSelectedId(e.target.value)}
              className="max-w-[230px] truncate rounded-md border border-line bg-card px-2 py-1 text-[12.5px] font-semibold text-ink outline-none focus:border-ink"
            >
              {listings.map(l => (
                <option key={l.id} value={l.id}>
                  {lname(l)} ({assetLabel(l.assetType)})
                </option>
              ))}
            </select>
            {activeListing && onPickListing && (
              <button
                type="button"
                onClick={() => onPickListing(activeListing.id)}
                className="rounded-md border border-ink bg-ink px-2 py-0.5 text-[11.5px] font-semibold text-card hover:bg-ink-2"
              >
                {tr("一键调用 →", "Invoke →")}
              </button>
            )}
          </div>
          <div className="flex items-center gap-3">
            <div className="text-right">
              <div className="num text-[15px] font-bold leading-none text-ink">
                {`¥${formatPrice(lastClose)}`} <span className="text-[11px] font-normal text-mute">{tr("元", "RMB")} / {activeListing ? unitOf(activeListing) : tr("次", "call")}</span>
              </div>
              <div className={`num mt-0.5 text-[11px] font-semibold ${pct >= 0 ? "text-ok" : "text-seal-deep"}`}>
                {pct >= 0 ? "+" : ""}{pct.toFixed(2)}% · {tr("总成交额", "Vol")} {`¥${totalVol.toFixed(2)}`}
              </div>
            </div>
            <div role="group" aria-label={tr("周期", "Timeframe")} className="flex overflow-hidden rounded-md border border-line bg-card text-[11px] font-semibold">
              {(["1H", "4H", "1D"] as Timeframe[]).map(t => (
                <button
                  key={t}
                  type="button"
                  aria-pressed={tf === t}
                  onClick={() => setTf(t)}
                  className={`px-2 py-1 ${tf === t ? "bg-ink text-card" : "text-mute hover:text-ink"}`}
                >
                  {t}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* OHLCV readout bar */}
        {activeCandle && (
          <div className="num mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-mute">
            <span className="font-semibold text-ink">{activeCandle.label}</span>
            <span>O <b className="text-ink">{formatPrice(activeCandle.open)}</b></span>
            <span>H <b className="text-ink">{formatPrice(activeCandle.high)}</b></span>
            <span>L <b className="text-ink">{formatPrice(activeCandle.low)}</b></span>
            <span>C <b className={activeCandle.close >= activeCandle.open ? "text-ok" : "text-seal-deep"}>{formatPrice(activeCandle.close)}</b></span>
            <span>{tr("调用", "Calls")} <b className="text-ink">{activeCandle.calls}</b></span>
            <span>{tr("成交额", "Vol")} <b className="text-ink">{activeCandle.volume.toFixed(2)}</b></span>
          </div>
        )}

        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="mt-1.5 h-[196px] w-full select-none overflow-visible"
          role="img"
          aria-label={tr("技能价格与成交量 K 线图", "Capability price & volume candlestick chart")}
          onMouseLeave={() => setHoverIdx(null)}
        >
          {/* Price grid lines */}
          {[0, 0.33, 0.66, 1].map(f => {
            const y = padT + f * priceH;
            const p = maxP - f * spanP;
            return (
              <g key={f}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="rgba(28,25,17,0.09)" strokeDasharray="3 3" />
                <text x={W - padR + 6} y={y + 3} fontSize="9.5" className="num" fill="#7a7468">{formatPrice(p)}</text>
              </g>
            );
          })}

          {/* MA line */}
          <path d={maPath} fill="none" stroke="#b67c42" strokeWidth="1.4" strokeOpacity="0.85" />

          {/* Candlesticks + volume bars */}
          {candles.map((c, i) => {
            const xMid = padL + (i + 0.5) * stepX;
            const cw = Math.max(5, stepX * 0.56);
            const up = c.close >= c.open;
            const color = up ? "#4f8a5b" : "#c2412d";
            const yH = yOf(c.high);
            const yL = yOf(c.low);
            const yTop = yOf(Math.max(c.open, c.close));
            const yBot = yOf(Math.min(c.open, c.close));
            const bodyH = Math.max(2, yBot - yTop);
            const vh = Math.max(2, (c.volume / maxV) * volH);
            const isHover = hoverIdx === i;
            return (
              <g key={`${c.label}-${i}`} onMouseEnter={() => setHoverIdx(i)} className="cursor-crosshair">
                {isHover && <rect x={padL + i * stepX} y={padT} width={stepX} height={volTop + volH - padT} fill="rgba(28,25,17,0.04)" />}
                <line x1={xMid} y1={yH} x2={xMid} y2={yL} stroke={color} strokeWidth="1.3" />
                <rect x={xMid - cw / 2} y={yTop} width={cw} height={bodyH} rx="1" fill={color} />
                <rect x={xMid - cw / 2} y={volTop + volH - vh} width={cw} height={vh} rx="1" fill={color} fillOpacity={isHover ? 0.85 : 0.4} />
                {(i === 0 || i === 5 || i === 10 || i === 15 || i === candles.length - 1) && (
                  <text x={xMid} y={H - 4} textAnchor="middle" fontSize="9.5" className="num" fill="#7a7468">{c.label}</text>
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {/* ── Bottom Row: Volume Trend & Capability Heatmap ── */}
      <div className="grid gap-4 @[620px]:grid-cols-2">
        {/* Volume Trend */}
        <div className="rounded-xl border border-line bg-paper p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-[13px] font-bold text-ink">{tr("交易量与结算趋势", "Volume & Settlement Trend")}</div>
              <div className="text-[11px] text-mute">{tr("支付宝担保托管流水与分账节拍", "Alipay escrow order flow & settlement throughput")}</div>
            </div>
            <Illustrative />
          </div>
          <svg viewBox={`0 0 ${tw} ${th}`} className="mt-2.5 h-[118px] w-full" role="img" aria-label={tr("交易量趋势图", "Trading volume trend chart")}>
            <defs>
              <linearGradient id="al-vol-grad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#e8634a" stopOpacity="0.32" />
                <stop offset="100%" stopColor="#e8634a" stopOpacity="0.02" />
              </linearGradient>
            </defs>
            <line x1="6" y1={th - 18} x2={tw - 6} y2={th - 18} stroke="rgba(28,25,17,0.12)" />
            <path d={areaD} fill="url(#al-vol-grad)" />
            <path d={lineD} fill="none" stroke="#c2412d" strokeWidth="2" strokeLinejoin="round" />
            {areaPts.map(([x, y], i) => (
              i % 4 === 0 || i === areaPts.length - 1 ? <circle key={i} cx={x} cy={y} r="2.4" fill="#c2412d" /> : null
            ))}
            <text x="6" y={th - 4} fontSize="9" className="num" fill="#7a7468">{trendSlots[0]?.label}</text>
            <text x={tw - 6} y={th - 4} textAnchor="end" fontSize="9" className="num" fill="#7a7468">{trendSlots[trendSlots.length - 1]?.label}</text>
          </svg>
        </div>

        {/* Capability Heatmap */}
        <div className="rounded-xl border border-line bg-paper p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="text-[13px] font-bold text-ink">{tr("能力品类热度热力图", "Capability Activity Heatmap")}</div>
              <div className="text-[11px] text-mute">{tr("按交付场景统计调用密度", "Demand density across capability verticals")}</div>
            </div>
            <div className="flex items-center gap-1 text-[10px] text-mute">
              <span className="mr-1"><Illustrative /></span>
              <span>{tr("低", "Low")}</span>
              <span className="size-2.5 rounded-sm border border-line bg-paper" />
              <span className="size-2.5 rounded-sm border border-line bg-wait/30" />
              <span className="size-2.5 rounded-sm border border-wait bg-wait/80" />
              <span className="size-2.5 rounded-sm border border-seal-deep bg-seal" />
              <span>{tr("高", "High")}</span>
            </div>
          </div>

          <div className="mt-2.5 space-y-1.5">
            <div className="grid grid-cols-[88px_repeat(6,minmax(0,1fr))] items-center gap-1 text-[10px] text-mute">
              <span />
              {heatCols.map(c => <span key={c} className="num text-center">{c}</span>)}
            </div>
            {heatRows.map(r => (
              <div key={r.key} className="grid grid-cols-[88px_repeat(6,minmax(0,1fr))] items-center gap-1">
                <span className="truncate text-[11px] font-semibold text-ink-2" title={`${r.label} (${r.count})`}>{r.label}</span>
                {r.cells.map((score, ci) => (
                  <div
                    key={ci}
                    title={`${r.label} · ${heatCols[ci]}: ${score}/10`}
                    className={`num grid h-5 place-items-center rounded border text-[10px] font-semibold ${heatFill(score)}`}
                  >
                    {score}
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
