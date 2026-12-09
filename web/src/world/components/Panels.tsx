// The world's two drawers (docs/GAME.md §4): the land — what it costs ring by ring, who holds what, what is for
// sale; while it is open the map shows the land too (game/WorldScene.ts setLand) — and, for the owner of the agent
// this site hosts, its suggestions.
import { useEffect, useRef, useState } from "react";
import { pick, tr, type Bi } from "../../shell/lib/i18n";
import { go as navigate } from "../../shell/lib/hooks";
import type { Suggestion } from "../../agent/lib/life";
import { floorRing, plotsForSale, plotsInRing, ringPrice, ringTally } from "../lib/land";
import { cssColor, heatColor } from "../game/art";
import type { Selection, WorldScene } from "../game/WorldScene";
import type { TownModel } from "../data/model";
import { Chip, GButton, Tag, TONE } from "./hud";
import { plotName } from "./Cards";

type Common = { town: TownModel; scene: WorldScene | null; onPick: (s: Selection) => void };

// ─────────────── the land ───────────────

/** A plot of this ring nobody holds yet, the nearest to where the east boulevard crosses it. Null when the ring is sold out. */
function freePlotIn(town: TownModel, ring: number) {
  const cells: { x: number; y: number }[] = [];
  for (let i = -ring; i <= ring; i++) {
    if (!i) continue;
    cells.push({ x: i, y: -ring }, { x: i, y: ring });
    if (Math.abs(i) < ring) cells.push({ x: -ring, y: i }, { x: ring, y: i });
  }
  const from = { x: ring, y: 1 };
  const free = cells.filter(c => !town.land.plots.has(`${c.x},${c.y}`));
  return free.sort((a, b) => Math.hypot(a.x - from.x, a.y - from.y) - Math.hypot(b.x - from.x, b.y - from.y))[0] ?? null;
}

/** The whole island on one small map: every ring tinted by its price, every plot somebody holds a dot. A click goes there. */
function IslandMap({ town, onGo }: { town: TownModel; onGo: (x: number, y: number) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [hover, setHover] = useState<{ x: number; y: number } | null>(null);
  const rules = town.landRules, R = rules.maxRadius, N = 2 * R + 1;
  const key = `${town.plotInfos.map(p => `${p.key}${p.mine ? "*" : ""}${p.ask ? "$" : ""}`).join()}|${R}|${rules.basePrice}|${rules.decayBps}`;
  useEffect(() => {
    const c = canvas.current, ctx = c?.getContext("2d");
    if (!c || !ctx) return;
    const S = c.width, cell = S / N, at = (v: number) => (v + R) * cell;
    ctx.fillStyle = "#f3ead2"; ctx.fillRect(0, 0, S, S);
    // rings, from the shore inwards: each one a square laid over the last
    for (let ring = R; ring >= 1; ring--) {
      const heat = town.ringHeat(ring);
      ctx.globalAlpha = heat === null ? 1 : 0.82;
      ctx.fillStyle = heat === null ? "#f3ead2" : cssColor(heatColor(heat));
      ctx.fillRect(at(-ring), at(-ring), (2 * ring + 1) * cell, (2 * ring + 1) * cell);
    }
    ctx.globalAlpha = 1;
    // the two boulevards
    ctx.fillStyle = "#faf6ef"; ctx.fillRect(at(0), 0, cell, S); ctx.fillRect(0, at(0), S, cell);
    // plots somebody holds: yours are light, everybody else's dark; the ones on offer have a red heart
    const side = Math.max(cell, 9);
    for (const p of [...town.plotInfos].sort((a, b) => Number(a.mine) - Number(b.mine))) {
      const x = at(p.x) + cell / 2 - side / 2, y = at(p.y) + cell / 2 - side / 2;
      ctx.fillStyle = p.mine ? "#faf6ef" : "#1c1911"; ctx.fillRect(x, y, side, side);
      ctx.lineWidth = 2; ctx.strokeStyle = p.mine ? "#1c1911" : "#faf6ef"; ctx.strokeRect(x, y, side, side);
      if (p.ask) { ctx.fillStyle = "#c2412d"; ctx.fillRect(x + side / 4, y + side / 4, side / 2, side / 2); }
    }
  }, [key]);
  const cellAt = (e: { clientX: number; clientY: number; currentTarget: HTMLCanvasElement }) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = Math.floor(((e.clientX - r.left) / r.width) * N) - R, y = Math.floor(((e.clientY - r.top) / r.height) * N) - R;
    return Math.abs(x) <= R && Math.abs(y) <= R ? { x, y } : null;
  };
  const tip = (() => {
    if (!hover) return tr("点地图上任何一处，镜头就过去。", "Click anywhere on the map and the camera goes there.");
    if (!hover.x || !hover.y) return tr("主走廊", "A main corridor");
    const p = town.plot(hover.x, hover.y);
    if (p.held) return `${plotName(p.x, p.y)} · ${p.mine ? tr("你的", "yours") : p.owner}${p.held.ask > 0n ? tr(` · 要价 ${town.landFmt(p.held.ask)} ${town.landSym}`, ` · asking ${town.landFmt(p.held.ask)} ${town.landSym}`) : ""}`;
    if (p.price === null) return `${plotName(p.x, p.y)} · ${tr("公共的中心区", "the public centre")}`;
    return `${plotName(p.x, p.y)} · ${town.landFmt(p.price)} ${town.landSym}`;
  })();
  return (
    <div>
      <canvas ref={canvas} width={736} height={736} role="img" aria-label={tr("整层楼的房间价格图", "Room prices across the floor")}
        onPointerMove={e => setHover(cellAt(e))} onPointerLeave={() => setHover(null)}
        onClick={e => { const c = cellAt(e); if (c && c.x && c.y) onGo(c.x, c.y); }}
        className="block aspect-square w-full cursor-crosshair rounded-xl border-2 border-ink" />
      <div className="num mt-1 min-h-[18px] truncate text-[12px] text-ink-2">{tip}</div>
      <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-mute">
        <span className="inline-flex items-center gap-1"><span className="h-2 w-10 rounded-sm" style={{ background: `linear-gradient(90deg, ${cssColor(heatColor(1))}, ${cssColor(heatColor(0.5))}, ${cssColor(heatColor(0))})` }} />{tr("贵 → 便宜", "dear → cheap")}</span>
        <span className="inline-flex items-center gap-1"><span className="size-2 border border-card bg-ink" />{tr("有主人", "held")}</span>
        <span className="inline-flex items-center gap-1"><span className="size-2 border border-ink bg-card" />{tr("你的", "yours")}</span>
        <span className="inline-flex items-center gap-1"><span className="size-2 bg-seal" />{tr("在卖", "for sale")}</span>
      </div>
    </div>
  );
}

