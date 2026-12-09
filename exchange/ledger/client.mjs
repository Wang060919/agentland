// Unified Ledger Client (in-process & HTTP), Gateway HTTP Route Mount, and Local Stack Bootstrap.
// Boots the full AgentLand Alipay Escrow & Office Ledger in <10ms with zero external process overhead.
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  CNY_ASSET,
  LAND_ID,
  LEDGER_ID,
  ZERO_ACCOUNT,
  accountFromKey,
  fenToUnits,
  isAccountId,
  isSecretKey,
  normalizeAccountId,
  recoverSigner,
  sha256Hex,
  txMessage,
} from "./crypto.mjs";
import { AGENT_IDS, DEV_ACCOUNTS, DEV_KEYS } from "./dev-keys.mjs";
import { createLedgerEngine } from "./engine.mjs";
import { ASSET_TYPES, DELIVERY_MODES, LAND_RULES, LedgerError, PLOT_KIND, PRICING_MODELS } from "./types.mjs";

export { AGENT_IDS, DEV_ACCOUNTS, DEV_KEYS, txMessage };

const SHOP_PLOTS = [[-1, -3], [1, -3], [-2, -3], [2, -3], [3, -1], [-3, -1]];
const HOME_PLOT = [-3, 1];

// ── Wire serialization (preserve BigInt cleanly across JSON) ─────────────────
function encodeWire(value) {
  if (typeof value === "bigint") return { __bigint: value.toString() };
  if (Array.isArray(value)) return value.map(encodeWire);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = encodeWire(v);
    return out;
  }
  return value;
}

function decodeWire(value) {
  if (Array.isArray(value)) return value.map(decodeWire);
  if (value && typeof value === "object") {
    if (Object.keys(value).length === 1 && typeof value.__bigint === "string") return BigInt(value.__bigint);
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = decodeWire(v);
    return out;
  }
  return value;
}

function actorIdOf(account) {
  if (typeof account === "string") return normalizeAccountId(account);
  return normalizeAccountId(account?.accountId ?? account?.address);
}

/**
 * In-process client wrapping a LedgerEngine directly (zero HTTP latency).
 */
export function createLedgerClient(engine) {
  const client = {
    engine,
    ledgerId: engine.ledgerId,
    landId: engine.landId,
    exchangeAddress: engine.ledgerId,
    settleAsset: CNY_ASSET,

    async read(fn, args = []) {
      return engine.read(fn, args);
    },
    async write(account, fn, args = []) {
      return engine.write(actorIdOf(account), fn, args);
    },
    async landRead(fn, args = []) {
      return engine.landRead(fn, args);
    },
    async landWrite(account, fn, args = []) {
      return engine.landWrite(actorIdOf(account), fn, args);
    },
    async balanceOf(accountId) {
      return engine.balanceOf(accountId);
    },
    async ownerOf(agentId) {
      return engine.ownerOf(agentId);
    },
    async demoCredit(accountId, amount) {
      return engine.demoCredit(accountId, amount);
    },
    async transfer(account, to, amount, memo = "") {
      return engine.transfer(actorIdOf(account), to, amount, memo);
    },
    async getEvents(opts = {}) {
      return engine.getEvents(opts);
    },
    async getLandEvents(opts = {}) {
      return engine.getEvents({ ...opts, scope: "land" });
    },
    async getWithdrawal(txHash) {
      return engine.getWithdrawal(txHash);
    },
    async status() {
      return engine.status();
    },
    async verifyChain() {
      return engine.verifyChain();
    },

    // Convenience methods matching gateway / auditor / agent expectations
    async getListing(id) { return engine.read("getListing", [BigInt(id)]); },
    async getOrder(id) { return engine.read("getOrder", [BigInt(id)]); },
    async getMandate(agentId, operator) { return engine.read("getMandate", [BigInt(agentId), operator]); },
    async remainingBudget(agentId, operator) { return engine.read("remainingBudget", [BigInt(agentId), operator]); },
    async getReputation(agentId) { return engine.read("reputationOf", [BigInt(agentId)]); },
    async getExecutor(id) { return engine.read("executorOf", [BigInt(id)]); },
    async getAgentOwner(agentId) { return engine.ownerOf(agentId); },
    async accept(orderId, signer) { return (await client.write(signer, "acceptOrder", [BigInt(orderId)])).txHash; },
    async reject(orderId, signer) { return (await client.write(signer, "rejectOrder", [BigInt(orderId)])).txHash; },
    async deliver({ orderId, outputHash, unitsUsed, issuedAt, signature }, signer) {
      return (await client.write(signer, "deliver", [BigInt(orderId), outputHash, Number(unitsUsed), BigInt(issuedAt), signature])).txHash;
    },
    async settleAfterReview(orderId, signer) { return (await client.write(signer, "settleAfterReview", [BigInt(orderId)])).txHash; },
    async confirmDelivery(orderId, signer) { return (await client.write(signer, "confirmDelivery", [BigInt(orderId)])).txHash; },
    async commitCanarySet(listingId, commitment, signer) { return (await client.write(signer, "commitCanarySet", [BigInt(listingId), commitment])).txHash; },
    async challenge(orderId, evidenceHash, signer) { return (await client.write(signer, "challenge", [BigInt(orderId), evidenceHash])).txHash; },
    async resolveChallenge(orderId, upheld, canaryReveal, signer) { return (await client.write(signer, "resolveChallenge", [BigInt(orderId), Boolean(upheld), canaryReveal])).txHash; },
  };
  return client;
}

