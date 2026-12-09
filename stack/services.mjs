// The services around the Alipay Escrow & Office Ledger:
//   gateway (:8787)  HTTP 402 CNY quotes, Alipay Agent Pay / Sandbox checkout & refunds, Ed25519 receipts,
//                    hosted agents, and the mounted `/ledger/*` tamper-evident escrow ledger API
//   agent   (:8788)  Dotti: tasks, chat brain, autonomous life, profile; with AGENT_TENANTS=on, every enabled
//                    owner's agent too, under /agents/<id>/… (agent/tenants.mjs, docs/AGENT.md)
//   auditor (:8789)  platform canary auditor (mystery-shopper probes, SHA-256 Merkle proofs, 2× slash + Alipay refund)
//   cloud   (:8790)  the model cloud: models sellers upload, run by the platform (cloud/, docs/MODEL-CLOUD.md);
//                    or another machine's, with CLOUD_URL + CLOUD_TOKEN
//   world   (:8791)  the pixel office: accounts, who is working where, and office plots (world/, docs/GAME.md)
import { randomBytes } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import path from "node:path";
import { loadAlipayConfig } from "../exchange/alipay/config.mjs";
import { createAlipayRail } from "../exchange/alipay/index.mjs";
import { LAND_ID, LEDGER_ID, ZERO_ACCOUNT, isAccountId, sameAccount, sha256Hex } from "../exchange/ledger/crypto.mjs";
import { REPO_DIR } from "../exchange/ledger/env.mjs";
import { createProviders } from "../exchange/providers/index.mjs";
import { createHostedAgentRunner, loadPackDir, packFingerprint } from "../exchange/providers/hosted-agent.mjs";
import { createSkillIntake } from "../exchange/providers/skill-intake.mjs";
import { createLedgerAdapter } from "../exchange/gateway/ledger-adapter.mjs";
import { createGateway, startServer } from "../exchange/gateway/gateway.mjs";
import { createReception } from "../exchange/gateway/reception.mjs";
import { createListingArt, imageApiConfig } from "../exchange/gateway/listing-art.mjs";
import { createAgent } from "../agent/agent.mjs";
import { createLLM } from "../agent/llm.mjs";
import { createAgentService, listen } from "../agent/service.mjs";
import { createLife } from "../agent/life.mjs";
import { brainConfig, brainOptions, createBrain } from "../agent/brain.mjs";
import { computerOptions, createComputers } from "../agent/computer.mjs";
import { createAvatarStudio } from "../agent/avatar.mjs";
import { createVision } from "../agent/vision.mjs";
import { createWorkspaces } from "../agent/workspace.mjs";
import { createWorldLink } from "../agent/world-link.mjs";
import { createTenantService, tenantsOn } from "../agent/tenants.mjs";
import { createAuditor } from "../exchange/trust/auditor.mjs";
import { createAuditorService, wordlinkProbes } from "../exchange/trust/auditor-service.mjs";
import { createCloudClient } from "../cloud/client.mjs";
import { cloudOptions } from "../cloud/server.mjs";
import { createCloud, listen as listenCloud } from "../cloud/service.mjs";
import { startWorld } from "../world/server.mjs";

/**
 * Hosted agents in the seed catalog: load each skill pack from exchange/packs/<dir>; its SHA-256 hash is the
 * capability fingerprint. Mutates and returns the seed entries.
 */
export function attachPacks(seed) {
  for (const entry of seed) {
    if (!entry.pack) continue;
    const pack = loadPackDir(path.join(REPO_DIR, "exchange/packs", entry.pack));
    entry.custom = { kind: "agent", pack, defaultUnits: entry.stepBudget ?? 8 };
    entry.local = { ...entry.local, fingerprint: packFingerprint(pack) };
  }
  return seed;
}

