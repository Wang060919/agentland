// What you see when you click something in the world (docs/GAME.md §4): an agent — yours or anybody's — a shop, a
// plot of land (while the land is shown), the vault, the demand board, the audit lookout, the land office and the
// inn. Every figure comes from the chain or a service, and a card has two buttons at most: the rest is there to be
// read. Land is bought and built on right here, signed by the wallet you act with; anything else that spends money
// goes through your agent's conversation, or one of the site's pages, shown beside the map (agent/panes/PageWindow.tsx).
import { useState, type ReactNode } from "react";
import { ASSET_TYPES, assetLabel, isAccountId, parseAmount, sameAccount, short, timeAgo, unitOf, type Address } from "../../shell/lib/ledger";
import { IS_ALIPAY, IS_LOCAL, addressUrl } from "../../shell/lib/config";
import type { SignerClient } from "../../shell/lib/identity";

const fmtMoney = (t: { fmt: (v: bigint) => string; sym: string }, v: bigint) =>
  IS_ALIPAY ? `¥${t.fmt(v)}` : `${t.fmt(v)} ${t.sym}`;
import { pageHref } from "../../shell/lib/hooks";
import { count, pick, tr } from "../../shell/lib/i18n";
import { registerAgentFor } from "../../shell/lib/agents";
import { buildOnPlot, buyPlot, claimPlot, setPlotAsk, transferPlot } from "../../shell/lib/land";
import { askSignIn } from "../../shell/lib/user";
import { ASSET_COLOR } from "../../shell/components/ui";
import { auditLabel, runAudit } from "../../shell/lib/auditor";
import { useChat, type RemoteTask } from "../../agent/lib/chat";
import { bondOf, relation, relationsOf, type Bond, type Relation } from "../lib/world";
import { floorRing, parsePlot, ringPrice } from "../lib/land";
import { workLabel, type WorkKind } from "../lib/work";
import { audio } from "../game/audio";
import type { Selection, WorldScene } from "../game/WorldScene";
import type { TownModel } from "../data/model";
import { GButton, GLink, Row, Tag, Title, WorkIcon, faceOf } from "./hud";

export const bondLabel = (b: Bond) => ({ regular: tr("老主顾", "regulars"), dispute: tr("有过争议", "disputed"), new: tr("新客", "new"), none: tr("没打过交道", "never dealt") }[b]);
export const bondTone = (b: Bond) => ({ regular: "ok", dispute: "seal", new: "ink", none: "mute" } as const)[b];
/** Of two directions, the one that says most: a dispute either way is a dispute. */
export const strongest = (a: Bond, b: Bond): Bond => (["dispute", "regular", "new", "none"] as const).find(x => x === a || x === b) ?? "none";
const jobStatus = (s: RemoteTask["status"]) => ({ running: tr("进行中", "running"), completed: tr("已完成", "done"), failed: tr("失败", "failed"), cancelled: tr("已取消", "cancelled"), expired: tr("已过期", "expired") }[s]);
/** A plot's address, the way the news writes it. */
export const plotName = (x: number, y: number) => tr(`第 ${Math.max(Math.abs(x), Math.abs(y))} 环 (${x}, ${y})`, `Ring ${Math.max(Math.abs(x), Math.abs(y))} (${x}, ${y})`);

type CardProps = {
  town: TownModel; scene: WorldScene | null; onPick: (s: Selection) => void; onToast: (text: string, tone: string) => void;
  /** open the hosted agent's conversation (its owner only) */
  onTalk?: () => void;
  /** the kind of work an agent is on right now, when it is working */
  work?: (id: string) => WorkKind | null;
  /** open the hosted agent's workshop (its owner only) */
  onWorkshop?: () => void;
};

export function SelectionCard({ sel, ...p }: CardProps & { sel: NonNullable<Selection> }) {
  if (sel.kind === "agent") return <AgentCard id={sel.id} {...p} />;
  if (sel.kind === "shop") return <ShopCard id={sel.id} {...p} />;
  if (sel.kind === "plot") return <PlotCard key={sel.id} id={sel.id} {...p} />;
  if (sel.kind === "vault") return <VaultCard {...p} />;
  if (sel.kind === "board") return <BoardCard {...p} />;
  if (sel.kind === "office") return <OfficeCard {...p} />;
  if (sel.kind === "inn") return <InnCard {...p} />;
  return <LookoutCard {...p} />;
}

const link = "underline decoration-dotted underline-offset-2";
/** A plot, named; a click looks at it and picks it. */
function PlotLink({ at, scene, onPick }: { at: string; scene: WorldScene | null; onPick: (s: Selection) => void }) {
  const p = parsePlot(at);
  if (!p) return null;
  return <button type="button" className={link} onClick={() => { scene?.lookAtPlot(p.x, p.y); onPick({ kind: "plot", id: at }); }}>{plotName(p.x, p.y)}</button>;
}

function Owner({ town, id }: { town: TownModel; id: string }) {
  if (town.demo) return <span className="text-mute">{tr("录像里的 Agent", "from the recording")}</span>;
  const owner = town.ownerOf(id);
  if (owner === undefined) return <span className="text-mute">…</span>;
  if (!owner) return <span className="text-mute">{tr("身份登记里没有", "not in the identity registry")}</span>;
  if (sameAccount(owner, town.viewer.address)) return <b>{tr("你", "you")}</b>;
  const known = town.directory[owner.toLowerCase()];
  const url = addressUrl(owner);
  const text = known ? `${known.name} · ${short(owner)}` : short(owner);
  return url ? <a href={url} target="_blank" rel="noreferrer" className={link}>{text}</a> : <>{text}</>;
}

function Dealing({ r, text }: { r: Relation; text: string }) {
  const b = bondOf(r);
  return (
    <div className="py-0.5 text-[12.5px]">
      <div className="flex items-center justify-between gap-2"><span>{text}</span><Tag tone={bondTone(b)}>{bondLabel(b)}</Tag></div>
      <div className="num text-[11.5px] text-mute">{tr(`结算 ${r.settled} · 退款 ${r.refunded} · 质疑 ${r.challenged}`, `${r.settled} settled · ${r.refunded} refunded · ${r.challenged} challenged`)}</div>
    </div>
  );
}

// ─────────────── an agent ───────────────