/**
 * Remote HTTP ledger client talking to Gateway's `/ledger/*` routes.
 * Every mutation is Ed25519-signed with `txMessage` using the caller's account.
 */
export function createHttpLedgerClient(gatewayUrl, { fetchImpl = fetch, ledgerId = LEDGER_ID, landId = LAND_ID } = {}) {
  const base = String(gatewayUrl).replace(/\/$/, "");
  let resolvedLedgerId = ledgerId;
  let resolvedLandId = landId;

  async function postJson(route, payload) {
    const res = await fetchImpl(`${base}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(encodeWire(payload)),
    });
    const text = await res.text();
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
    if (!res.ok) {
      const err = new LedgerError(parsed.code || parsed.error || `HTTP_${res.status}`, parsed.message || parsed.error || `Ledger HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return decodeWire(parsed);
  }

  async function getJson(route) {
    const res = await fetchImpl(`${base}${route}`);
    const text = await res.text();
    let parsed = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
    if (!res.ok) {
      const err = new LedgerError(parsed.code || parsed.error || `HTTP_${res.status}`, parsed.message || parsed.error || `Ledger HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return decodeWire(parsed);
  }

  async function signedTx(scope, account, fn, args = []) {
    if (!account || typeof account.signMessage !== "function") {
      throw new LedgerError("SignerRequired", "Remote ledger write requires an Ed25519 signer account");
    }
    const actor = actorIdOf(account);
    const nonce = `${Date.now()}_${randomBytes(6).toString("hex")}`;
    const wireArgs = encodeWire(args);
    const msg = txMessage({ ledgerId: resolvedLedgerId, scope, fn, args: wireArgs, nonce });
    const signature = await account.signMessage({ message: msg });
    const route = scope === "land" ? "/ledger/land/tx" : "/ledger/tx";
    return postJson(route, { actor, fn, args, nonce, signature });
  }

  const client = {
    gatewayUrl: base,
    get ledgerId() { return resolvedLedgerId; },
    get landId() { return resolvedLandId; },
    get exchangeAddress() { return resolvedLedgerId; },
    settleAsset: CNY_ASSET,

    async syncMeta() {
      const st = await getJson("/ledger/status");
      if (st.ledgerId) resolvedLedgerId = st.ledgerId;
      if (st.landId) resolvedLandId = st.landId;
      return st;
    },
    async status() { return getJson("/ledger/status"); },
    async read(fn, args = []) { return (await postJson("/ledger/read", { fn, args })).result; },
    async write(account, fn, args = []) { return signedTx("exchange", account, fn, args); },
    async landRead(fn, args = []) { return (await postJson("/ledger/land/read", { fn, args })).result; },
    async landWrite(account, fn, args = []) { return signedTx("land", account, fn, args); },
    async balanceOf(accountId) { return (await getJson(`/ledger/balance/${encodeURIComponent(accountId)}`)).balance; },
    async ownerOf(agentId) { return (await getJson(`/ledger/owner/${encodeURIComponent(String(agentId))}`)).owner; },
    async demoCredit(accountId, amount) { return postJson("/ledger/demo-credit", { accountId, amount }); },
    async transfer(account, to, amount) { return signedTx("exchange", account, "transfer", [to, amount]); },
    async getEvents({ fromSeq = 0, scope = null, eventName = null } = {}) {
      const q = new URLSearchParams({ fromSeq: String(fromSeq) });
      if (scope) q.set("scope", scope);
      if (eventName) q.set("eventName", eventName);
      return (await getJson(`/ledger/events?${q}`)).events;
    },
    async getLandEvents(opts = {}) { return client.getEvents({ ...opts, scope: "land" }); },
    async getWithdrawal(txHash) {
      try { return (await getJson(`/ledger/withdrawal/${encodeURIComponent(txHash)}`)).withdrawal; }
      catch (e) { if (e.status === 404) return null; throw e; }
    },

    async getListing(id) { return client.read("getListing", [BigInt(id)]); },
    async getOrder(id) { return client.read("getOrder", [BigInt(id)]); },
    async getMandate(agentId, operator) { return client.read("getMandate", [BigInt(agentId), operator]); },
    async remainingBudget(agentId, operator) { return client.read("remainingBudget", [BigInt(agentId), operator]); },
    async getReputation(agentId) { return client.read("reputationOf", [BigInt(agentId)]); },
    async getExecutor(id) { return client.read("executorOf", [BigInt(id)]); },
    async getAgentOwner(agentId) { return client.ownerOf(agentId); },
    async accept(orderId, signer) { return (await client.write(signer, "acceptOrder", [BigInt(orderId)])).txHash; },
    async reject(orderId, signer) { return (await client.write(signer, "rejectOrder", [BigInt(orderId)])).txHash; },
    async deliver({ orderId, outputHash, unitsUsed, issuedAt, signature }, signer) {
      return (await client.write(signer, "deliver", [BigInt(orderId), outputHash, Number(unitsUsed), BigInt(issuedAt), signature])).txHash;
    },
    async settleAfterReview(orderId, signer) { return (await client.write(signer, "settleAfterReview", [BigInt(orderId)])).txHash; },
    async confirmDelivery(orderId, signer) { return (await client.write(signer, "confirmDelivery", [BigInt(orderId)])).txHash; },
    async commitCanarySet(listingId, commitment, signer) { return (await client.write(signer, "commitCanarySet", [BigInt(listingId), commitment])).txHash; },
    async challenge(orderId, evidenceHash, signer) { return (await client.write(signer, "challenge", [BigInt(orderId), evidenceHash])).txHash; },
    async resolveChallenge(orderId, upheld, canaryReveal, signer) { return (await client.write(signer, "resolveChallenge", [BigInt(orderId), Boolean(upheld), canaryReveal])).txHash; },
  };
  return client;
}

/**
 * Mount `/ledger/*` routes inside Gateway HTTP handler.
 * Verifies Ed25519 signatures and single-use nonces on every mutation.
 */
export function createLedgerRouteHandler(engine, { allowDemoCredit = false } = {}) {
  function handleSignedTx(scope, body) {
    const { actor, fn, args = [], nonce, signature } = body ?? {};
    if (!isAccountId(actor) || typeof fn !== "string" || !Array.isArray(args) || !nonce || !signature) {
      return [400, { error: "invalid_tx", message: "actor, fn, args[], nonce, and signature are required" }];
    }
    const normActor = normalizeAccountId(actor);
    const nonceKey = `${normActor}:${String(nonce)}`;
    if (engine.hasNonce(nonceKey)) {
      return [409, { error: "nonce_reused", message: "Transaction nonce already used" }];
    }
    const msg = txMessage({ ledgerId: engine.ledgerId, scope, fn, args, nonce });
    const recovered = recoverSigner(msg, signature);
    if (!recovered || recovered !== normActor) {
      return [403, { error: "bad_signature", message: "Ed25519 transaction signature invalid" }];
    }
    const decodedArgs = decodeWire(args);
    const out = scope === "land"
      ? engine.landWrite(normActor, fn, decodedArgs, { nonceKey })
      : engine.write(normActor, fn, decodedArgs, { nonceKey });
    return [200, encodeWire(out)];
  }

  return function handleLedger(method, url, rawBody = null) {
    if (!url.pathname.startsWith("/ledger/")) return null;
    try {
      if (method === "GET" && url.pathname === "/ledger/status") {
        return [200, encodeWire(engine.status())];
      }
      if (method === "GET" && url.pathname === "/ledger/events") {
        const fromSeq = Number(url.searchParams.get("fromSeq") ?? 0);
        const scope = url.searchParams.get("scope") || null;
        const eventName = url.searchParams.get("eventName") || null;
        return [200, { events: engine.getEvents({ fromSeq, scope, eventName }) }];
      }
      if (method === "GET" && url.pathname === "/ledger/land/plots") {
        return [200, encodeWire({ plots: engine.landRead("listPlots"), rules: engine.landRead("rules") })];
      }
      const balMatch = method === "GET" && url.pathname.match(/^\/ledger\/balance\/([^/]+)$/);
      if (balMatch) {
        const accountId = decodeURIComponent(balMatch[1]);
        if (!isAccountId(accountId)) return [400, { error: "invalid_account" }];
        return [200, encodeWire({ accountId: normalizeAccountId(accountId), balance: engine.balanceOf(accountId), currency: CNY_ASSET })];
      }
      const ownerMatch = method === "GET" && url.pathname.match(/^\/ledger\/owner\/(\d+)$/);
      if (ownerMatch) {
        return [200, { agentId: ownerMatch[1], owner: engine.ownerOf(BigInt(ownerMatch[1])) }];
      }
      const wdMatch = method === "GET" && url.pathname.match(/^\/ledger\/withdrawal\/(0x[0-9a-fA-F]{64})$/);
      if (wdMatch) {
        const w = engine.getWithdrawal(wdMatch[1]);
        return w ? [200, encodeWire({ withdrawal: w })] : [404, { error: "withdrawal_not_found" }];
      }
      if (method === "POST" && url.pathname === "/ledger/read") {
        const { fn, args = [] } = rawBody ?? {};
        if (typeof fn !== "string" || !Array.isArray(args)) return [400, { error: "invalid_read" }];
        return [200, encodeWire({ result: engine.read(fn, decodeWire(args)) })];
      }
      if (method === "POST" && url.pathname === "/ledger/land/read") {
        const { fn, args = [] } = rawBody ?? {};
        if (typeof fn !== "string" || !Array.isArray(args)) return [400, { error: "invalid_read" }];
        return [200, encodeWire({ result: engine.landRead(fn, decodeWire(args)) })];
      }
      if (method === "POST" && url.pathname === "/ledger/tx") {
        return handleSignedTx("exchange", rawBody);
      }
      if (method === "POST" && url.pathname === "/ledger/land/tx") {
        return handleSignedTx("land", rawBody);
      }
      if (method === "POST" && url.pathname === "/ledger/demo-credit") {
        if (!allowDemoCredit) return [403, { error: "demo_credit_disabled", message: "Demo credit is only enabled in local/mock mode" }];
        const decoded = decodeWire(rawBody ?? {});
        if (!isAccountId(decoded.accountId)) return [400, { error: "invalid_account" }];
        const amt = decoded.amount !== undefined ? BigInt(decoded.amount) : 100_000_000n; // ¥100.00 default
        return [200, encodeWire(engine.demoCredit(decoded.accountId, amt))];
      }
      return [404, { error: "not_found" }];
    } catch (error) {
      if (error instanceof LedgerError) {
        if (error.code === "NonceReused") return [409, { error: "nonce_reused", message: error.message }];
        return [400, { error: error.code, code: error.code, message: error.message }];
      }
      return [500, { error: "ledger_error", message: error?.message ?? String(error) }];
    }
  };
}

const NON_MOCK_ROLE_ENV = [
  ["platform", ["LEDGER_PLATFORM_KEY", "SETTLEMENT_PRIVATE_KEY"]],
  ["provider", ["LEDGER_PROVIDER_KEY", "SETTLEMENT_PROVIDER_KEY"]],
  ["buyerOwner", ["LEDGER_BUYER_OWNER_KEY", "SETTLEMENT_BUYER_OWNER_KEY"]],
  ["operator", ["LEDGER_OPERATOR_KEY", "SETTLEMENT_OPERATOR_KEY"]],
  ["collaborator", ["LEDGER_COLLABORATOR_KEY", "SETTLEMENT_COLLABORATOR_KEY"]],
  ["fakeProvider", ["LEDGER_FAKE_PROVIDER_KEY", "SETTLEMENT_FAKE_PROVIDER_KEY"]],
  ["hosting", ["LEDGER_HOSTING_KEY", "SETTLEMENT_HOSTING_KEY"]],
  ["creator", ["LEDGER_CREATOR_KEY", "SETTLEMENT_CREATOR_KEY"]],
];

function normalizeSecretKeyInput(raw, label) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return null;
  const prefixed = /^0x/i.test(trimmed) ? `0x${trimmed.slice(2)}` : `0x${trimmed}`;
  if (!isSecretKey(prefixed)) {
    throw new LedgerError("InvalidSecretKey", `Invalid Ed25519 secret key for ${label}`);
  }
  return prefixed.toLowerCase();
}

function resolveNonMockAccounts({ env = {}, stateFile = null } = {}) {
  const keysFile = stateFile
    ? path.join(path.dirname(stateFile), `${path.basename(stateFile, ".json")}.keys.json`)
    : null;
  let saved = {};
  let fileStat;
  if (keysFile) {
    try {
      fileStat = statSync(keysFile, { throwIfNoEntry: false });
      if (fileStat && (fileStat.mode & 0o7777) !== 0o600) {
        chmodSync(keysFile, 0o600);
        if ((statSync(keysFile).mode & 0o7777) !== 0o600) throw new Error("permissions are not 0600 after chmod");
      }
    } catch (error) {
      throw new LedgerError("InsecureKeysFilePermissions", `Cannot secure ${keysFile}: ${error.message}`);
    }
  }
  if (fileStat) {
    const raw = readFileSync(keysFile, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) saved = parsed;
    }
  }

  const resolvedKeys = {};
  const accounts = {};
  let dirty = Boolean(keysFile && !fileStat);
  for (const [role, envNames] of NON_MOCK_ROLE_ENV) {
    let key = null;
    for (const envName of envNames) {
      const candidate = normalizeSecretKeyInput(env?.[envName], `${role} (${envName})`);
      if (candidate) {
        key = candidate;
        break;
      }
    }
    const savedKey = normalizeSecretKeyInput(saved[role], `${role} (.keys.json)`);
    if (!key) key = savedKey;
    if (!key) key = `0x${randomBytes(32).toString("hex")}`;
    if (key !== savedKey) dirty = true;
    resolvedKeys[role] = key;
    accounts[role] = accountFromKey(key);
  }

  if (keysFile && dirty) {
    mkdirSync(path.dirname(keysFile), { recursive: true });
    const tmp = `${keysFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(resolvedKeys, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, keysFile);
  }
  return accounts;
}

/**
 * Boot a local Alipay Escrow & Office Ledger in <10ms:
 *   - Registers dev agent identities (provider=1, buyer=2, fakeProvider=3, auditor=4, creator=5)
 *   - Credits ¥1,000.00 RMB demo escrow balance to each dev persona
 *   - Publishes seed catalog listings priced natively in CNY (using alipay.priceFen)
 *   - Deposits provider stakes (low ¥1.00 stake on impostor `fake-wordlink`, ¥10.00 on honest listings)
 *   - Issues Buyer's default Alipay Pre-Auth Budget Card (total ¥50.00, per-order ¥5.00, daily ¥20.00)
 *   - Optionally seeds Pixel Office plots around the plaza
 */
export function createLocalLedger({ listings = [], land: withLand = false, stateFile = null, minStake = 0n, nowSec, env = {}, nonMock = false } = {}) {
  const accounts = nonMock ? resolveNonMockAccounts({ env, stateFile }) : DEV_ACCOUNTS;
  const { platform, provider, buyerOwner, operator, collaborator, fakeProvider, creator } = accounts;
  const engine = createLedgerEngine({ platform: platform.accountId, stateFile, minStake, nowSec });
  const client = createLedgerClient(engine);

  // Only seed if fresh ledger (empty listings)
  const fresh = engine.read("listingCount") === 0n;
  const published = [];

  if (fresh) {
    for (const [id, who] of [
      [AGENT_IDS.provider, provider],
      [AGENT_IDS.buyer, buyerOwner],
      [AGENT_IDS.fakeProvider, fakeProvider],
      [AGENT_IDS.auditor, platform],
      [AGENT_IDS.creator, creator],
    ]) {
      engine.setAgentOwner(platform.accountId, id, who.accountId);
    }

    for (const who of [provider, buyerOwner, operator, fakeProvider, platform, creator]) {
      engine.demoCredit(who.accountId, 1_000_000_000n); // ¥1,000.00 RMB demo escrow balance
    }

    for (const entry of listings) {
      if (entry.devOnly) continue;
      const priceFen = entry.alipay?.priceFen ?? (entry.local?.priceUnits ? Math.max(1, Math.round(Number(entry.local.priceUnits) / 10_000)) : null);
      if (!priceFen && !entry.local?.priceUnits) continue;
      const isFake = entry.local?.as === "fakeProvider" || entry.id === "fake-wordlink";
      const owner = isFake ? fakeProvider : provider;
      const agentId = isFake ? AGENT_IDS.fakeProvider : AGENT_IDS.provider;
      const price = entry.alipay?.priceFen !== undefined ? fenToUnits(entry.alipay.priceFen) : BigInt(entry.local.priceUnits);
      const fingerprint = entry.local?.fingerprint ?? sha256Hex(entry.local?.fingerprintLabel || `${entry.id}-v1`);
      const { result: listingId } = engine.write(owner.accountId, "publishListing", [
        agentId,
        ASSET_TYPES.indexOf(entry.assetType),
        PRICING_MODELS.indexOf(entry.pricingModel),
        DELIVERY_MODES.indexOf(entry.local?.delivery || "Instant"),
        fingerprint,
        CNY_ASSET,
        price,
        0,
        collaborator.accountId,
        `local://${entry.id}`,
        `data:application/json,${encodeURIComponent(JSON.stringify({ name: entry.name }))}`,
      ]);
      const stake = entry.alipay?.stakeFen !== undefined
        ? fenToUnits(entry.alipay.stakeFen)
        : BigInt(entry.local?.stakeUnits ?? 10_000_000n);
      if (stake > 0n) engine.write(owner.accountId, "depositStake", [listingId, stake]);
      published.push({ ...entry, ledgerListingId: listingId.toString(), fingerprint });
    }

    const now = BigInt(engine.nowSec());
    const allTypes = (1 << ASSET_TYPES.length) - 1;
    // Default Pre-Auth Budget Card: total ¥50, per-order ¥5, daily ¥20, 7 days, all categories
    engine.write(buyerOwner.accountId, "setMandate", [
      AGENT_IDS.buyer,
      operator.accountId,
      CNY_ASSET,
      50_000_000n,
      5_000_000n,
      20_000_000n,
      now + 7n * 86400n,
      allTypes,
    ]);

    if (withLand) {
      const free = [...SHOP_PLOTS];
      const count = Number(engine.read("listingCount"));
      for (let id = 1; id <= count && free.length; id++) {
        const l = engine.read("getListing", [BigInt(id)]);
        if (l.provider !== provider.accountId) continue;
        const [x, y] = free.shift();
        engine.landWrite(provider.accountId, "claimAndBuild", [x, y, PLOT_KIND.shop, BigInt(id)]);
      }
      engine.landWrite(buyerOwner.accountId, "claimAndBuild", [HOME_PLOT[0], HOME_PLOT[1], PLOT_KIND.home, AGENT_IDS.buyer]);
    }
  } else {
    // Re-attach catalog entries to persisted listing IDs by callbackURI
    const count = Number(engine.read("listingCount"));
    const byUri = new Map();
    for (let id = 1; id <= count; id++) {
      const l = engine.read("getListing", [BigInt(id)]);
      byUri.set(l.callbackURI, { listingId: String(id), fingerprint: l.fingerprint });
    }
    for (const entry of listings) {
      const found = byUri.get(`local://${entry.id}`);
      if (found) published.push({ ...entry, ledgerListingId: found.listingId, fingerprint: found.fingerprint });
    }
  }

  return {
    engine,
    client,
    accounts,
    agentIds: AGENT_IDS,
    ledgerId: engine.ledgerId,
    landId: withLand ? engine.landId : null,
    landRules: LAND_RULES,
    listings: published,
    async stop() {},
  };
}