/**
 * @param {object} p
 * @param {Record<string,string|undefined>} p.env
 * @param {object} p.ledger                               Ledger client (exchange/ledger/client.mjs)
 * @param {object|null} [p.ledgerEngine]                  Optional raw LedgerEngine (mounted at gateway `/ledger/*`)
 * @param {Array}  p.listings                             Catalog entries with ledgerListingId
 * @param {object} p.accounts                             Ed25519 accounts: platform, operator, buyerOwner, hosting, ...
 * @param {Array}  p.signers                              Provider accounts whose receipts the gateway signs
 * @param {{buyer: bigint, auditor: bigint}} p.agentIds
 * @param {{gateway: number, agent: number, auditor: number, cloud?: number|null, world?: number|null}} p.ports
 * @param {boolean} [p.allowPrivateEndpoints]             Let sellers put a localhost server behind a listing
 * @param {number}  [p.lifeTickMs]                        Dotti's autonomous tick; 0 = off
 * @param {number}  [p.auditIntervalMs]                   Automatic canary audits; 0 = manual only
 * @param {string}  [p.stateDir]                          Persistent state directory
 * @param {string}  [p.ledgerStateDir]                    Per-ledger state directory
 * @param {object}  [p.connect]                           What `/connect` and `/skill.md` report
 * @param {string}  [p.cloudStateDir]                     Model cloud state directory
 * @param {{ id?: string|null }|null} [p.land]            Pixel office plot registry descriptor
 * @param {string}  [p.worldStateDir]                     World accounts state directory
 * @param {object}  [p.brainOverrides]                    Tests: stand-in `{ runQuery }`
 */
