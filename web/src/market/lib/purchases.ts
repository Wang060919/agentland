// What the user is buying, per listing, kept outside the page. Moving around the app is one click, and a
// hosted task can take a minute and its answer is only shown here — so leaving a listing and coming back
// must find the form, the progress and the result as they were. (In memory: a reload starts fresh, and
// the order itself is always recorded in the ledger.)
// Purchases are filed under the account making them: switch account (or demo role) and you see that account's
// own, and a purchase still running for the account you left keeps writing to its own slot.
import { useSyncExternalStore } from "react";
import { currentViewer, onViewer } from "../../shell/lib/identity";
import { freshSteps, type BuyResult, type StepState } from "./buy";
import type { JobFile } from "./jobFiles";

export type Purchase = {
  input: string | null;
  task: string;
  attached: JobFile[];
  units: number | null;
  autoConfirm: boolean;
  /** what the listing's own form holds (a computer job, a chat question, a package's input); never a key or a token */
  form: Record<string, any>;
  steps: StepState[];
  busy: boolean;
  result: BuyResult | null;
};

const fresh = (): Purchase => ({ input: null, task: "", attached: [], units: null, autoConfirm: true, form: {}, steps: freshSteps(), busy: false, result: null });
const store = new Map<string, Purchase>();
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const both = (fn: () => void) => { const a = subscribe(fn), b = onViewer(fn); return () => { a(); b(); }; };
const get = (slot: string) => { let p = store.get(slot); if (!p) { p = fresh(); store.set(slot, p); } return p; };
const viewerKey = () => currentViewer().address?.toLowerCase() ?? "visitor";
/** Where a listing's purchase is filed for whoever is at the keyboard now. */
const slotOf = (id: string) => `${viewerKey()}|${id}`;

/** Change a purchase. `slot` is the one usePurchase gave: it stays with the account that started the purchase. */
export function updatePurchase(slot: string, patch: Partial<Purchase> | ((p: Purchase) => Partial<Purchase>)) {
  const p = get(slot);
  store.set(slot, { ...p, ...(typeof patch === "function" ? patch(p) : patch) });
  busy = [...store].filter(([, v]) => v.busy).map(([k]) => k).join("\n");
  listeners.forEach(fn => fn());
}
/** The purchase of a listing (or another kind of job, by its own id) for whoever is at the keyboard, and its slot. */
export function usePurchase(id: string): Purchase & { slot: string } {
  const slot = useSyncExternalStore(onViewer, () => slotOf(id));
  const p = useSyncExternalStore(subscribe, () => get(slot));
  return { ...p, slot };
}

let busy = "";
/** Listings the account at the keyboard has a purchase in progress at, to mark them in the list. */
export function useBusyPurchases(): Set<string> {
  const slots = useSyncExternalStore(both, () => busy);
  const mine = `${viewerKey()}|`;
  return new Set(slots ? slots.split("\n").filter(s => s.startsWith(mine)).map(s => s.slice(mine.length)) : []);
}
