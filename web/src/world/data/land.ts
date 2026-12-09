// The open world's land and the people in it, from their sources (docs/GAME.md §3):
//   land registry    every plot event (shell/lib/land.ts); which registry this network has comes from the
//                    world's service (GET /config)
//   world's service  which account each wallet is on (GET /directory): a plot shows its owner's name, not an
//                    address; which agents are at work right now (GET /presence)
// A network with no land registry, or a world's service that does not answer, leaves the market exactly as it is:
// shops keep their pitches, agents stay at the inn, and nothing can be claimed.
import type { Address, LedgerEvent } from "../../shell/lib/ledger";
import { usePoll } from "../../shell/lib/hooks";
import { getLandEvents, landConfig } from "../../shell/lib/land";
import { worldCall } from "../../shell/lib/user";
import { DEFAULT_RULES, DEMO_LAND, type LandRules } from "../lib/land";

/** Who a wallet belongs to in the world: the account's public name and look. Keyed by wallet, lowercase. */
export type Directory = Record<string, { id: string; name: string; hero: number }>;
export type LandSource = {
  /** every event of the land registry so far, oldest first (the recording brings its own) */
  events: LedgerEvent[];
  /** null until they have been read once */
  loaded: boolean;
  /** this network's registry; null when it has none, or nobody can say (the world's service is down) */
  registry: { address: Address; settleAsset: Address } | null;
  rules: LandRules;
  directory: Directory;
  /** whether the world's service answers: null while asking, or in the recording */
  service: { ok: boolean | null; error: string | null };
  refresh: () => void;
};

const NO_EVENTS: LedgerEvent[] = [], NOBODY: Directory = {};

/** The land and who is who, polled at the pace they change. In the recording: the recording's land, and nobody. */
export function useLandSource(demo: boolean): LandSource {
  const config = usePoll(() => landConfig(), [], 60_000);
  const events = usePoll(() => getLandEvents(), [], 2500);
  const directory = usePoll(() => worldCall<{ people: Directory }>("/directory").then(r => r.people), [], 20_000);
  if (demo) return { events: DEMO_LAND, loaded: true, registry: null, rules: DEFAULT_RULES, directory: NOBODY, service: { ok: null, error: null }, refresh: () => {} };
  const regAddress = config.data ? (config.data.address || (config.data as { id?: Address }).id || "") : "";
  return {
    events: events.data ?? NO_EVENTS,
    loaded: events.data !== null || (!events.loading && !config.loading),
    registry: config.data && regAddress ? { address: regAddress, settleAsset: config.data.settleAsset } : null,
    rules: config.data?.rules ?? DEFAULT_RULES,
    directory: directory.data ?? NOBODY,
    service: { ok: directory.error ? false : directory.data ? true : null, error: directory.error },
    refresh: () => { events.refresh(); directory.refresh(); },
  };
}

/** An agent that is working right now, as its own service tells the world: the kind of work, never what it is. */
export type Working = { id: string; doing: string; since: number };
/** Which agents are at work right now, as the world's service heard it from their own services. */
export const readWorking = () => worldCall<{ agents?: Working[] }>("/presence").then(r => r.agents ?? []);
