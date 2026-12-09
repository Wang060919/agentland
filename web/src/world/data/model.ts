// The world for one viewer (docs/GAME.md §2): what each agent and shop is called, who owns what, which of them are
// "yours", how two agents stand with each other, what the services add to each shop, and who holds which land.
// The scene and the HUD both read this one object, so a name or a "yours" never differs between the map and the cards.
import { useMemo } from "react";
import { CNY_ASSET, assetMeta, formatAmount, lname, sameAccount, short, type Address, type CatalogItem, type LedgerEvent } from "../../shell/lib/ledger";
import { DEMO_AGENTS, DEMO_ASSET, DEMO_LISTINGS } from "../../shell/lib/demo";
import { HOSTED_AGENT, useAccount, useOwners } from "../../shell/lib/account";
import { AUDITOR_AGENT_ID, type Audit } from "../../shell/lib/auditor";
import { pick, tr } from "../../shell/lib/i18n";
import { useUser } from "../../shell/lib/user";
import { listingArt } from "../../shell/lib/faces";
import { GATEWAY_URL } from "../../shell/lib/config";
import { useIdentity } from "../../shell/lib/identity";
import { useProfile } from "../../agent/lib/profile";
import { useHosted, useTalkingTo } from "../../agent/lib/hosted";
import type { RemoteTask } from "../../agent/lib/chat";
import { agentsIn, bondOf, relation, type Bond, type World } from "../lib/world";
import { ownable, plotKey, plotsOf, ringOf, ringPrice, type LPlot, type Land } from "../lib/land";
import type { Names } from "../lib/worldText";
import type { AgentInfo, PlotInfo, ShopInfo } from "../game/WorldScene";
import { useHostedJobs, useListingRecords, type ListingRecord, type Service, type ServiceName, type useTownSources } from "./feed";
import type { LandSource } from "./land";

export const AUDITOR = String(AUDITOR_AGENT_ID);
export { HOSTED_AGENT };
type Sources = ReturnType<typeof useTownSources>;

export type TownModel = ReturnType<typeof useTownModel>;

/** A plot as the HUD shows it: held by somebody or still the world's to sell. */
export type PlotView = {
  key: string; x: number; y: number; ring: number;
  /** what the registry says about it; undefined while nobody holds it */
  held: LPlot | undefined;
  /** somebody could hold it (not the public centre, not a boulevard, not beyond the edge) */
  ownable: boolean;
  /** what the world sells a plot in this ring for; null where nothing is sold */
  price: bigint | null;
  mine: boolean;
  owner: string | null;
};

