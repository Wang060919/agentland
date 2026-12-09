// The market: listings on the left, the selected one on the right. The list keeps its filter, its search
// and its scroll position while you look through listings.
import { useDeferredValue, useState } from "react";
import { ASSET_TYPES, CNY_ASSET, assetLabel, formatAmount, lname, unitOf, type CatalogItem } from "../../shell/lib/ledger";
import { loadCatalog, marketStats } from "../../shell/lib/data";
import { DEMO_ASSET, demoListings, useLedgerEvents, useDemo } from "../../shell/lib/demo";
import { usePoll } from "../../shell/lib/hooks";
import { GATEWAY_URL } from "../../shell/lib/config";
import { tr } from "../../shell/lib/i18n";
import { useBusyPurchases } from "../lib/purchases";
import { Empty, Page, Pane, Panes } from "../../shell/components/shell";
import { ASSET_COLOR, Amount, Notice, inputCls } from "../../shell/components/ui";
import { ExchangeCharts } from "../components/ExchangeCharts";
import { ListingPicture } from "../components/ListingPicture";
import { ListingDetail, type ListingTab } from "./Listing";

function inFilter(listing: CatalogItem, filter: string) {
  if (filter === "all") return true;
  return listing.assetType === filter;
}

/** The seller's standing in one short line: what matters when scanning a list. */
function Standing({ l }: { l: CatalogItem }) {
  const sold = Number(l.reputation?.totalSold ?? 0), lost = Number(l.reputation?.challengesLost ?? 0);
  if (lost > 0) return <span className="font-semibold text-seal-deep">{tr(`被抓过作假 ${lost} 次`, `Caught cheating ${lost}×`)}</span>;
  if (sold > 0) return <span className="text-ok">{tr(`信誉 ${(l.reputation!.qualityScoreBps) / 100}%`, `${(l.reputation!.qualityScoreBps) / 100}% reputation`)}</span>;
  return <span>{tr("暂无成交", "No sales yet")}</span>;
}