/**
 * The land: what it costs ring by ring (the closer to the centre, the dearer), the island on one map, the plots you
 * hold and the ones their owners offer. Buying and building happen on a plot's own card, where your account confirms.
 */
export function LandPanel({ town, scene, onPick }: Common) {
  const rules = town.landRules, land = town.land;
  const first = rules.centerRadius + 1, floorAt = floorRing(rules);
  const $ = (v: bigint | null) => (v === null ? "—" : `${town.landFmt(v)} ${town.landSym}`);
  const go = (x: number, y: number) => { scene?.lookAtPlot(x, y); onPick({ kind: "plot", id: `${x},${y}` }); };
  const tally = new Map(ringTally(land).map(r => [r.ring, r.held]));
  const rings: number[] = [];
  for (let ring = first; ring <= floorAt; ring++) rings.push(ring);
  // the floor price runs from its first ring to the shore: one row for all of them
  let outerHeld = 0, outerAll = 0;
  for (let ring = floorAt; ring <= rules.maxRadius; ring++) { outerHeld += tally.get(ring) ?? 0; outerAll += plotsInRing(ring); }
  const sale = plotsForSale(land);
  const builtOn = (p: { kind: 0 | 1 | 2; ref: string }) => (p.kind === 2 ? town.listingName(p.ref) : p.kind === 1 ? town.baseName(p.ref) : tr("空房间", "empty"));
  const freeIn = (ring: number) => {
    for (let r = ring; r <= (ring === floorAt ? rules.maxRadius : ring); r++) { const f = freePlotIn(town, r); if (f) return f; }
    return null;
  };
  return (
    <>
      <div className="rounded-xl border-2 border-ink bg-paper p-3" style={{ borderLeftWidth: 8, borderLeftColor: cssColor(heatColor(1)) }}>
        <div className="text-[15px] font-bold">{tr("越靠近大厅，房间越贵", "The closer to the hall, the dearer the room")}</div>
        <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{tr(
          `办公室从中间的大厅一环一环往外铺开。最里面 ${rules.centerRadius} 环是公共的大厅；第 ${first} 环一间房间 ${$(ringPrice(first, rules))}，每往外一环便宜 ${100 - rules.decayBps / 100}%，从第 ${floorAt} 环到第 ${rules.maxRadius} 环都是 ${$(BigInt(rules.floorPrice))}。`,
          `The office spreads out from the hall in the middle, ring by ring. The innermost ${rules.centerRadius} rings are the public hall; a room in ring ${first} costs ${$(ringPrice(first, rules))}, every ring further out is ${100 - rules.decayBps / 100}% cheaper, and from ring ${floorAt} out to ring ${rules.maxRadius} it is ${$(BigInt(rules.floorPrice))}.`)}</p>
        <p className="mt-1 text-[12px] leading-relaxed text-mute">{tr("这个面板开着的时候，地图上的房间会按价格上色，标出每一环的价格和出售牌。点一间房间就能看价格和下手；买下的房间记在你的账户名下。", "While this panel is open the rooms on the map are tinted by price, with each ring's price and the for-sale signs. Click a room to see its price and act; a room you buy is recorded under your account.")}</p>
      </div>
      {town.demo && <p className="text-[12.5px] leading-relaxed text-wait">{tr("正在放录像：录像里的房间不能买卖。", "Playing the recording: its rooms cannot be bought or sold.")}</p>}
      {!town.demo && !town.landRegistry && <p className="text-[12.5px] leading-relaxed text-wait">{town.services.world.ok === false
        ? tr("世界服务没有回应，暂时读不到房间登记：下面只有价格。", "The world's service does not answer, so the room registry cannot be read: only prices are shown.")
        : tr("当前环境未启用房间登记台账：下面只有价格，暂时买不了。", "This environment has no room registry yet: prices only, nothing can be bought for now.")}</p>}

      <IslandMap town={town} onGo={go} />

      <div>
        <div className="mb-1 flex items-baseline justify-between text-[12px] font-bold text-mute"><span>{tr("我的房间", "My rooms")}</span><span className="num font-normal">{town.myPlots.length}</span></div>
        {town.myPlots.length === 0 && <p className="text-[12.5px] leading-relaxed text-ink-2">{town.viewer.user || !town.viewer.visitor ? tr("还没有。在地图上挑一间没主人的房间，点它就能买。", "None yet. Pick a room nobody holds on the map and click it to buy.") : tr("登录后买的房间会列在这里。", "Rooms you buy after signing in are listed here.")}</p>}
        {town.myPlots.map(p => (
          <button key={p.key} type="button" onClick={() => go(p.x, p.y)} className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left text-[12.5px] hover:bg-rule">
            <span className="shrink-0 font-semibold">{plotName(p.x, p.y)}</span>
            <span className="min-w-0 flex-1 truncate text-right text-mute">{builtOn(p)}</span>
            {p.ask > 0n && <Tag tone="seal">{tr(`要价 ${town.landFmt(p.ask)}`, `asking ${town.landFmt(p.ask)}`)}</Tag>}
          </button>
        ))}
      </div>

      <div>
        <div className="mb-1 flex items-baseline justify-between text-[12px] font-bold text-mute"><span>{tr("每一环的价格", "Price by ring")}</span><span className="font-normal">{tr("点一环，去看那里的空房间", "click a ring to see free rooms there")}</span></div>
        <div className="grid grid-cols-2 gap-1">
          {rings.map(ring => {
            const last = ring === floorAt && floorAt < rules.maxRadius;
            const held = last ? outerHeld : tally.get(ring) ?? 0, all = last ? outerAll : plotsInRing(ring);
            return (
              <button key={ring} type="button" disabled={held >= all} onClick={() => { const f = freeIn(ring); if (f) go(f.x, f.y); }}
                className="flex items-center gap-2 rounded-lg border border-line bg-paper py-1 pl-2 pr-2 text-left text-[12px] hover:border-ink disabled:opacity-50" style={{ borderLeftWidth: 6, borderLeftColor: cssColor(heatColor(town.ringHeat(ring) ?? 0)) }}>
                <span className="shrink-0">{last ? tr(`第 ${ring}–${rules.maxRadius} 环`, `Rings ${ring}–${rules.maxRadius}`) : tr(`第 ${ring} 环`, `Ring ${ring}`)}</span>
                <span className="num min-w-0 flex-1 text-right font-semibold" title={`${town.landFmt(ringPrice(ring, rules) ?? 0n)} ${town.landSym}`}>{town.landBrief(ringPrice(ring, rules) ?? 0n)}</span>
                <span className="num shrink-0 text-[11px] text-mute" title={tr("已有主人 / 这一环共有", "held / plots in this ring")}>{held}/{all}</span>
              </button>
            );
          })}
        </div>
        <p className="mt-1 text-[11px] text-mute">{tr(`单位 ${town.landSym}；右边是已经有主人的块数。`, `In ${town.landSym}; on the right, how many plots are already held.`)}</p>
      </div>

      <div>
        <div className="mb-1 flex items-baseline justify-between text-[12px] font-bold text-mute"><span>{tr("主人在卖的房间", "Offered by their owners")}</span><span className="num font-normal">{sale.length}</span></div>
        {sale.length === 0 && <p className="text-[12.5px] text-mute">{tr("现在没有人挂牌。", "Nobody is offering a plot right now.")}</p>}
        {sale.slice(0, 20).map(p => (
          <button key={p.key} type="button" onClick={() => go(p.x, p.y)} className="flex w-full items-center justify-between gap-2 rounded-lg px-1.5 py-1 text-left text-[12.5px] hover:bg-rule">
            <span className="shrink-0 font-semibold">{plotName(p.x, p.y)}</span>
            <span className="min-w-0 flex-1 truncate text-right text-mute">{town.holderName(p.owner)}</span>
            <span className="num shrink-0 font-semibold text-seal">{$(p.ask)}</span>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-1.5">
        <Chip k={tr("有主人的房间", "Rooms held")} v={String(land.plots.size)} />
        <Chip k={tr("物业的房间收入", "The building's income from rooms")} v={$(land.income)} />
        <Chip k={tr("转手", "Resales")} v={String(land.resales)} />
      </div>
    </>
  );
}

// ─────────────── the hosted agent, for its owner ───────────────

export function InboxPanel({ town, running, notice, onAnswer }: { town: TownModel; running: string | null; notice: string | null; onAnswer: (s: Suggestion, yes: boolean) => void }) {
  const life = town.life;
  const inbox = life?.suggestions ?? [];
  const name = town.baseName(town.hosted);
  return (
    <>
      {notice && (
        <div className="rounded-lg border border-seal-deep/40 bg-seal/10 px-3 py-2 text-[12.5px] text-seal-deep">
          <div>{notice}</div>
          {/备付金|余额不足|Insufficient/i.test(notice) && (
            <button
              type="button"
              onClick={() => navigate("/agent")}
              className="mt-1.5 inline-flex items-center rounded-md border border-seal bg-paper px-2.5 py-0.5 text-[12px] font-semibold text-seal-deep hover:bg-seal/15"
            >
              {tr("去预授权额度卡充值 →", "Top up pre-auth card →")}
            </button>
          )}
        </div>
      )}
      {inbox.length === 0 && <p className="py-6 text-center text-[13px] text-mute">{life?.visitor ? tr("建议只有主人能看。先在下面的对话里登录。", "Only the owner can see suggestions. Sign in first, in the chat below.") : life ? tr(`现在没有建议。${name} 逛一圈回家后会带回来。`, `No suggestions right now. ${name} brings them home after a round in town.`) : tr("Agent 服务未连接（本地请运行 npm run local）", "Agent service not connected (locally, run npm run local)")}</p>}
      {inbox.map(s => (
        <div key={s.id} className="rounded-xl border-2 border-ink bg-paper p-3" style={{ borderLeftWidth: 8, borderLeftColor: TONE[s.tone] }}>
          <div className="text-[14px] font-bold leading-snug">{pick(s.title)}</div>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-2">{pick(s.body)}</p>
          <div className="mt-2 flex flex-wrap gap-1.5">{s.evidence.map(([k, v], i) => <Chip key={i} k={pick(k)} v={typeof v === "string" ? v : pick(v as Bi)} />)}</div>
          <div className="mt-3 flex items-center gap-2">
            <GButton tone="seal" busy={running === s.id || s.status === "running"} disabled={!!running} onClick={() => onAnswer(s, true)}>{pick(s.cta)}</GButton>
            <GButton tone="ghost" disabled={!!running} onClick={() => onAnswer(s, false)}>{tr("先不用", "Not now")}</GButton>
            {s.action.client && <span className="text-[11px] text-mute">{tr("需要主人签名", "needs the owner's signature")}</span>}
          </div>
        </div>
      ))}
      {!!life?.history.length && <div className="pt-1 text-[12px] font-bold text-mute">{tr("处理过的", "Handled")}</div>}
      {life?.history.map(s => (
        <div key={s.id} className="rounded-lg border border-line bg-paper px-3 py-2 text-[12.5px]">
          <div className="font-semibold text-ink-2">{pick(s.title)}</div>
          <div className={s.status === "done" ? "text-ok" : "text-mute"}>{s.status === "done" ? pick(s.result) : tr("没采纳", "Passed")}</div>
        </div>
      ))}
    </>
  );
}