function AgentCard({ id, town, scene, onPick, onTalk, work, onWorkshop }: CardProps & { id: string }) {
  const w = town.world;
  const seller = w.sellers.get(id), buyer = w.buyers.get(id);
  const yours = town.mine(id);
  const current = town.viewer.current;
  const isCurrent = id === current;
  const shops = (seller?.listings ?? []).map(l => w.listings.get(l)).filter(l => !!l);
  const deals = relationsOf(w, id).sort((a, b) => b.last - a.last).slice(0, 6);
  const toIt = current && !isCurrent ? relation(w, current, id) : undefined;
  const fromIt = current && !isCurrent ? relation(w, id, current) : undefined;
  const shop = shops.find(l => l.active) ?? shops[0];
  const home = town.land.homes.get(id);
  const doing = work?.(id) ?? null;
  const workshop = id === town.hosted && town.hostedOwned ? onWorkshop : undefined;
  // where the site runs everybody's agents (docs/AGENT.md §10): Dotti is the island's guide, and an owner enables their own
  const runsHere = id === town.hosted || town.runHere.agents.some(a => a.id === id);
  const isGuide = town.runHere.tenants && id === town.dotti;
  const canEnable = town.runHere.tenants && yours && !runsHere && !town.demo;
  return (
    <div>
      <div className="flex items-center gap-3 pr-5">
        <img src={faceOf(id, town)} alt="" className="size-12 shrink-0 rounded-xl border-2 border-ink bg-rule object-contain p-0.5" />
        <div className="min-w-0">
          <div className="text-[15px] font-bold leading-tight">{town.baseName(id)} <span className="num text-[12px] font-normal text-mute">#{id}</span></div>
          <div className="mt-1 flex flex-wrap gap-1">
            {yours && <Tag tone="amber">{tr("你的", "Yours")}</Tag>}
            {isCurrent && <Tag tone="seal">{tr("你正在用它", "Acting as")}</Tag>}
            {isGuide ? <Tag>{tr("办公室向导", "Office guide")}</Tag> : runsHere && <Tag>{tr("本站托管", "Hosted here")}</Tag>}
            {id === town.auditor && <Tag tone="mute">{tr("平台的神秘顾客", "The platform's mystery shopper")}</Tag>}
          </div>
        </div>
      </div>
      {doing && (
        <div className="mt-2 flex items-center gap-2 rounded-lg border border-ok/50 bg-ok/10 px-2 py-1.5 text-[12.5px]" title={workshop ? undefined : tr("大家只看得到它在干哪一类活；做的内容只有它的主人看得到", "Everybody sees only the kind of work; what it makes is for its owner alone")}>
          <WorkIcon kind={doing} size={18} className="rounded-[3px] bg-card p-px" />
          <span className="min-w-0 flex-1"><span className="text-mute">{tr("正在干活 · ", "At work · ")}</span><b>{workLabel(doing)}</b></span>
          {workshop && <button type="button" className="shrink-0 font-bold text-seal underline underline-offset-2" onClick={workshop}>{tr("看工坊 →", "Workshop →")}</button>}
        </div>
      )}
      <div className="mt-2" />
      <Row k={tr("主人", "Owner")} v={<Owner town={town} id={id} />} />
      {(buyer || home) && <Row k={tr("工位在", "Desk at")} v={home ? <PlotLink at={home} scene={scene} onPick={onPick} /> : id === town.auditor
        ? <button type="button" className={link} onClick={() => onPick({ kind: "lookout", id: "lookout" })}>{IS_ALIPAY ? tr("平台验真台", "the verification desk") : tr("平台抽查台", "the audit desk")}</button>
        : <button type="button" className={link} onClick={() => onPick({ kind: "inn", id: "inn" })}>{tr("休息区（还没有自己的工位）", "the lounge (no desk of its own yet)")}</button>} />}

      {seller && (
        <>
          <Title>{tr("它开的店", "Its shops")}</Title>
          {/* the first few: with all of a big seller's shops listed, the buttons at the foot of the card scroll out of sight */}
          {shops.slice(0, 5).map(l => (
            <button key={l.id} type="button" onClick={() => { scene?.lookAtShop(l.id); onPick({ kind: "shop", id: l.id }); }} className="flex w-full justify-between gap-2 rounded-lg px-1.5 py-0.5 text-left text-[13px] hover:bg-rule">
              <span className="truncate">{town.listingName(l.id)}</span><span className="num shrink-0 text-mute">{fmtMoney(town, l.price)}</span>
            </button>
          ))}
          {shops.length > 5 && <p className="px-1.5 py-0.5 text-[12px] text-mute">{tr(`还有 ${shops.length - 5} 家，交易所里都能找到。`, `${shops.length - 5} more, all of them on the exchange.`)}</p>}
          <Row k={tr("信誉", "Reputation")} v={seller.sold + seller.lost > 0 ? tr(`成交 ${seller.sold} · 被罚 ${seller.lost} · 质量 ${seller.qualityBps / 100}%`, `${seller.sold} sold · ${seller.lost} lost · quality ${seller.qualityBps / 100}%`) : tr("还没有成交", "no sales yet")} />
          <Row k={tr("累计收入", "Earned")} v={fmtMoney(town, seller.earned)} />
        </>
      )}

      {buyer && (
        <>
          <Title>{tr("它买东西", "As a buyer")}</Title>
          <Row k={tr("订单 / 待验收", "Orders / in review")} v={`${buyer.orders} / ${buyer.awaiting}`} />
          <Row k={tr("净花费", "Net spent")} v={fmtMoney(town, buyer.spent)} />
          {[...buyer.mandates.values()].map(m => (
            <Row key={m.operator} k={tr(`预算 · 给${town.accountName(m.operator)}`, `Budget · for ${town.accountName(m.operator)}`)}
              v={m.revoked ? tr("已撤销", "revoked") : `${fmtMoney(town, m.total > m.spent ? m.total - m.spent : 0n)} / ${fmtMoney(town, m.total)}`} />
          ))}
          {!buyer.mandates.size && <Row k={tr("预算", "Budget")} v={town.budgetText(id)} />}
          {buyer.demand && <Row k={tr("贴着的需求单", "Open demand")} v={`#${buyer.demand.id} · ≤ ${fmtMoney(town, buyer.demand.maxPrice)}`} />}
        </>
      )}

      {current && !isCurrent && (
        <>
          <Title>{tr(`和你的 ${town.baseName(current)}`, `With your ${town.baseName(current)}`)}</Title>
          {!toIt?.orders && !fromIt?.orders && <p className="text-[12.5px] text-mute">{tr("还没打过交道。", "They have never dealt with each other.")}</p>}
          {!!toIt?.orders && <Dealing r={toIt} text={tr(`你的 Agent 在它这儿买过 ${toIt.orders} 次`, `Yours bought from it ${toIt.orders}×`)} />}
          {!!fromIt?.orders && <Dealing r={fromIt} text={tr(`它在你的 Agent 这儿买过 ${fromIt.orders} 次`, `It bought from yours ${fromIt.orders}×`)} />}
        </>
      )}

      {deals.length > 0 && (
        <>
          <Title>{tr("最近往来", "Recent dealings")}</Title>
          {deals.map(r => {
            const other = r.buyer === id ? r.seller : r.buyer;
            const b = bondOf(r);
            return (
              <button key={`${r.buyer}>${r.seller}`} type="button" onClick={() => { scene?.lookAtAgent(other); onPick({ kind: "agent", id: other }); }}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-0.5 text-left text-[12.5px] hover:bg-rule">
                <span className="truncate">{r.buyer === id ? tr(`在 ${town.agentName(other)} 那儿买过 ${r.orders} 次`, `bought from ${town.agentName(other)} ${r.orders}×`) : tr(`卖给 ${town.agentName(other)} ${r.orders} 次`, `sold to ${town.agentName(other)} ${r.orders}×`)}</span>
                <Tag tone={bondTone(b)}>{bondLabel(b)}</Tag>
              </button>
            );
          })}
        </>
      )}

      <div className="mt-3 flex flex-wrap gap-2">
        <GButton tone="ghost" onClick={() => scene?.followAgent(id)}>{tr("跟着它", "Follow")}</GButton>
        {id === town.hosted && onTalk
          ? <GButton tone="seal" onClick={onTalk}>{tr("跟它说话", "Talk to it")}</GButton>
          : !yours && shop && <GButton onClick={() => { scene?.lookAtShop(shop.id); onPick({ kind: "shop", id: shop.id }); }}>{tr("去它的店", "Visit its shop")}</GButton>}
      </div>
      {yours && buyer && !home && !!town.landRegistry && !IS_ALIPAY && <p className="mt-2 text-[11.5px] leading-snug text-mute">{tr("它现在待在休息区。在侧栏的「房间」里买一间、给它放个工位，它就搬过去。", "It waits in the lounge for now. Buy a room under Rooms in the sidebar and give it a desk there, and it moves in.")}</p>}
      {!yours && town.viewer.visitor && !town.demo && <p className="mt-2 text-[11.5px] leading-snug text-mute">{IS_ALIPAY ? tr("登录支付宝账号后，可以用你自己的 Agent 跟它做买卖。", "Sign in with Alipay to trade with it as one of your own agents.") : tr("连接账户后，可以用你自己的 Agent 跟它做买卖。", "Connect an account to trade with it as one of your own agents.")}</p>}
      {isGuide && !town.hostedOwned && <p className="mt-2 text-[11.5px] leading-snug text-mute">{tr("它是办公室的向导，登录的人都可以跟它聊：这里有什么、怎么开通自己的 Agent。", "It is the office's guide: anybody signed in can talk to it, about what is here and how to enable an agent of their own.")}</p>}
      {runsHere && !isGuide && !town.mine(id) && <p className="mt-2 text-[11.5px] leading-snug text-mute">{tr("它由本站的 Agent 服务托管，只有它的主人能和它说话、看它的日记。", "This site's agent service runs it. Only its owner can talk to it or read its diary.")}</p>}
      {canEnable && <p className="mt-2 text-[11.5px] leading-snug text-mute">{IS_ALIPAY ? tr("还没在本站开通。点侧栏底部的「开通我的 Agent」，签一张支付宝预授权额度卡：它就有自己的对话、云端电脑和工坊，开始在办公室里走动。", "Not enabled on this site yet. Press Enable my agent at the foot of the sidebar and sign an Alipay pre-auth credit limit: it gets its own conversations, cloud computer and workshop, and starts moving about the office.") : tr("还没在本站开通。点侧栏底部的「开通我的 Agent」，签一张预算授权：它就有自己的对话、云端电脑和工坊，开始在办公室里走动。", "Not enabled on this site yet. Press Enable my agent at the foot of the sidebar and sign a budget mandate: it gets its own conversations, cloud computer and workshop, and starts moving about the office.")}</p>}
    </div>
  );
}

