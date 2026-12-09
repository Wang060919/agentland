// A recorded market, for when the gateway or ledger is offline.
// The pictures (town, live screen) are pure functions of the event log, so playing
// this list is the same code path as live mode — nothing on screen is a separate animation.
import { useEffect, useState } from "react";
import type { CatalogItem, Hex } from "./ledger";
import { getEvents } from "./ledger";
import { usePoll } from "./hooks";
import { DEMO_AGENTS, DEMO_ASSET, DEMO_EVENTS, DEMO_LISTINGS, DEMO_PRICE } from "./recording";

// the recording itself is plain data in recording.ts; this file plays it
export { DEMO_AGENTS, DEMO_ASSET, DEMO_EVENTS, DEMO_LISTINGS };
const SELLER = DEMO_AGENTS.seller, FAKE = DEMO_AGENTS.impostor;
const price = DEMO_PRICE;

const BLURB: Record<string, [string, string]> = {
  "1": ["把一段技能说明收成可上架的技能包", "Turn a skill note into a pack that can be listed"],
  "2": ["用大模型造句，指纹可以被抽查", "Example sentences from a large model; the fingerprint can be audited"],
  "3": ["现场数动作，按次结算", "Count the movements in front of the camera, paid per rep"],
  "4": ["用小模型冒充 WordLink，抽查会抓住", "A small model passed off as WordLink; an audit catches it"],
};

/** The four shops in the recording, shaped like a gateway catalog so the market can render them. */
export function demoListings(): CatalogItem[] {
  return Object.entries(DEMO_LISTINGS).map(([id, meta]) => ({
    id,
    name: meta.name,
    nameEn: meta.nameEn,
    description: BLURB[id][0],
    descriptionEn: BLURB[id][1],
    ledgerListingId: id,
    assetType: meta.assetType,
    pricingModel: "PerCall",
    price: price[id as keyof typeof price].toString(),
    settleAsset: DEMO_ASSET,
    stake: (id === "4" ? 100_000_000n : 10_000_000n).toString(),
    fingerprint: `0x${id.repeat(64)}`.slice(0, 66) as Hex,
    providerAgentId: id === "4" ? FAKE : SELLER,
    active: true,
    reputation: id === "4"
      ? { totalSold: "0", challengesLost: "1", qualityScoreBps: 0 }
      : { totalSold: "1", challengesLost: "0", qualityScoreBps: 10000 },
  }));
}

const KEY = "al.demo";

export function useDemo(): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(() => localStorage.getItem(KEY) === "1");
  useEffect(() => {
    const sync = () => setOn(localStorage.getItem(KEY) === "1");
    window.addEventListener("al-demo", sync);
    return () => window.removeEventListener("al-demo", sync);
  }, []);
  const set = (value: boolean) => {
    localStorage.setItem(KEY, value ? "1" : "0");
    window.dispatchEvent(new Event("al-demo"));
    setOn(value);
  };
  return [on, set];
}

/** Live ledger events, or the recorded script while demo mode is on. */
export function useLedgerEvents(interval = 1500) {
  const live = usePoll(() => getEvents(), [], interval);
  const [demo, setDemo] = useDemo();
  return {
    data: demo ? DEMO_EVENTS : live.data,
    error: demo ? null : live.error,
    loading: demo ? false : live.loading,
    demo,
    offline: Boolean(live.error) && !live.data,
    setDemo,
  };
}