export async function startServices({
  env,
  ledger,
  ledgerEngine = null,
  listings,
  accounts,
  signers,
  agentIds,
  ports,
  host,
  allowPrivateEndpoints = false,
  connect = {},
  lifeTickMs = 0,
  auditIntervalMs = 0,
  stateDir = path.join(REPO_DIR, "agent/.state"),
  ledgerStateDir = stateDir,
  cloudStateDir = null,
  land = null,
  worldStateDir = null,
  brainOverrides = {},
  log = console.warn,
}) {
  const servers = [];
  const urlOf = server => `http://127.0.0.1:${server.address().port}`;

  const ledgerAdapter = createLedgerAdapter(ledger);
  const engine = ledgerEngine ?? ledgerAdapter.engine ?? null;
  const ledgerId = ledgerAdapter.ledgerId ?? engine?.ledgerId ?? LEDGER_ID;
  const ledgerSlug = ledgerId.toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  const signerMap = Object.fromEntries(signers.map(a => [a.address.toLowerCase(), a]));
  const llm = createLLM(env);
  const brainCfg = brainConfig(env);
  const ledgerDir = path.join(ledgerStateDir, "ledgers", ledgerSlug);
  const runner = createHostedAgentRunner({ config: brainCfg, stateDir, log });
  const providers = createProviders({
    ...env,
    llm,
    inkworkStateDir: path.join(stateDir, "inkwork"),
  });
  const intake = createSkillIntake({ config: brainCfg, log });

  // Model cloud: remote (CLOUD_URL) or started locally here.
  let cloudService = null, cloud = null;
  if (env.CLOUD_URL) cloud = createCloudClient({ url: env.CLOUD_URL, token: env.CLOUD_TOKEN, publicUrl: env.CLOUD_PUBLIC_URL || env.CLOUD_URL });
  else if (ports.cloud !== null && ports.cloud !== undefined && env.CLOUD !== "off") {
    const token = env.CLOUD_TOKEN || randomBytes(24).toString("hex");
    cloudService = createCloud({ ...cloudOptions(env, { stateName: connect.network || "local" }), ...(cloudStateDir && { stateDir: cloudStateDir }), token, log: text => log(`[cloud] ${text}`) });
    const cloudServer = await listenCloud(cloudService.handler, ports.cloud, host);
    servers.push(cloudServer);
    cloud = createCloudClient({ url: urlOf(cloudServer), token, publicUrl: env.CLOUD_PUBLIC_URL || urlOf(cloudServer) });
  }

  const art = createListingArt({ dir: path.join(ledgerDir, "listing-art"), api: imageApiConfig(env, REPO_DIR), log: text => log(`[gateway] ${text}`) });

  const alipayMode = loadAlipayConfig(env).mode;
  const alipayStateFile = path.join(ledgerDir, `alipay-payments-${alipayMode}.json`);
  // On a fresh local in-memory ledger (orderCount === 0), drop stale mock order bindings from an earlier run.
  if (connect.network === "local" && alipayMode === "mock" && existsSync(alipayStateFile)) {
    const ledgerOrders = await ledgerAdapter.read("orderCount").catch(() => null);
    if (ledgerOrders === 0n) unlinkSync(alipayStateFile);
  }
  const alipay = createAlipayRail({ env, stateFile: alipayStateFile, log: text => log(`[alipay] ${text}`) });

  const knownActors = new Map();
  if (agentIds?.buyer !== undefined && accounts.buyerOwner) knownActors.set(BigInt(agentIds.buyer).toString(), { account: accounts.buyerOwner, agentId: agentIds.buyer });
  if (agentIds?.auditor !== undefined && accounts.platform) knownActors.set(BigInt(agentIds.auditor).toString(), { account: accounts.platform, agentId: agentIds.auditor });
  if (alipay.mode === "mock") {
    if (agentIds?.creator !== undefined && accounts.creator) knownActors.set(BigInt(agentIds.creator).toString(), { account: accounts.creator, agentId: agentIds.creator });
    if (agentIds?.provider !== undefined && accounts.provider) knownActors.set(BigInt(agentIds.provider).toString(), { account: accounts.provider, agentId: agentIds.provider });
    if (agentIds?.fakeProvider !== undefined && accounts.fakeProvider) knownActors.set(BigInt(agentIds.fakeProvider).toString(), { account: accounts.fakeProvider, agentId: agentIds.fakeProvider });
  }
  const internalBuyer = createInternalBuyer({
    ledger: ledgerAdapter,
    engine,
    account: accounts.buyerOwner ?? accounts.platform ?? accounts.operator,
    buyerAgentId: accounts.buyerOwner ? agentIds.buyer : (accounts.platform ? agentIds.auditor : agentIds.buyer),
    fallbackAccount: accounts.platform ?? null,
    fallbackAgentId: accounts.platform ? agentIds.auditor : null,
    knownActors,
  });

  const reception = createReception({ llm, stateFile: path.join(ledgerDir, "reception.json"), env, log: text => log(`[gateway] ${text}`) });
  const gatewayServer = await startServer(
    createGateway({
      listings,
      chain: ledgerAdapter,
      ledgerEngine: engine,
      allowDemoCredit: alipay.mode === "mock",
      providers,
      signers: signerMap,
      hosting: accounts.hosting ?? null,
      intake,
      runner,
      cloud,
      art,
      reception,
      alipay,
      internalBuyer,
      allowPrivateEndpoints,
      connect: {
        sdkDir: path.join(REPO_DIR, "agent/sdk"),
        rail: "alipay",
        alipayMode: alipay.mode,
        ...(accounts.platform?.address && { platformAddress: accounts.platform.address }),
        ...connect,
      },
      stateFile: path.join(ledgerDir, "gateway-listings.json"),
      log,
    }),
    ports.gateway,
    host,
  );
  servers.push(gatewayServer);
  const gatewayUrl = urlOf(gatewayServer);
  const auditorPort = ports.auditor;

  const auditorBox = { url: auditorPort ? `http://127.0.0.1:${auditorPort}` : null };
  const vision = createVision(env);
  const landBox = { registry: null };
  let agent, agentServer, computers = null, tenants = null, agentWorld = null;
  if (tenantsOn(env)) {
    tenants = createTenantService({
      env,
      ledger: ledgerAdapter,
      ledgerId,
      gatewayUrl,
      network: connect.network || "local",
      home: { agentId: agentIds.buyer, account: accounts.operator },
      stateDir,
      ledgerStateDir,
      llm,
      brainCfg,
      vision,
      auditorUrl: () => auditorBox.url,
      land: () => landBox.registry,
      lifeTickMs,
      brainExtra: brainOverrides,
      log,
    });
    agent = tenants.home.agent;
    agentServer = await listen(tenants.handler, ports.agent, host, { upgrade: tenants.upgrade });
  } else {
    agent = createAgent({
      wallet: { ledger: ledgerAdapter, account: accounts.operator },
      ledgerId,
      gatewayUrl,
      buyerAgentId: agentIds.buyer,
      llm,
    });
    const life = createLife({ agent, auditorUrl: () => auditorBox.url, stateFile: path.join(ledgerDir, "life.json") });
    const studio = createAvatarStudio({ stateDir, env, log });
    const workspaces = createWorkspaces({ root: path.join(stateDir, "workspaces"), runtime: env.AGENT_SANDBOX || "auto", log });
    computers = createComputers({ workspaces, root: path.join(stateDir, "workspaces"), ...computerOptions(env, log), log });
    const makeBrain = brainCfg && (enqueue => createBrain({
      agent, life, enqueue, auditorUrl: () => auditorBox.url, config: brainCfg, stateDir,
      nameOf: () => studio.profile().name, log, workspaces, computers, ...brainOptions(env),
      vision, land: () => landBox.registry, ...brainOverrides,
    }));
    const agentService = createAgentService(agent, { life, lifeTickMs, brain: makeBrain, studio, env, creditsFile: path.join(stateDir, "credits.json") });
    agentServer = await listen(agentService.handler, ports.agent, host, { upgrade: agentService.upgrade });
    agentWorld = url => {
      const link = url && env.WORLD_LINK !== "off" ? createWorldLink({ url, agent, life, log }) : null;
      link?.start();
      return link;
    };
  }
  servers.push(agentServer);

  // Platform canary auditor: mystery-shopper orders with committed SHA-256 Merkle probes; slashes impostors + triggers Alipay refund.
  const auditor = createAuditor({
    wallet: { ledger: ledgerAdapter, account: accounts.platform },
    gatewayUrl,
    auditorAgentId: agentIds.auditor,
    references: {
      [sha256Hex("wordlink-1.5b-weights-v1").toLowerCase()]: {
        name: "WordLink-Edge 1.5B 参考实例",
        nameEn: "WordLink-Edge 1.5B reference instance",
        run: providers.wordlink,
        probes: () => wordlinkProbes(8),
      },
    },
    stateFile: path.join(ledgerDir, "canary.json"),
    onSlash: async ({ orderId, amount }) => {
      const bound = alipay.getOrderPayment(String(orderId));
      if (!bound?.outTradeNo) return null;
      const refundFen = amount ? Number((BigInt(amount) + 9_999n) / 10_000n) : undefined;
      return alipay.refundOrder(String(orderId), { ...(refundFen && { refundFen }), reason: "slash" });
    },
    log: text => console.log(`[auditor] ${text}`),
  });
  const auditSets = await auditor.init();
  auditor.start(auditIntervalMs);
  const auditorServer = await listen(createAuditorService(auditor).handler, auditorPort, host);
  servers.push(auditorServer);
  auditorBox.url = urlOf(auditorServer);

  // Pixel office world service: accounts, presence, and office plots.
  let world = null;
  if (ports.world !== null && ports.world !== undefined && env.WORLD !== "off") {
    const local = connect.network === "local";
    world = await startWorld({
      network: local ? "local" : "alipay",
      ledgerId,
      land: land?.id ?? (local ? LAND_ID : null),
      ledger: ledgerAdapter,
      allowDemoCredit: alipay.mode === "mock",
      port: ports.world,
      host,
      env,
      ...(worldStateDir && { stateDir: worldStateDir }),
      log,
    });
    if (world.world.land) landBox.registry = { ...world.world.land, settleAsset: world.world.settleAsset };
  }

  const worldUrl = world?.url ?? (env.WORLD_URL ? String(env.WORLD_URL).replace(/\/$/, "") : null);
  const worldLink = agentWorld ? agentWorld(worldUrl) : null;
  tenants?.linkWorld(worldUrl);

  return {
    gatewayUrl,
    agentUrl: urlOf(agentServer),
    auditorUrl: auditorBox.url,
    cloudUrl: cloud?.publicUrl ?? null,
    cloud: cloudService,
    worldUrl: world?.url ?? null,
    world,
    agent,
    tenants,
    auditor,
    auditSets,
    rail: "alipay",
    alipay,
    llm,
    brainCfg,
    async stop() {
      auditor.stop();
      worldLink?.stop();
      computers?.close();
      tenants?.stop();
      await world?.stop();
      await cloudService?.close();
      await Promise.all(servers.map(s => new Promise(resolve => { s.closeAllConnections?.(); s.close(() => resolve()); })));
    },
  };
}