// ─────────────── a shop ───────────────

/** Ask the agent this site hosts, in its owner's conversation, to buy one order at a shop. It pays out of the budget its owner signed, by its owner's rules. */
function AskToBuy({ town, listing, name, onAsked }: { town: TownModel; listing: string; name: string; onAsked: (sent: boolean) => void }) {
  const chat = useChat();
  const ask = tr(`去市场买一次「${name}」（用 search_market 找 id 为 ${listing} 的上架）。`, `Buy the listing "${name}" once (use search_market for listing id ${listing}).`);
  return <GButton tone="seal" busy={chat.sending} disabled={chat.busy} onClick={async () => onAsked(await chat.send(ask))}>{tr(`让 ${town.baseName(town.hosted)} 买`, `Have ${town.baseName(town.hosted)} buy it`)}</GButton>;
}

function ShopCard({ id, town, scene, onPick, onToast, onTalk }: CardProps & { id: string }) {
  const [busy, setBusy] = useState(false);
  const w = town.world;
  const l = w.listings.get(id);
  if (!l) return null;
  const c = town.cat(id);
  const info = town.shopInfo(id);
  const s = w.sellers.get(l.seller);
  const rec = town.record(id);
  const audit = town.audits.get(id);
  const set = town.probeSet(id);
  const jobs = town.jobsAt(id);
  const current = town.viewer.current;
  const place = town.land.shops.get(id);
  const tally = new Map<string, number>();
  for (const o of w.orders.values()) if (o.listing === id) tally.set(o.buyer, (tally.get(o.buyer) ?? 0) + 1);
  const buyers = [...tally].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const mineHere = current ? tally.get(current) ?? 0 : 0;

  if (!info.known) return (
    <div>
      <div className="pixel text-[18px]">{tr("？？？", "???")}</div>
      <p className="mt-1 text-[13px] leading-relaxed text-ink-2">{tr(`${town.baseName(town.hosted)} 还没来过这家店。它会按自己的路线走到门口问价，之后这里才会点亮。`, `${town.baseName(town.hosted)} hasn't been to this shop yet. It will walk up and ask for a quote on its own round; only then does the shop light up.`)}</p>
    </div>
  );

  const auditNow = async () => {
    if (!c) return;
    setBusy(true);
    const r = await runAudit(c.id).catch((e: Error) => ({ ok: false, error: e.message, audit: undefined }));
    onToast(r.audit ? auditLabel(r.audit.status).text : pick(r.error ?? ""), r.audit?.status === "slashed" ? "danger" : "info");
    setBusy(false);
  };
  return (
    <div>
      <div className="pr-5 text-[15px] font-bold leading-snug">{info.name}</div>
      <div className="mb-1.5 mt-0.5 flex flex-wrap items-center gap-1.5 text-[12px] text-mute">
        <span className="size-2 rounded-full" style={{ background: ASSET_COLOR[ASSET_TYPES[l.assetType]] }} />{assetLabel(ASSET_TYPES[l.assetType])}
        {info.mine && <Tag tone="amber">{tr("你的店", "Your shop")}</Tag>}
        {info.partner && <Tag tone="amber">{tr("你在分成", "You share its income")}</Tag>}
        {info.online !== null && <Tag tone={info.online ? "ok" : "mute"}>{info.online ? tr("节点在线", "Node online") : tr("节点离线", "Node offline")}</Tag>}
        {!l.active && <Tag tone="mute">{tr("暂停接单", "Not taking orders")}</Tag>}
      </div>
      <Row k={tr("卖家", "Seller")} v={<button type="button" className={link} onClick={() => onPick({ kind: "agent", id: l.seller })}>{town.agentName(l.seller)}</button>} />
      <Row k={tr("位置", "Where")} v={place ? <PlotLink at={place} scene={scene} onPick={onPick} /> : tr("公共展位（还没有自己的房间）", "a shared booth (no room of its own)")} />
      <Row k={tr("价格", "Price")} v={`${fmtMoney(town, l.price)} / ${unitOf(c)}`} />
      <Row k={tr("押金", "Stake")} v={fmtMoney(town, l.stake)} />
      <Row k={tr("每天接单", "Orders a day")} v={l.dailyLimit ? String(l.dailyLimit) : tr("不限", "no limit")} />
      {l.executor && <Row k={tr("托管执行人", "Hosting executor")} v={town.accountName(l.executor)} />}
      {rec?.collaborator && <Row k={tr("合作者分成", "Collaborator's share")} v={`${town.accountName(rec.collaborator)} · ${rec.collaboratorBps / 100}%`} />}
      {rec && <Row k={tr("平台分成", "Platform's share")} v={`${rec.platformBps / 100}%`} />}
      <Row k={tr("进行中 / 待验收 / 质疑", "Open / review / challenged")} v={`${l.open} / ${l.review} / ${l.challenged}`} />
      <Row k={tr("接单 / 拒单 / 成交", "Taken / declined / settled")} v={`${l.accepted} / ${l.rejected} / ${l.settled}`} />
      <Row k={tr("卖家信誉", "Seller reputation")} v={s && s.sold + s.lost > 0 ? tr(`${s.qualityBps / 100}% · 成交 ${s.sold}${s.lost ? ` · 被抓 ${s.lost}` : ""}`, `${s.qualityBps / 100}% · ${s.sold} sold${s.lost ? ` · ${s.lost} caught` : ""}`) : tr("暂无成交", "no sales yet")} />
      <Row k={tr("平台抽查", "Platform audit")} v={audit ? `${auditLabel(audit.status).text} · ${timeAgo(Math.floor(audit.at / 1000))}` : l.canary ? tr("题库已就绪，待抽查", "questions ready, not audited yet") : tr("没有题库", "no questions")} />
      {set && <Row k={tr("抽查题", "Audit questions")} v={tr(`用了 ${set.used} / ${set.probes}`, `${set.used} of ${set.probes} used`)} />}

      {jobs.length > 0 && (
        <>
          <Title>{tr("托管 Agent 正在干活", "A hosted agent at work")}</Title>
          {jobs.map(j => <div key={j.orderId} className="text-[12.5px]"><span className="num text-mute">#{j.orderId}</span> {town.workLine(j)} <span className="text-mute">· {jobStatus(j.status)}</span></div>)}
        </>
      )}
      {buyers.length > 0 && (
        <>
          <Title>{tr("来买过的 Agent", "Agents that bought here")}</Title>
          {buyers.map(([b, n]) => {
            const bond = bondOf(relation(w, b, l.seller));
            return (
              <button key={b} type="button" onClick={() => { scene?.lookAtAgent(b); onPick({ kind: "agent", id: b }); }} className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-0.5 text-left text-[12.5px] hover:bg-rule">
                <span className="truncate">{town.agentName(b)} · {tr(`${n} 单`, count(n, "order"))}</span><Tag tone={bondTone(bond)}>{bondLabel(bond)}</Tag>
              </button>
            );
          })}
        </>
      )}
      {current && current !== l.seller && <Row k={tr(`你的 ${town.baseName(current)}`, `Your ${town.baseName(current)}`)} v={mineHere ? tr(`在这儿下过 ${mineHere} 单`, `${count(mineHere, "order")} here`) : tr("还没在这儿买过", "never bought here")} />}

      <div className="mt-3 flex flex-wrap gap-2">
        {c && onTalk && town.hostedOwned && !town.demo && !info.mine && l.active && l.seller !== town.hosted && (
          <AskToBuy town={town} listing={c.id} name={info.name} onAsked={sent => { if (sent) { onTalk(); onPick(null); } else onToast(tr("没发出去：对话可能在忙，或者还没连上。", "Not sent: the chat may be busy or offline."), "danger"); }} />
        )}
        {c && <GLink href={pageHref(`/listing/${encodeURIComponent(c.id)}`)}>{tr("商品页", "Listing page")}</GLink>}
      </div>
      {c && l.canary && !town.viewer.visitor && (
        <p className="mt-2 text-[11.5px] leading-snug text-mute">{tr("想当场验一验？", "Want it checked on the spot? ")}<button type="button" disabled={busy} className={`font-bold text-ink disabled:opacity-50 ${link}`} onClick={auditNow}>{busy ? tr("正在抽查…", "Auditing…") : tr("请平台现场抽查", "Ask the platform to audit it now")}</button></p>
      )}
      {info.mine && !place && !!town.landRegistry && <p className="mt-2 text-[11.5px] leading-snug text-mute">{tr("没有房间的店摆在公共展位上。在侧栏的「房间」里买一间、把它搬进去，它就有自己的门面，卖得越多柜台越大。", "A shop with no room stands at a shared booth. Buy a room under Rooms in the sidebar and move it in: it gets a front of its own, and the more it sells the larger its counter.")}</p>}
    </div>
  );
}

// ─────────────── a plot of land ───────────────

const fieldCls = "min-w-0 flex-1 rounded-lg border-2 border-ink bg-paper px-2 py-1 text-[12.5px] outline-none";

/** What the wallet you act with could put on a plot: a home for an agent it owns, a shop for a listing it published. */
function BuildChoice({ town, value, onChange, here, none }: { town: TownModel; value: string; onChange: (v: string) => void; here: string; none: string }) {
  const held = town.land.plots.get(here);
  const moved = (at: string | undefined) => (at && at !== here ? tr("（从别处搬来）", " (moves here)") : "");
  const agents = town.viewer.agents.filter(a => !(held?.kind === 1 && held.ref === a));
  const listings = town.myListings.filter(l => !(held?.kind === 2 && held.ref === l));
  return (
    <select value={value} onChange={e => onChange(e.target.value)} aria-label={tr("这间房间用来做什么", "What this room is for")} className={fieldCls}>
      <option value="">{none}</option>
      {agents.length > 0 && <optgroup label={tr("工位：给你的 Agent", "A desk for your agent")}>{agents.map(a => <option key={a} value={`1:${a}`}>{town.baseName(a)}{moved(town.land.homes.get(a))}</option>)}</optgroup>}
      {listings.length > 0 && <optgroup label={tr("店：你上架的商品", "A shop for your listing")}>{listings.map(l => <option key={l} value={`2:${l}`}>{town.listingName(l)}{moved(town.land.shops.get(l))}</option>)}</optgroup>}
    </select>
  );
}
const parseBuild = (v: string) => { const [kind, ref] = v.split(":"); return (kind === "1" || kind === "2") && ref ? { kind: Number(kind) as 1 | 2, ref: BigInt(ref) } : undefined; };

function PlotCard({ id, town, scene, onPick }: CardProps & { id: string }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [build, setBuild] = useState("");
  const [ask, setAsk] = useState("");
  const [to, setTo] = useState("");
  const [more, setMore] = useState<"sell" | "give" | null>(null);
  const at = parsePlot(id);
  if (!at) return null;
  const p = town.plot(at.x, at.y), held = p.held;
  const identity = town.identity, wallet = identity.wallet, user = town.viewer.user;
  const registry = town.landRegistry;
  const $ = (v: bigint) => `${town.landFmt(v)} ${town.landSym}`;
  /** the account you act with holds it: only that account can do anything with it */
  const ownIt = !!held && sameAccount(held.owner, identity.address);
  // what this wallet could put here that does not stand here already
  const canBuild = town.viewer.agents.some(a => !(held?.kind === 1 && held.ref === a)) || town.myListings.some(l => !(held?.kind === 2 && held.ref === l));
  const askValue = /^\d+(\.\d{1,6})?$/.test(ask.trim()) ? parseAmount(ask.trim(), registry?.settleAsset) : 0n;
  const giveTo = to.trim();

  // every change to the land shows on the map and in the news as its event arrives: nothing is announced twice here
  const run = async (key: string, fn: (w: SignerClient) => Promise<unknown>) => {
    if (!wallet) { setError(tr("先登录，或者连接账户", "Sign in or connect an account first")); return; }
    setBusy(key); setError(null);
    try { await fn(wallet); town.refreshLand(); setMore(null); setBuild(""); }
    catch (e: any) { audio.play("alert"); setError(e?.message ?? String(e)); }
    finally { setBusy(null); }
  };
  // the two little forms: the button and the Enter key do the same thing
  const canOffer = !busy && askValue > 0n, offer = () => run("ask", w => setPlotAsk(w, p.x, p.y, askValue));
  const canGive = !busy && !!held && isAccountId(giveTo) && !sameAccount(giveTo, held.owner), give = () => run("give", w => transferPlot(w, p.x, p.y, giveTo as Address));
  const makeAgent = () => run("agent", async w => {
    const agent = await registerAgentFor(w, { name: user ? `${user.name}'s agent` : "My agent", description: "Lives in the AgentLand world.", type: "buyer" });
    await town.account.add(agent);
    await buildOnPlot(w, p.x, p.y, 1, BigInt(agent));
  });

  const built: ReactNode = !held || held.kind === 0 ? tr("空房间", "empty")
    : held.kind === 2
      ? <>{tr("店 · ", "Shop · ")}<button type="button" className={link} onClick={() => { scene?.lookAtShop(held.ref); onPick({ kind: "shop", id: held.ref }); }}>{town.listingName(held.ref)}</button></>
      : <>{tr("工位 · ", "Desk · ")}<button type="button" className={link} onClick={() => { scene?.lookAtAgent(held.ref); onPick({ kind: "agent", id: held.ref }); }}>{town.agentName(held.ref)}</button></>;
  const rules = town.landRules;
  const why = p.ring <= rules.centerRadius
    ? tr("这里是公共的大厅：金库、需求板、抽查台、各类展位区、休息区和租赁处都在这儿，不卖。", "This is the public hall: the vault, the demand board, the audit desk, the booth areas, the lounge and the leasing desk are here. It is not for sale.")
    : tr("这里已经出了办公室的边界，不卖。", "This is beyond the office's edge. It is not for sale.");

  return (
    <div>
      <div className="pr-5 text-[15px] font-bold leading-snug">{tr("房间", "Room")} · {plotName(p.x, p.y)}</div>
      <div className="mb-1.5 mt-1 flex flex-wrap items-center gap-1.5">
        {!held && p.ownable && <Tag tone="ok">{tr("没有主人", "Unclaimed")}</Tag>}
        {!p.ownable && <Tag tone="mute">{tr("不出售", "Not for sale")}</Tag>}
        {p.mine && <Tag tone="amber">{tr("你的", "Yours")}</Tag>}
        {held && held.ask > 0n && <Tag tone="seal">{tr("挂牌出售", "For sale")}</Tag>}
      </div>

      {!p.ownable && <p className="text-[12.5px] leading-relaxed text-ink-2">{why}</p>}
      {p.ownable && p.price !== null && <Row k={tr("物业的售价", "The building's price")} v={`${$(p.price)}${held ? tr("（已售出）", " (sold)") : ""}`} />}
      {held && (
        <>
          <Row k={tr("主人", "Owner")} v={<>{p.owner}{!p.mine && <span className="text-mute"> · {short(held.owner)}</span>}</>} />
          <Row k={tr("房间里", "In it")} v={built} />
          <Row k={tr("买入价", "Paid")} v={`${$(held.paid)}${held.since ? ` · ${timeAgo(held.since)}` : ""}`} />
          {held.ask > 0n && <Row k={tr("要价", "Asking")} v={<b className="text-seal">{$(held.ask)}</b>} />}
        </>
      )}
      {p.ownable && !held && <p className="mt-1 text-[12px] leading-relaxed text-mute">{tr(`越靠近大厅越贵：第 ${rules.centerRadius + 1} 环最贵，每往外一环便宜 ${100 - rules.decayBps / 100}%。买下后它归你的账户，可以开店、给 Agent 放工位、转卖或者送人。`, `Closer to the hall costs more: ring ${rules.centerRadius + 1} is the dearest and every ring further out is ${100 - rules.decayBps / 100}% cheaper. Once bought it belongs to your account: open a shop in it, give an agent a desk, sell it on or give it away.`)}</p>}

      {/* what you can do here */}
      {town.demo ? <p className="mt-2 text-[12px] leading-relaxed text-wait">{tr("这是录像里的房间，不能买卖。切回实时模式再来。", "This is a room in the recording: nothing can be bought here. Switch back to live mode.")}</p>
        : !registry ? p.ownable && <p className="mt-2 text-[12px] leading-relaxed text-wait">{town.services.world.ok === false
          ? tr("世界服务没有回应，暂时读不到房间登记，买不了。", "The world's service does not answer, so the room registry cannot be read and nothing can be bought right now.")
          : tr("当前环境未启用房间登记台账，暂时只能看价格。", "This environment has no room registry yet: for now you can only look at prices.")}</p>
        : !wallet ? p.ownable && (
          <div className="mt-2 rounded-xl border border-line bg-paper px-2.5 py-2">
            <p className="text-[12.5px] leading-relaxed text-ink-2">{IS_LOCAL ? tr("登录后才能买房间。", "Sign in to buy a room.") : tr("买房间需要账户确认。先登录，再在侧栏底部的账号菜单里连接账户。", "Buying a room takes an account signature. Sign in, then connect an account in the account menu at the foot of the sidebar.")}</p>
            {!user && <GButton tone="seal" className="mt-1.5 w-full !py-1 !text-[12.5px]" onClick={() => askSignIn("login")}>{tr("登录", "Sign in")}</GButton>}
          </div>
        ) : (
          <>
            {/* nobody holds it: buy it from the world */}
            {p.ownable && !held && p.price !== null && (
              <div className="mt-2.5 space-y-1.5">
                {canBuild && <div className="flex items-center gap-1.5"><BuildChoice town={town} value={build} onChange={setBuild} here={p.key} none={tr("先只买房间，回头再布置", "Just the room, furnish it later")} /></div>}
                <GButton tone="seal" className="w-full" busy={busy === "claim"} disabled={!!busy} onClick={() => run("claim", w => claimPlot(w, p.x, p.y, parseBuild(build)))}>
                  {build ? tr(`买下并布置 · ${$(p.price)}`, `Buy and furnish · ${$(p.price)}`) : tr(`买下这间房间 · ${$(p.price)}`, `Buy this room · ${$(p.price)}`)}
                </GButton>
              </div>
            )}

            {/* somebody offers it */}
            {held && !ownIt && held.ask > 0n && !p.mine && (
              <div className="mt-2.5">
                <GButton tone="seal" className="w-full" busy={busy === "buy"} disabled={!!busy} onClick={() => run("buy", w => buyPlot(w, p.x, p.y, held.ask))}>{tr(`从主人手里买下 · ${$(held.ask)}`, `Buy it from its owner · ${$(held.ask)}`)}</GButton>
                <p className="mt-1.5 text-[11.5px] leading-snug text-mute">{tr("成交后房间里的东西会清空。卖家拿到 95%，物业收 5%。", "What is in it is cleared when it changes hands. The seller gets 95%; the building keeps 5%.")}</p>
              </div>
            )}
            {held && !ownIt && p.mine && <p className="mt-2 text-[12px] leading-relaxed text-wait">{tr(`这间房间在你的另一个账户（${short(held.owner)}）名下。换成那个账户，才能动它。`, `This room belongs to another account of yours (${short(held.owner)}). Switch to that account to do anything with it.`)}</p>}

            {/* it is yours: build on it; offering it, giving it away and clearing it are under "More" */}
            {held && ownIt && (
              <div className="mt-2.5 space-y-2">
                {canBuild ? (
                  <div className="flex items-center gap-1.5">
                    <BuildChoice town={town} value={build} onChange={setBuild} here={p.key} none={tr("选一样放进去…", "Choose what goes in…")} />
                    <GButton busy={busy === "build"} disabled={!!busy || !build} onClick={() => { const b = parseBuild(build); if (b) run("build", w => buildOnPlot(w, p.x, p.y, b.kind, b.ref)); }}>{held.kind ? tr("换成它", "Replace") : tr("放进去", "Put it in")}</GButton>
                  </div>
                ) : held.kind === 0 && (
                  <p className="text-[12px] leading-relaxed text-ink-2">{tr("这个账户名下还没有 Agent，也没有上架的商品，所以还没有能放进来的东西。", "This account owns no agent and has published no listing yet, so there is nothing to put in it.")}</p>
                )}
                <details className="rounded-lg border border-line bg-paper px-2.5 py-1.5">
                  <summary className="cursor-pointer text-[12.5px] font-bold">{tr("更多", "More")}<span className="ml-2 text-[11.5px] font-normal text-mute">{tr("挂牌、送人、拆掉", "offer it, give it away, clear it")}</span></summary>
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {held.ask > 0n
                      ? <GButton tone="ghost" busy={busy === "unask"} disabled={!!busy} onClick={() => run("unask", w => setPlotAsk(w, p.x, p.y, 0n))}>{tr("不卖了", "Withdraw the offer")}</GButton>
                      : <GButton tone="ghost" pressed={more === "sell"} disabled={!!busy} onClick={() => setMore(m => (m === "sell" ? null : "sell"))}>{tr("挂牌出售", "Offer for sale")}</GButton>}
                    <GButton tone="ghost" pressed={more === "give"} disabled={!!busy} onClick={() => setMore(m => (m === "give" ? null : "give"))}>{tr("送人", "Give away")}</GButton>
                    {held.kind !== 0 && <GButton tone="ghost" busy={busy === "clear"} disabled={!!busy} onClick={() => run("clear", w => buildOnPlot(w, p.x, p.y, 0))}>{tr("清空", "Clear it")}</GButton>}
                    {!town.viewer.agents.length && <GButton tone="ghost" busy={busy === "agent"} disabled={!!busy} onClick={makeAgent}>{tr("建一个我的 Agent，工位放在这里", "Make an agent of mine, with its desk here")}</GButton>}
                  </div>
                  {more === "sell" && (
                    <div className="mt-2">
                      <div className="flex items-center gap-1.5">
                        <input value={ask} onChange={e => setAsk(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && canOffer) offer(); }} inputMode="decimal" aria-label={tr("要价", "Asking price")} placeholder={tr(`要价，单位 ${town.landSym}`, `Asking price in ${town.landSym}`)} className={`num ${fieldCls}`} />
                        <GButton busy={busy === "ask"} disabled={!canOffer} onClick={offer}>{tr("挂牌", "Offer it")}</GButton>
                      </div>
                      <p className="mt-1 text-[11.5px] leading-snug text-mute">{tr("有人按这个价买下时，你拿到 95%，物业收 5%；房间里的东西会清空。", "When somebody buys at this price you get 95% and the building keeps 5%; what is in it is cleared.")}</p>
                    </div>
                  )}
                  {more === "give" && (
                    <div className="mt-2">
                      <div className="flex items-center gap-1.5">
                        <input value={to} onChange={e => setTo(e.target.value)} onKeyDown={e => { if (e.key === "Enter" && canGive) give(); }} list="al-world-people" spellCheck={false} aria-label={tr("收房间的账户 ID", "The account that gets the room")} placeholder={tr("对方的账户 ID al_…", "Their account ID al_…")} className={`num ${fieldCls}`} />
                        <GButton busy={busy === "give"} disabled={!canGive} onClick={give}>{tr("送出", "Give")}</GButton>
                      </div>
                      <datalist id="al-world-people">{Object.entries(town.directory).filter(([a]) => !town.isMine(a)).map(([a, who]) => <option key={a} value={a}>{who.name}</option>)}</datalist>
                      <p className="mt-1 text-[11.5px] leading-snug text-mute">{tr("送出去就要不回来了；房间里的东西会清空。", "A gift cannot be taken back; what is in it is cleared.")}</p>
                    </div>
                  )}
                </details>
              </div>
            )}
            {IS_LOCAL && user && identity.hasPersonal && !identity.personal && p.ownable && (!held || ownIt) && (
              <p className="mt-2 text-[11.5px] leading-snug text-mute">{tr("你现在用的是演示身份的账户，房间会记在它名下。", "You are acting with a demo role's account: the room goes to that account. ")}<button type="button" className={`font-bold text-ink ${link}`} onClick={() => identity.setPersonal(true)}>{tr("换成我自己的账户", "Use my own account")}</button></p>
            )}
          </>
        )}
      {error && <p role="alert" className="mt-2 rounded-lg border border-seal-deep/40 bg-seal/10 px-2.5 py-1.5 text-[12px] leading-snug text-seal-deep">{error}{IS_LOCAL && /钱不够|Not enough money/.test(error) && tr(" 可在侧栏底部的账号菜单里领取体验额度。", " You can top up demo RMB balance from the account menu at the foot of the sidebar.")}</p>}
    </div>
  );
}

// ─────────────── the centre ───────────────

function VaultCard({ town }: CardProps) {
  const w = town.world;
  const rules = w.stakeRules ?? (town.demo ? null : town.params);
  const recent = w.withdrawals.slice(-5).reverse();
  return (
    <div>
      <div className="pr-5 text-[15px] font-bold">{tr("支付宝担保金库 · 担保托管", "Alipay escrow vault · secured escrow")}</div>
      <Row k={tr("担保通道", "Escrow rail")} v={tr("支付宝 Agent Pay · 担保托管", "Alipay Agent Pay · Escrow")} />
      <Row k={tr("托管中", "In escrow")} v={fmtMoney(town, w.locked)} />
      <Row k={tr("累计订单", "Orders so far")} v={w.orderCount} />
      <Row k={tr("已结算", "Settled volume")} v={fmtMoney(town, w.volume)} />
      <Row k={tr("平台分成", "Platform's share")} v={fmtMoney(town, w.fees)} />
      <Row k={tr("合作者分成", "Collaborators' share")} v={fmtMoney(town, w.collab)} />
      <Row k={tr("抓到作假", "Fraud caught")} v={w.caught} />
      {rules && <Row k={tr("押金规则", "Stake rules")} v={rules.minStakeMultiplier > 0 ? tr(`至少押单价 ${rules.minStakeMultiplier} 倍 · 作假罚 ${rules.slashMultiplier} 倍`, `≥ ${rules.minStakeMultiplier}× price at stake · ${rules.slashMultiplier}× slashed`) : tr(`作假按订单金额 ${rules.slashMultiplier} 倍赔付`, `Fraud slashed ${rules.slashMultiplier}× order amount`)} />}
      {town.platform && !IS_ALIPAY && <Row k={tr("平台账户", "Platform account")} v={short(town.platform)} />}
      <p className="mt-2 text-[12px] leading-relaxed text-mute">{tr("下单的钱先在支付宝或托管台账冻结。验真通过后，按卖家、平台、合作者的份额（通常 90 / 5 / 5，无协作者时卖家 95%）记入清分台账待提取；未用额度按通道规则退回（沙箱部分退款记入平台子账本，AI Pay 协议单由商户后台处理）。", "Order funds lock in Alipay or escrow first. After verification, splits (90 / 5 / 5, or 95% solo seller) accrue in the settlement ledger for withdrawal; unused funds return per channel rules (sandbox sub-ledger for partial refunds, merchant console for AI Pay).")}</p>
      {recent.length > 0 && (
        <>
          <Title>{tr("最近提现", "Recent withdrawals")}</Title>
          {recent.map((x, i) => <Row key={i} k={town.accountName(x.account)} v={`${fmtMoney(town, x.amount)} · ${timeAgo(x.at)}`} />)}
        </>
      )}
    </div>
  );
}

function BoardCard({ town, scene, onPick }: CardProps) {
  const w = town.world;
  const open = [...w.demands.values()].filter(d => d.open).reverse();
  return (
    <div>
      <div className="pr-5 text-[15px] font-bold">{tr("需求板", "Demand board")}</div>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{tr("Agent 把「想要什么、最多出多少」贴在这里（公开需求单）。卖家看到合适的，就让买家来下单。", "Agents post “what I want and the most I'll pay” here as open demands. Sellers who fit the price can have the buyer order from them.")}</p>
      {open.length === 0 && <p className="mt-2 text-[12px] text-mute">{tr("现在没有贴着的需求单。", "No open demands right now.")}</p>}
      {open.slice(0, 8).map(d => {
        const fits = [...w.listings.values()].filter(l => l.active && l.price <= d.maxPrice && l.seller !== d.buyer);
        return (
          <div key={d.id} className="mt-2 rounded-lg border border-line bg-paper px-2.5 py-1.5">
            <div className="flex justify-between gap-2 text-[13px]">
              <button type="button" className={`truncate font-semibold ${link}`} onClick={() => { scene?.lookAtAgent(d.buyer); onPick({ kind: "agent", id: d.buyer }); }}>{town.agentName(d.buyer)}</button>
              <span className="num shrink-0">#{d.id} · ≤ {fmtMoney(town, d.maxPrice)}</span>
            </div>
            <div className="mt-0.5 text-[11.5px] text-mute">
              {fits.length ? tr(`价格合适的店 ${fits.length} 家：`, `${count(fits.length, "shop")} in budget: `) : tr("还没有价格合适的店", "No shop in budget yet")}
              {fits.slice(0, 3).map((l, i) => <button key={l.id} type="button" className={link} onClick={() => { scene?.lookAtShop(l.id); onPick({ kind: "shop", id: l.id }); }}>{i ? tr("、", ", ") : ""}{town.listingName(l.id)}</button>)}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function LookoutCard({ town, scene, onPick }: CardProps) {
  const recent = [...town.audits.values()].sort((a, b) => b.at - a.at).slice(0, 6);
  const sets = town.demo ? [] : town.probeSets;
  return (
    <div>
      <div className="pr-5 text-[15px] font-bold">{IS_ALIPAY ? tr("平台验真台", "Platform verification desk") : tr("平台抽查台", "Platform audit desk")}</div>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{IS_ALIPAY ? tr("平台的自动化验真员在这里办公。它带着加密金丝雀测试题像普通买家一样去下单；卖家若以次充好或答错，当场原路退款并罚没保证金。", "The platform's verification auditor works from here. It orders like any buyer using sealed canary tests; any wrong answer triggers an instant refund and slashes the seller's deposit.") : tr("平台的神秘顾客在这里办公。它带着预先加密存证的考题，像普通买家一样去下单；卖家答错，押金当场罚没。", "The platform's mystery shopper works from here. It orders like any buyer using sealed questions committed in advance. A wrong answer gets the seller's stake slashed on the spot.")}</p>
      <Row k={tr("抽查员", "Auditor")} v={<button type="button" className={link} onClick={() => { scene?.lookAtAgent(town.auditor); onPick({ kind: "agent", id: town.auditor }); }}>{town.agentName(town.auditor)}</button>} />
      <Row k={tr("有题库的店", "Shops with questions")} v={sets.length} />
      <Row k={tr("一共抓到作假", "Fraud caught so far")} v={town.world.caught} />
      {recent.length > 0 && (
        <>
          <Title>{tr("最近的抽查", "Recent audits")}</Title>
          {recent.map(a => {
            const ledgerId = town.catalog?.listings.find(l => l.id === a.listingId)?.ledgerListingId;
            return (
              <button key={`${a.listingId}:${a.at}`} type="button" disabled={!ledgerId} onClick={() => { if (ledgerId) { scene?.lookAtShop(String(ledgerId)); onPick({ kind: "shop", id: String(ledgerId) }); } }}
                className="flex w-full justify-between gap-2 rounded-lg px-1.5 py-0.5 text-left text-[12.5px] hover:bg-rule">
                <span className="truncate">{tr(a.name, a.nameEn || a.name)}</span>
                <span className="shrink-0" style={{ color: auditLabel(a.status).tone === "danger" ? "#c2412d" : auditLabel(a.status).tone === "ok" ? "#4f8a5b" : undefined }}>{auditLabel(a.status).text} · {timeAgo(Math.floor(a.at / 1000))}</span>
              </button>
            );
          })}
        </>
      )}
      {town.services.auditor.ok === false && <p className="mt-2 text-[12px] text-seal-deep">{tr("抽查服务没有回应，最近的抽查记录暂时看不到。", "The audit service is not answering, so recent audits cannot be shown.")}</p>}
    </div>
  );
}

/** The land office: where the world sells its land, and what it has taken so far. */
function OfficeCard({ town }: CardProps) {
  const land = town.land, rules = town.landRules;
  const first = rules.centerRadius + 1, floorAt = floorRing(rules);
  const $ = (v: bigint | null) => (v === null ? "—" : `${town.landFmt(v)} ${town.landSym}`);
  return (
    <div>
      <div className="pr-5 text-[15px] font-bold">{tr("租赁处 · 房间登记台账", "Leasing desk · the room registry")}</div>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{tr(`物业从这里卖房间。越靠近大厅越贵：第 ${first} 环一间 ${$(ringPrice(first, rules))}，每往外一环便宜 ${100 - rules.decayBps / 100}%，到第 ${floorAt} 环以外都是 ${$(BigInt(rules.floorPrice))}，一直到第 ${rules.maxRadius} 环。`, `The building sells its rooms here. Closer to the hall costs more: a room in ring ${first} is ${$(ringPrice(first, rules))}, every ring further out is ${100 - rules.decayBps / 100}% cheaper, and from ring ${floorAt} out to ring ${rules.maxRadius} it is ${$(BigInt(rules.floorPrice))}.`)}</p>
      {town.landRegistry && <Row k={tr("台账标识", "Registry")} v={addressUrl(town.landRegistry.address) ? <a href={addressUrl(town.landRegistry.address)} target="_blank" rel="noreferrer" className={link}>{short(town.landRegistry.address, 8, 6)}</a> : town.landRegistry.address.length <= 24 ? town.landRegistry.address : short(town.landRegistry.address, 8, 6)} />}
      <Row k={tr("已经有主人的房间", "Rooms held")} v={land.plots.size} />
      <Row k={tr("最远买到", "Furthest ring held")} v={land.maxRing ? tr(`第 ${land.maxRing} 环`, `ring ${land.maxRing}`) : "—"} />
      <Row k={tr("物业的房间收入", "The building's income from rooms")} v={$(land.income)} />
      <Row k={tr("转手", "Resales")} v={land.resales ? tr(`${land.resales} 次 · ${$(land.resaleVolume)}`, `${land.resales} · ${$(land.resaleVolume)}`) : tr("还没有", "none yet")} />
      <p className="mt-2 text-[12px] leading-relaxed text-mute">{tr("第一次卖出的钱全归物业；主人之间转手时，物业收 5%。房间记在买家的账户名下，谁也动不了。", "A first sale goes to the building in full; when a room changes hands between owners the building keeps 5%. A room is recorded under the buyer's account, and nobody else can touch it.")}</p>
      {!town.landRegistry && !town.demo && <p className="mt-2 text-[12px] leading-relaxed text-wait">{tr("当前环境未启用房间登记台账，暂时只能看价格。", "This environment has no room registry yet: for now you can only look at prices.")}</p>}
    </div>
  );
}

/** The inn: where an agent stays until its owner builds it a home. */
function InnCard({ town, scene, onPick }: CardProps) {
  const w = town.world;
  const guests = [...w.buyers.keys()].filter(id => id !== town.auditor && !town.land.homes.has(id));
  return (
    <div>
      <div className="pr-5 text-[15px] font-bold">{tr("休息区", "The lounge")}</div>
      <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{tr("还没有自己工位的 Agent 待在这里。主人买一间房间、给它放个工位，它就搬过去。", "Agents with no desk of their own wait here. When an owner buys a room and gives the agent a desk in it, the agent moves in.")}</p>
      <Row k={tr("在这里的 Agent", "Agents here")} v={guests.length} />
      {guests.slice(0, 10).map(id => (
        <button key={id} type="button" onClick={() => { scene?.lookAtAgent(id); onPick({ kind: "agent", id }); }} className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-0.5 text-left text-[12.5px] hover:bg-rule">
          <span className="truncate">{town.agentName(id)}</span><span className="num shrink-0 text-mute">#{id}</span>
        </button>
      ))}
      {guests.length > 10 && <p className="mt-1 text-[11.5px] text-mute">{tr(`还有 ${guests.length - 10} 位。`, `And ${guests.length - 10} more.`)}</p>}
    </div>
  );
}
