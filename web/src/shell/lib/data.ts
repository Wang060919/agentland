// Shared derived data: catalog lookups and order records rebuilt from ledger events.
import { fetchCatalog, getEvents, ORDER_STATUS, read, type CatalogItem, type LedgerEvent, type Order, type OrderStatus } from "./ledger";

export type OrderRow = Order & { id: bigint; statusName: OrderStatus; listing?: CatalogItem; createdTx?: string; createdTs?: number };

export async function loadCatalog() {
  const { listings, exchange } = await fetchCatalog();
  const byLedgerId = new Map(listings.filter(l => l.ledgerListingId).map(l => [String(l.ledgerListingId), l]));
  return { listings, exchange, byLedgerId };
}

export async function loadOrders(filter?: (e: LedgerEvent) => boolean) {
  const [events, catalog] = await Promise.all([getEvents(), loadCatalog()]);
  const created = events.filter(e => e.name === "OrderCreated" && (!filter || filter(e)));
  const rows: OrderRow[] = await Promise.all(created.map(async e => {
    const orderId = BigInt(e.args.orderId);
    const order = await read<Order>("getOrder", [orderId]);
    return {
      ...order,
      id: orderId,
      statusName: ORDER_STATUS[Number(order.status)],
      listing: catalog.byLedgerId.get(String(order.listingId)),
      createdTx: e.txHash,
      createdTs: e.timestamp,
    };
  }));
  rows.sort((a, b) => Number(b.id - a.id));
  return { rows, events, catalog };
}

export function marketStats(events: LedgerEvent[]) {
  const orders = events.filter(e => e.name === "OrderCreated").length;
  const settled = events.filter(e => e.name === "OrderSettled");
  const volume = settled.reduce((sum, e) => sum + BigInt(e.args.providerAmount) + BigInt(e.args.collaboratorAmount) + BigInt(e.args.platformAmount), 0n);
  const caught = events.filter(e => e.name === "ChallengeResolved" && e.args.upheld).length;
  return { orders, settled: settled.length, volume, caught };
}