export function MarketPage({ id, tab }: { id?: string; tab: ListingTab }) {
  const [filter, setFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const needle = useDeferredValue(query.trim().toLowerCase());
  const [demo, setDemo] = useDemo();
  const catalog = usePoll(loadCatalog, [], 8000);
  const events = useLedgerEvents(5000);
  const buying = useBusyPurchases();
  const stats = events.data ? marketStats(events.data) : null;
  const source = (demo ? demoListings() : catalog.data?.listings ?? []).filter(l => l.ledgerListingId && l.active !== false);
  const items = source.filter(l => inFilter(l, filter)
    && (!needle || [l.name, l.nameEn, l.description, l.descriptionEn].some(t => t?.toLowerCase().includes(needle))));
  const settleAsset = (demo ? (demoListings()[0]?.settleAsset ?? DEMO_ASSET) : catalog.data?.listings.find(l => l.settleAsset)?.settleAsset) ?? CNY_ASSET;
  const numbers: [string, string, boolean?][] = [
    [tr("在售", "Listings"), demo || catalog.data ? String(source.length) : "—"],
    [tr("订单", "Orders"), stats ? String(stats.orders) : "—"],
    [tr("已结算 RMB", "Settled, RMB"), stats ? `¥${formatAmount(stats.volume, settleAsset, false)}` : "—"],
    [tr("抓到作假", "Fraud caught"), stats ? String(stats.caught) : "—", true],
  ];

  return (
    <Page
      title={tr("交易所", "Exchange")}
      actions={
        <dl className="flex flex-wrap items-baseline justify-end gap-x-5 gap-y-1">
          {numbers.map(([label, value, accent]) => (
            <div key={label} className="flex items-baseline gap-1.5 whitespace-nowrap">
              <dt className="text-[12px] text-mute">{label}</dt>
              <dd className={`num text-[15px] font-semibold ${accent ? "text-seal-deep" : ""}`}>{value}</dd>
            </div>
          ))}
        </dl>
      }>
      <Panes cols="minmax(310px, 410px) minmax(0, 1fr)" className={id ? "has-selection" : "no-selection"}>
        <section className="pane pane-fill master flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-card">
          <div className="shrink-0 space-y-2.5 border-b border-line p-3">
            <input id="market-search" type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder={tr("搜索能力名称或关键词", "Search capability or keyword")} aria-label={tr("搜索商品", "Search listings")} className={`${inputCls} py-1.5 text-[13px]`} />
            <div className="flex flex-wrap gap-0.5" role="group" aria-label={tr("按品类筛选", "Filter by category")}>
              {["all", ...ASSET_TYPES].map(t => (
                <button key={t} type="button" aria-pressed={filter === t} onClick={() => setFilter(t)} className={`inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-1 text-[12px] ${filter === t ? "bg-ink text-card" : "text-ink-2 hover:bg-rule"}`}>
                  {t !== "all" && <span className="size-1.5 rounded-full" style={{ background: ASSET_COLOR[t] }} />}
                  {t === "all" ? tr("全部", "All") : assetLabel(t)}
                </button>
              ))}
            </div>
            {demo && (
              <Notice>
                {tr("这是录好的货架和账，不是当前实时通道的交易。", "This is a recording, not live trades on the current rail.")}{" "}
                <button type="button" className="font-semibold text-seal underline underline-offset-2" onClick={() => setDemo(false)}>{tr("回到实时通道", "Back to live rail")}</button>
              </Notice>
            )}
            {!demo && catalog.error && (
              <Notice tone="error">
                {tr(`连不上网关（${GATEWAY_URL}）。本地开发请先在仓库根目录运行 `, `Cannot reach the gateway (${GATEWAY_URL}). For local development, run `)}
                <code className="num">npm run local</code>{tr("。", " in the repo root.")}{" "}
                <button type="button" className="font-semibold underline underline-offset-2" onClick={() => setDemo(true)}>{tr("改看录好的货架", "Show the recording")}</button>
              </Notice>
            )}
          </div>
          <div className="pane-body min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {!demo && catalog.loading && !catalog.data && <Empty>{tr("读取商品目录…", "Loading catalog…")}</Empty>}
            {items.map(l => {
              const on = l.id === id;
              const sold = Number(l.reputation?.totalSold ?? 0);
              return (
                <div key={l.id} className={`ledger-row flex items-center gap-2.5 px-3.5 py-2.5 ${on ? "bg-rule/80" : ""}`}>
                  <ListingPicture l={l} size="sm" />
                  <a href={`#/listing/${encodeURIComponent(l.id)}`} aria-current={on ? "true" : undefined} className="min-w-0 flex-1">
                    <span className="flex items-baseline justify-between gap-2">
                      <span className="min-w-0 truncate text-[13.5px] font-semibold text-ink">{lname(l)}</span>
                      <span className="shrink-0 whitespace-nowrap text-[12px]"><Amount value={l.price} asset={l.settleAsset} className="font-semibold" /><span className="text-mute"> / {unitOf(l)}</span></span>
                    </span>
                    <span className="mt-1 flex flex-wrap items-center gap-x-2 text-[11.5px] text-mute">
                      <span>{assetLabel(l.assetType)}</span><span aria-hidden>·</span>
                      <span>{tr(`调用 ${sold}`, `${sold} calls`)}</span><span aria-hidden>·</span>
                      <Standing l={l} />
                      {buying.has(l.id) && <span className="inline-flex items-center gap-1 font-semibold text-wait"><span className="size-1.5 animate-pulse rounded-full bg-current" />{tr("执行中", "Running")}</span>}
                    </span>
                  </a>
                  <a href={`#/listing/${encodeURIComponent(l.id)}/buy`}
                    className="shrink-0 rounded-md border border-ink bg-card px-2 py-1 text-[11.5px] font-semibold text-ink hover:bg-seal hover:border-seal hover:text-card">
                    {tr("调用", "Buy")}
                  </a>
                </div>
              );
            })}
            {(demo || catalog.data) && items.length === 0 && (
              <Empty>{needle ? tr("没有符合的商品，换个词试试", "Nothing matches. Try another word.") : tr("这个品类还没有上架", "Nothing is listed in this category yet")}</Empty>
            )}
          </div>
        </section>

        {id ? <ListingDetail key={id} id={id} tab={tab} initialListing={source.find(l => l.id === id)} /> : (
          <Pane
            title={tr("Exchange 交易看板", "Exchange Market Board")}
            aside={<span className="text-[11.5px] text-mute">{tr("K 线 · 成交量 · 品类热度", "K-Line · Volume · Heatmap")}</span>}
            className="detail"
            bodyClass="@container space-y-4 p-4">
            <ExchangeCharts
              listings={source}
              events={events.data ?? []}
              onPickListing={lid => { window.location.hash = `/listing/${encodeURIComponent(lid)}/buy`; }}
            />
          </Pane>
        )}
      </Panes>
    </Page>
  );
}