/** Mirrors Alipay Payment-Proof / X-Alipay-Trade orders into the verifiable escrow ledger with serialized execution. */
export function createInternalBuyer({ ledger, engine = null, account, buyerAgentId, fallbackAccount = null, fallbackAgentId = null, knownActors = new Map() }) {
  let queue = Promise.resolve();
  const serialize = fn => {
    const p = queue.then(fn, fn);
    queue = p.catch(() => {});
    return p;
  };
  return {
    account,
    buyerAgentId,
    createOrder({ listing, buyerAgentId: requestedAgentId, units, requestHash }) {
      return serialize(async () => {
        let actorAccount = account;
        let effectiveBuyerAgentId = buyerAgentId;
        if (/^\d+$/.test(String(requestedAgentId ?? ""))) {
          const reqIdStr = BigInt(requestedAgentId).toString();
          const matched = knownActors.get(reqIdStr);
          if (matched) {
            actorAccount = matched.account;
            effectiveBuyerAgentId = matched.agentId;
          } else if (fallbackAccount && fallbackAgentId !== null && BigInt(requestedAgentId) === BigInt(fallbackAgentId)) {
            actorAccount = fallbackAccount;
            effectiveBuyerAgentId = fallbackAgentId;
          }
        }
        const actorAddr = actorAccount.address ?? actorAccount.accountId;
        const nUnits = Number(units);
        if (engine && Number.isInteger(nUnits) && nUnits >= 1) {
          const ledgerListing = engine.read("getListing", [BigInt(listing.ledgerListingId)]);
          const needed = BigInt(ledgerListing.price) * BigInt(nUnits);
          const currentBal = engine.balanceOf(actorAddr);
          if (currentBal < needed) {
            engine.demoCredit(actorAddr, needed - currentBal);
          }
        }
        const out = await ledger.write(actorAccount, "createOrder", [
          BigInt(listing.ledgerListingId),
          BigInt(effectiveBuyerAgentId),
          0n,
          Number(units),
          requestHash,
          600n,
          120n,
        ]);
        const orderId = out.result;
        return {
          orderId: orderId.toString(),
          buyerAgentId: BigInt(effectiveBuyerAgentId).toString(),
          payer: actorAddr,
          buyerAddress: actorAddr,
          operator: ZERO_ACCOUNT,
          tx: out.txHash,
        };
      });
    },
    transferFunds({ to, amount, memo = "" }) {
      return serialize(async () => {
        if (!isAccountId(to)) {
          throw new Error("Invalid recipient accountId for budget transfer");
        }
        const amt = BigInt(amount ?? 0n);
        if (amt <= 0n) {
          throw new Error("Transfer amount must be positive");
        }
        if (engine) {
          const actorAddr = account.address ?? account.accountId;
          const currentBal = engine.balanceOf(actorAddr);
          if (currentBal < amt) {
            engine.demoCredit(actorAddr, amt - currentBal);
          }
        }
        const out = await ledger.transfer(account, to, amt, memo);
        return { tx: out.txHash };
      });
    },
    challengeOrder({ orderId, evidenceHash }) {
      return serialize(async () => {
        const id = BigInt(orderId);
        const order = typeof ledger.getOrder === "function"
          ? await ledger.getOrder(id)
          : await ledger.read("getOrder", [id]);
        const payer = order?.payer;
        const candidates = [
          ...[...knownActors.values()].map(entry => entry?.account ?? entry),
          account,
          fallbackAccount,
        ].filter(Boolean);
        const actorAccount = candidates.find(cand => {
          const addr = cand?.address ?? cand?.accountId;
          return addr && payer && sameAccount(addr, payer);
        });
        if (!actorAccount) {
          throw new Error(`No managed escrow account matches order #${id} payer ${payer ?? "unknown"}`);
        }
        const out = await ledger.write(actorAccount, "challenge", [id, evidenceHash]);
        return { txHash: out.txHash };
      });
    },
  };
}