export function useTownModel(src: Sources, world: World, landSrc: LandSource, land: Land) {
  const account = useAccount();
  const identity = useIdentity();
  const profile = useProfile();
  const signedIn = useUser();
  const demo = src.events.demo;
  const talking = useTalkingTo();
  const runHere = useHosted();
  // the recording brings its own hosted agent and auditor (their numbers on this chain may be somebody else's)
  // `hosted`: the agent this page talks to, the viewer's own once it is enabled here, else Dotti (agent/lib/hosted.ts)
  const hosted: string = demo ? DEMO_AGENTS.hosted : talking;
  // the platform's own agent: Dotti, the island's guide
  const dotti: string = demo ? DEMO_AGENTS.hosted : HOSTED_AGENT;
  const auditor: string = demo ? DEMO_AGENTS.auditor : AUDITOR;
  // the recording has its own listings and agents: the same numbers on the live chain are somebody else's
  const catalog = demo ? undefined : src.catalog.data;
  const life = src.life.data ?? null;
  const ids = useMemo(() => [...world.agents].sort((a, b) => Number(a) - Number(b)), [world]);
  const ownerOf = useOwners(demo ? [] : ids);
  // every listing published so far, also those the replay has not reached yet: a new shop's name is known when it opens
  const allEvents = src.events.data;
  const listingIds = useMemo(() => [...new Set((allEvents ?? []).filter(e => e.name === "ListingPublished" && e.args?.listingId !== undefined).map(e => String(e.args.listingId)))], [allEvents]);
  const records = useListingRecords(demo ? [] : listingIds);
  const hostedListings = useMemo(() => new Set((catalog?.listings ?? []).filter(l => l.custom?.kind === "agent" && l.ledgerListingId).map(l => String(l.ledgerListingId))), [catalog]);
  const jobs = useHostedJobs(world, hostedListings);

  const settleAsset = catalog?.listings.find(l => l.settleAsset)?.settleAsset || (demo ? DEMO_ASSET : CNY_ASSET);
  const sym = assetMeta(settleAsset).symbol;
  const fmt = (v: bigint | string) => formatAmount(v, settleAsset, false);
  const me = account.address;
  const mine = (id?: string | null) => !demo && account.mine(id);
  // who is signed in to the world, and every wallet that is theirs: the one they act with, and those on the account
  const user = demo ? null : signedIn.user;
  const walletKey = `${demo ? "" : me ?? ""}|${(user?.wallets ?? []).map(w => w.address).join()}`.toLowerCase();
  const myWallets = useMemo(() => new Set(walletKey.split(/[|,]/).filter(Boolean)), [walletKey]);
  const directory = landSrc.directory;

  // who owns which agent, by wallet
  const ownedBy = new Map<string, string[]>();
  for (const id of ids) { const o = ownerOf(id); if (o) ownedBy.set(o.toLowerCase(), [...(ownedBy.get(o.toLowerCase()) ?? []), id]); }
  const platform = world.platform ?? src.params.data?.platform ?? null;
  const sessionWallet = life?.wallet ?? identity.agentAddress ?? null;

  const cat = (listingId: string): CatalogItem | undefined => catalog?.byLedgerId.get(listingId);
  const listingName = (id?: string) => {
    if (!id) return tr("某家店", "a shop");
    return lname(demo ? DEMO_LISTINGS[id] : cat(id) ?? records.get(id)) || tr(`${id} 号商品`, `Listing ${id}`);
  };
  /** Whether a listing's own name is known yet: from the gateway's catalog, or as it was registered in the ledger. */
  const named = (id: string) => demo || !!cat(id) || !!(records.get(id)?.name || records.get(id)?.nameEn);
  /** An agent's own name: the hosted one has a name its owner gave it, the platform's auditor its job, the rest a number. */
  const hostedName = (id: string) => (demo ? undefined : runHere.agents.find(a => a.id === id)?.name);
  const baseName = (id: string) => (id === hosted ? profile.name || hostedName(id) || "Dotti" : id === auditor ? tr("平台抽查员", "Platform auditor") : hostedName(id) ?? `Agent #${id}`);
  /** In news and cards: the same, marked when it is yours. */
  const agentName = (id?: string) => (!id ? tr("某个 Agent", "an agent") : mine(id) ? tr(`${baseName(id)}（你的）`, `${baseName(id)} (yours)`) : baseName(id));
  const accountName = (address: string) => {
    if (sameAccount(address, me)) return tr("你", "you");
    if (sameAccount(address, platform)) return tr("平台", "the platform");
    if (sameAccount(address, sessionWallet)) return tr(`${baseName(hosted)} 的托管结算账户`, `${baseName(hosted)}'s escrow account`);
    const known = directory[address.toLowerCase()];
    if (known) return known.name;
    const owned = ownedBy.get(address.toLowerCase());
    if (owned?.length) return tr(`${baseName(owned[0])} 的主人`, `${baseName(owned[0])}'s owner`);
    for (const [id, r] of records) if (sameAccount(r.provider, address)) return tr(`${listingName(id)} 的卖家`, `the seller of ${listingName(id)}`);
    return short(address);
  };
  const names: Names = { listing: listingName, agent: agentName, account: accountName, fmt, sym };

  // the hosted agent's exploration is its owner's view of the town; everybody else sees every shop
  const fog = !demo && !!life && mine(hosted);
  const known = (listingId: string) => { if (!fog || !life) return true; const c = cat(listingId); return !c || life.discovered[c.id] !== undefined; };

  // the platform's audits, latest per listing (the auditor names listings by their catalog id)
  const audits = useMemo(() => {
    const m = new Map<string, Audit>();
    if (demo) return m;
    for (const a of src.audits.data?.audits ?? []) {
      const ledgerId = catalog?.listings.find(l => l.id === a.listingId)?.ledgerListingId;
      if (!ledgerId) continue;
      const prev = m.get(String(ledgerId));
      if (!prev || prev.at <= a.at) m.set(String(ledgerId), a);
    }
    return m;
  }, [src.audits.data, catalog, demo]);
  const probeSet = (listingId: string) => { const c = cat(listingId); return c ? src.audits.data?.sets.find(s => s.listingId === c.id) : undefined; };

  /** Jobs a hosted agent is running at this shop right now (public progress only). */
  const jobsAt = (listingId: string): (RemoteTask & { orderId: string })[] => {
    const out: (RemoteTask & { orderId: string })[] = [];
    for (const o of world.orders.values()) if (o.listing === listingId && o.status === "open") { const j = jobs.get(o.id); if (j) out.push({ ...j, orderId: o.id }); }
    return out;
  };
  const workLine = (j: RemoteTask) => {
    const last = j.steps.at(-1);
    const text = last ? pick(last.label) : tr("开工", "starting");
    return `⚙ ${j.steps.length}/${j.maxSteps} ${text.length > 34 ? `${text.slice(0, 34)}…` : text}`;
  };

  const ownerPaid = useMemo(() => { const s = new Set<string>(); for (const o of world.orders.values()) if (o.operator === "owner") s.add(o.buyer); return s; }, [world]);

  const shopInfo = (id: string): ShopInfo => {
    const l = world.listings.get(id)!;
    const c = cat(id);
    const rec = records.get(id);
    const yours = mine(l.seller) || (!demo && sameAccount(rec?.provider, me));
    const partner = !yours && !demo && sameAccount(rec?.collaborator, me);
    const running = jobsAt(id).find(j => j.status === "running");
    const audit = audits.get(id)?.status;
    return {
      name: listingName(id),
      known: yours || known(id),
      mine: yours,
      partner,
      online: typeof c?.custom?.online === "boolean" ? c.custom.online : c?.custom?.nodeId ? false : null,
      work: running ? workLine(running) : null,
      art: listingArt(c?.id, l.assetType),
      remoteArt: c?.art ? { key: `listing_art_${c.id}_${c.art.split("v=")[1] ?? ""}`, src: `${GATEWAY_URL}${c.art}` } : null,
      audit: audit === "passed" ? "passed" : audit === "slashed" ? "slashed" : null,
    };
  };
  const budgetText = (id: string) => {
    const b = world.buyers.get(id);
    if (!b) return "";
    const left = b.total > b.spent ? b.total - b.spent : 0n;
    if (b.hasMandate) return tr(`预算 ${fmt(left)} / ${fmt(b.total)}`, `budget ${fmt(left)} / ${fmt(b.total)}`);
    if (b.revoked) return tr("预算已撤销", "budget revoked");
    return ownerPaid.has(id) ? tr("主人直接付款", "its owner pays") : tr("没有预算", "no budget");
  };
  const agentInfo = (id: string): AgentInfo => ({ name: baseName(id), mine: mine(id) });
  const bond = (buyer: string, seller: string): Bond => bondOf(relation(world, buyer, seller));
  /** Where an account's money lands in town: an agent it owns, a shop it runs, or the hosted agent for its session account. */
  const placeOf = (address: string) => {
    const owned = ownedBy.get(address.toLowerCase());
    if (owned?.length) return { agent: owned.find(id => world.buyers.has(id)) ?? owned[0] };
    for (const [id, r] of records) if (sameAccount(r.provider, address)) return { listing: id };
    if (sameAccount(address, sessionWallet)) return { agent: hosted };
    return null;
  };
  const partnerOf = (listingId: string) => records.get(listingId)?.collaborator ?? null;
  /** The news is about you: one of your agents, your account, or a shop whose income you share. */
  const involvesMe = (e: LedgerEvent, w: World) => {
    if (demo || !me) return false;
    if (agentsIn(e, w).some(id => account.agents.includes(id))) return true;
    const a = e.args ?? {};
    if ([a.account, a.operator, a.payer, a.challenger].some(x => typeof x === "string" && sameAccount(x, me))) return true;
    const lid = a.listingId !== undefined ? String(a.listingId) : a.orderId !== undefined ? w.orders.get(String(a.orderId))?.listing : undefined;
    return !!lid && sameAccount(records.get(lid)?.collaborator, me);
  };
  // ── the land: who holds what, what it costs, what the viewer could build
  const rules = landSrc.rules;
  // land is paid for in the exchange's settlement asset (shown right even while the gateway, which names it, is down)
  const landAsset = landSrc.registry?.settleAsset || settleAsset || DEMO_ASSET;
  const landFmt = (v: bigint | string) => formatAmount(v, landAsset, false);
  const landSym = assetMeta(landAsset).symbol;
  /** A price for a sign or a table: two decimals at most (a plot's own card has the exact figure). */
  const landBrief = (v: bigint) => {
    const unit = 10n ** BigInt(assetMeta(landAsset).decimals), cents = (v * 100n + unit / 2n) / unit;
    return `${(cents / 100n).toLocaleString("en-US")}${cents % 100n ? `.${String(cents % 100n).padStart(2, "0").replace(/0$/, "")}` : ""}`;
  };
  const isMine = (address?: string | null) => !!address && myWallets.has(address.toLowerCase());
  const holderName = (address: string) => (isMine(address) ? tr("你", "You") : accountName(address));
  const plotInfos: PlotInfo[] = [...land.plots.values()].map(p => ({ key: p.key, x: p.x, y: p.y, kind: p.kind, ref: p.ref, mine: isMine(p.owner), owner: holderName(p.owner), ask: p.ask > 0n ? landFmt(p.ask) : null }));
  const plot = (x: number, y: number): PlotView => {
    const key = plotKey(x, y), held = land.plots.get(key), ring = ringOf(x, y);
    return { key, x, y, ring, held, ownable: ownable(x, y, rules), price: ringPrice(ring, rules), mine: isMine(held?.owner), owner: held ? holderName(held.owner) : null };
  };
  const ringText = (ring: number, brief: boolean) => {
    const price = ringPrice(ring, rules);
    return price === null ? "" : brief ? landBrief(price) : tr(`第 ${ring} 环 · ${landBrief(price)}`, `Ring ${ring} · ${landBrief(price)}`);
  };
  /** How dear a ring is, from 0 (the floor price) to 1 (next to the centre), on the scale prices fall on. */
  const ringHeat = (ring: number) => {
    const price = ringPrice(ring, rules);
    if (price === null) return null;
    const base = Number(BigInt(rules.basePrice)), floor = Math.max(1, Number(BigInt(rules.floorPrice)));
    return base > floor ? Math.log(Number(price) / floor) / Math.log(base / floor) : 0;
  };
  /** What the account the viewer acts with could build: a shop for a listing it published, a home for an agent it owns. */
  const myListings = demo || !me ? [] : [...world.listings.keys()].filter(id => sameAccount(records.get(id)?.provider, me));
  /** Is this piece of land news the viewer's own doing? Building and asking name only the plot: they are its owner's. */
  const landNews = (e: LedgerEvent) => {
    if (demo) return false;
    const a = e.args ?? {};
    if ([a.owner, a.from, a.to].some(x => typeof x === "string" && isMine(x))) return true;
    return (e.name === "PlotBuilt" || e.name === "PlotAsk") && isMine(land.plots.get(plotKey(Number(a.x), Number(a.y)))?.owner);
  };

  /** Where the hosted agent's own life puts it when it has no order open: home, the plaza, or a shop it is visiting. */
  const spot = (at: string | undefined) => (!at ? null : at === "home" || at === "plaza" ? at : catalog?.listings.find(l => l.id === at)?.ledgerListingId ?? null);
  const lifeAt = !demo && life ? spot(life.activity.at) : null;
  /** The same for any agent this site runs: what it shows everybody (GET /agents). One that is asleep stays at home. */
  const lifeOf = (id: string) => (id === hosted ? lifeAt : demo ? null : spot(runHere.agents.find(a => a.id === id && !a.asleep)?.activity?.at));

  return {
    world, demo, fmt, sym, catalog, life, records, audits, jobs,
    services: { ...src.services, world: landSrc.service } as Record<ServiceName, Service>,
    exchange: src.exchange.data ?? null, params: src.params.data ?? null, probeSets: src.audits.data?.sets ?? [],
    viewer: { address: me, agents: demo ? [] : account.agents, current: demo ? null : account.current, ready: account.ready, error: account.error, visitor: !me, user, worldReady: signedIn.ready, worldOffline: signedIn.offline },
    account, identity, profile, platform, sessionWallet,
    hosted, dotti, runHere, auditor, hostedOwned: mine(hosted), fog,
    mine, ownerOf: (id: string): Address | null | undefined => (demo ? undefined : ownerOf(id)), ownedBy,
    cat, listingName, named, baseName, agentName, accountName, names, known, probeSet, jobsAt, workLine,
    shopInfo, agentInfo, budgetText, bond, placeOf, partnerOf, involvesMe, lifeAt, lifeOf,
    record: (id: string): ListingRecord | undefined => records.get(id),
    land, landRules: rules, landRegistry: demo ? null : landSrc.registry, landLoaded: landSrc.loaded, refreshLand: landSrc.refresh, landFmt, landBrief, landSym, landNames: { ...names, fmt: landFmt, sym: landSym } as Names,
    directory, myWallets, isMine, holderName, plotInfos, plot, myPlots: plotsOf(land, myWallets), myListings, ringText, ringHeat, landNews,
  };
}
