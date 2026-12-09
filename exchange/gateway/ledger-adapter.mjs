// Ledger adapter for the gateway: wraps exchange/ledger/client.mjs (in-process or HTTP).
import { createLedgerClient } from "../ledger/client.mjs";

export function isNoSuchListing(error) {
  for (let e = error, depth = 0; e && depth < 8; e = e.cause, depth++) {
    if (e.code === "InvalidListing" || e.errorName === "InvalidListing") return true;
  }
  return false;
}

/**
 * Wrap a ledger client (or raw engine) into the adapter expected by createGateway.
 * @param {object} clientOrEngine
 */
export function createLedgerAdapter(clientOrEngine) {
  if (clientOrEngine && typeof clientOrEngine.getListing === "function") return clientOrEngine;
  return createLedgerClient(clientOrEngine);
}
