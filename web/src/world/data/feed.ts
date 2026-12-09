// Everything the town shows, from every backend (docs/GAME.md §3):
//   ledger         every exchange event; each listing's record (getListing: account, collaborator, splits);
//                  who owns which agent (identity registry, shell/lib/account.tsx)
//   gateway        listing names, compute-node status (GET /listings) and hosted jobs' progress (GET /tasks/:orderId)
//   agent service  the hosted agent's life, look and decisions (GET /life, /profile, /decisions)
//   auditor        question banks and audits (GET /audits)
//   land registry, world's service   the land and the people in it: data/land.ts
// Each source says whether it answered, so the town can tell what it cannot show right now.
import { useEffect, useState } from "react";
import { GATEWAY_URL } from "../../shell/lib/config";
import { getExchange, isZeroAccount, read, type Address } from "../../shell/lib/ledger";
import { loadCatalog } from "../../shell/lib/data";
import { usePoll } from "../../shell/lib/hooks";
import { useLedgerEvents } from "../../shell/lib/demo";
import { listAudits } from "../../shell/lib/auditor";
import { getLife } from "../../agent/lib/life";
import { useTalkingTo } from "../../agent/lib/hosted";
import { listDecisions } from "../../agent/lib/tasks";
import { ownerReady, useAgentAuth } from "../../agent/lib/agentAuth";
import type { RemoteTask } from "../../agent/lib/chat";
import type { World } from "../lib/world";

export type Service = { ok: boolean | null; error: string | null };
export type ServiceName = "chain" | "gateway" | "agent" | "auditor" | "world";

const state = (data: unknown, error: string | null): Service => ({ ok: error ? false : data != null ? true : null, error });

/** The town's sources, each polled at the pace it changes. */
export function useTownSources() {
  const events = useLedgerEvents(1500);
  const catalog = usePoll(loadCatalog, [], 8000);
  // the agent this page talks to (agent/lib/hosted.ts): asked afresh when that changes
  const talking = useTalkingTo();
  const life = usePoll(() => getLife(), [talking], 1500);
  const auth = useAgentAuth();
  // the hosted agent's decisions are its owner's to read; everybody else gets null without asking
  const decisions = usePoll(() => (ownerReady() ? listDecisions() : Promise.resolve(null)), [auth.session?.token, auth.session?.role, auth.notOwner, talking], 2500);
  const audits = usePoll(() => listAudits(), [], 6000);
  const exchange = usePoll(getExchange, [], 0);
  // the exchange's own settings: who the platform is and the stake rules (events only say when they change)
  const params = usePoll(async () => ({
    platform: await read<Address>("platform"),
    minStakeMultiplier: 0,
    slashMultiplier: 2,
  }), [], 60_000);
  const services: Record<Exclude<ServiceName, "world">, Service> = {
    chain: events.demo ? { ok: null, error: null } : state(events.data, events.error),
    gateway: state(catalog.data, catalog.error),
    agent: state(life.data, life.error),
    auditor: state(audits.data, audits.error),
  };
  return { events, catalog, life, decisions, audits, exchange, params, services };
}

// ─────────────── each listing's ledger record ───────────────

/**
 * What a listing's event does not say: the name it was published with, whose account published it, who shares its
 * income, and how it is split. The name is there before the gateway's catalog has the listing.
 */
export type ListingRecord = { name?: string; nameEn?: string; provider: Address; collaborator: Address | null; collaboratorBps: number; platformBps: number };
const records = new Map<string, { at: number; value: ListingRecord }>();

/** The names in a listing's metadata, which is `data:application/json,` and the JSON (agent/owner-actions.mjs publishCall). */
function publishedName(uri: unknown): { name?: string; nameEn?: string } {
  try {
    const text = String(uri ?? "");
    const m = text.startsWith("data:application/json,") ? JSON.parse(decodeURIComponent(text.slice(22))) : null;
    const pick = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 80) : undefined);
    return { name: pick(m?.name), nameEn: pick(m?.nameEn) };
  } catch { return {}; }
}

async function readRecord(id: string): Promise<ListingRecord> {
  const l = await read<any>("getListing", [BigInt(id)]);
  return { ...publishedName(l.metadataURI), provider: l.provider, collaborator: isZeroAccount(l.collaborator) ? null : l.collaborator, collaboratorBps: Number(l.collaboratorBps), platformBps: Number(l.platformBps) };
}

/** Listing records, read once and again every minute (a collaborator never changes; the rest rarely). */
export function useListingRecords(ids: string[]): Map<string, ListingRecord> {
  const key = ids.join(",");
  const [, bump] = useState(0);
  useEffect(() => {
    if (!key) return;
    let dead = false;
    const run = async () => {
      const ids = key.split(",");
      // the ones never read go first and show as soon as they are in: a shop that has just opened waits for its name
      for (const due of [ids.filter(id => !records.has(id)), ids.filter(id => records.has(id) && Date.now() - records.get(id)!.at > 60_000)]) {
        let changed = false;
        for (const id of due) {
          try { records.set(id, { at: Date.now(), value: await readRecord(id) }); changed = true; } catch { /* asked again next round */ }
          if (dead) return;
        }
        if (changed && !dead) bump(n => n + 1);
      }
    };
    run();
    const timer = setInterval(run, 15_000);
    return () => { dead = true; clearInterval(timer); };
  }, [key]);
  const out = new Map<string, ListingRecord>();
  for (const id of ids) { const r = records.get(id); if (r) out.set(id, r.value); }
  return out;
}

// ─────────────── hosted jobs in progress ───────────────

/**
 * Public progress of the jobs hosted agents are running right now (gateway GET /tasks/:orderId: status and step
 * labels, never the content). Only for open orders at listings a hosted agent serves.
 */
export function useHostedJobs(world: World, hostedListings: Set<string>): Map<string, RemoteTask> {
  const open = [...world.orders.values()].filter(o => o.status === "open" && hostedListings.has(o.listing)).slice(-12).map(o => o.id);
  const key = open.join(",");
  const jobs = usePoll(async () => {
    const out = new Map<string, RemoteTask>();
    await Promise.all(key.split(",").filter(Boolean).map(async id => {
      const res = await fetch(`${GATEWAY_URL}/tasks/${id}`).catch(() => null);
      if (res?.ok) out.set(id, await res.json());
    }));
    return out;
  }, [key], 2500);
  return jobs.data ?? new Map();
}
