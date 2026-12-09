// Node hub: how a seller's own machine serves orders without a public address.
//
// A compute node (exchange/compute/worker.mjs) connects *out* to the gateway and long-polls for jobs.
// Identity uses RFC 8032 Ed25519 keys (al_... account IDs) — no seller payout key ever touches the worker.
import { randomBytes } from "node:crypto";
import { isAccountId, verifyMessage } from "../ledger/crypto.mjs";
import { nodeHelloMessage } from "../trust/receipt.mjs";

export const NODE_ONLINE_MS = 45_000;
const CHALLENGE_MS = 60_000;
const MAX_CHALLENGES = 1000;
const MAX_NODES = 500;
export const isNodeId = v => isAccountId(v);
const lower = v => String(v ?? "").trim().toLowerCase();

export function createNodeHub({ chain, now = () => Date.now(), pollMs = 25_000, log = () => {} }) {
  const nodes = new Map();
  const challenges = new Map();
  const jobs = new Map();
  let seq = 0;
  const ledgerId = chain.ledgerId ?? chain.exchangeAddress;

  const online = nodeId => { const n = nodes.get(lower(nodeId)); return !!n && now() - n.lastSeen < NODE_ONLINE_MS; };
  const ownerOf = nodeId => nodes.get(lower(nodeId))?.owner ?? null;
  const serves = (nodeId, provider) => online(nodeId) && !!provider && ownerOf(nodeId) === lower(provider);
  const authed = (nodeId, token) => { const n = nodes.get(lower(nodeId)); if (!n || !token || n.token !== token) return null; n.lastSeen = now(); return n; };

  function challenge({ nodeId } = {}) {
    const id = lower(nodeId);
    if (!isNodeId(id)) return [400, { error: "invalid_node_id" }];
    for (const [nonce, c] of challenges) if (c.expires < now()) challenges.delete(nonce);
    if (challenges.size >= MAX_CHALLENGES) return [429, { error: "busy" }];
    const nonce = randomBytes(16).toString("hex");
    challenges.set(nonce, { nodeId: id, expires: now() + CHALLENGE_MS });
    return [200, { nonce }];
  }

  /** The node proves it holds its Ed25519 key, and says whose listings it works for. */
  async function register({ nodeId, owner, nonce, signature, info } = {}) {
    const id = lower(nodeId), ownerId = lower(owner);
    if (!isNodeId(id)) return [400, { error: "invalid_node_id" }];
    if (!isAccountId(ownerId)) return [400, { error: "invalid_owner", hint: "owner must be the seller's AgentLand account ID (al_...)" }];
    const issued = challenges.get(String(nonce ?? ""));
    challenges.delete(String(nonce ?? ""));
    if (!issued || issued.nodeId !== id || issued.expires < now()) return [401, { error: "challenge_expired", hint: "POST /nodes/challenge first" }];
    const message = nodeHelloMessage(ledgerId, id, ownerId, nonce);
    if (!verifyMessage({ accountId: id, message, signature })) {
      return [403, { error: "not_this_node", hint: "sign nodeHelloMessage(ledgerId, nodeId, owner, nonce) with the node's own Ed25519 key" }];
    }
    let node = nodes.get(id);
    if (!node) {
      if (nodes.size >= MAX_NODES) for (const [key, n] of nodes) if (now() - n.lastSeen > 3_600_000) nodes.delete(key);
      if (nodes.size >= MAX_NODES) return [429, { error: "busy" }];
      node = { token: randomBytes(24).toString("hex"), owner: ownerId, info: {}, lastSeen: now(), queue: [], waiters: [], cancel: [] };
      nodes.set(id, node);
    }
    node.owner = ownerId;
    node.lastSeen = now();
    if (info && typeof info === "object") node.info = sanitizeInfo(info);
    log(`node ${id} online for ${ownerId}`);
    return [200, { token: node.token, nodeId: id, owner: ownerId }];
  }

  function sanitizeInfo(info) {
    const text = (v, n = 60) => String(v ?? "").slice(0, n);
    const harnesses = Object.fromEntries(Object.entries(info.harnesses ?? {}).slice(0, 12).map(([id, h]) => [text(id, 32), { label: text(h?.label), protocol: text(h?.protocol, 16), verified: !!h?.verified }]));
    return {
      runtime: text(info.runtime, 16), isolation: text(info.isolation, 16), platform: text(info.platform, 32),
      cpus: Number(info.cpus) || null, memoryMb: Number(info.memoryMb) || null,
      jobKinds: (Array.isArray(info.jobKinds) ? info.jobKinds : []).slice(0, 6).map(k => text(k, 16)),
      harnesses, sellerModel: info.sellerModel ? text(info.sellerModel, 80) : null,
    };
  }

  function status(nodeId) {
    const id = lower(nodeId), node = nodes.get(id);
    return node ? [200, { nodeId: id, online: online(id), owner: node.owner, info: node.info }] : [404, { error: "node_not_found" }];
  }

  function leave(nodeId, token) {
    const node = authed(nodeId, token);
    if (!node) return [401, { error: "unauthorised" }];
    node.lastSeen = -Infinity;
    return [200, { ok: true }];
  }

  function next(nodeId, token) {
    const node = authed(nodeId, token);
    if (!node) return Promise.resolve([401, { error: "unauthorised" }]);
    const give = () => {
      if (node.cancel.length) return [200, { cancel: node.cancel.splice(0) }];
      const job = node.queue.shift();
      if (!job) return null;
      const record = jobs.get(job.id);
      if (!record) return give();
      record.taken = true;
      const { secrets, ...rest } = job;
      return [200, { job: { ...rest, ...(secrets && { secrets }) } }];
    };
    const ready = give();
    if (ready) return Promise.resolve(ready);
    return new Promise(resolve => {
      const waiter = { done: false };
      const finish = payload => { if (waiter.done) return; waiter.done = true; clearTimeout(timer); node.waiters = node.waiters.filter(w => w !== waiter); resolve(payload); };
      waiter.wake = () => { const r = give(); if (r) finish(r); };
      const timer = setTimeout(() => finish([200, {}]), pollMs);
      node.waiters.push(waiter);
    });
  }
  const wake = node => { for (const w of [...node.waiters]) w.wake(); };

  function progress(nodeId, token, jobId, body) {
    if (!authed(nodeId, token)) return [401, { error: "unauthorised" }];
    const record = jobs.get(jobId);
    if (!record || record.nodeId !== lower(nodeId)) return [404, { error: "job_not_found" }];
    const s = body?.step;
    if (s?.label) record.onStep({ at: now(), tool: String(s.tool ?? "").slice(0, 32), label: { zh: String(s.label.zh ?? "").slice(0, 160), en: String(s.label.en ?? "").slice(0, 160) } });
    return [200, { ok: true }];
  }

  function result(nodeId, token, jobId, body) {
    if (!authed(nodeId, token)) return [401, { error: "unauthorised" }];
    const record = jobs.get(jobId);
    if (!record || record.nodeId !== lower(nodeId)) return [404, { error: "job_not_found" }];
    jobs.delete(jobId);
    clearTimeout(record.timer);
    if (body?.ok) record.resolve({ result: body.result, seconds: Number(body.seconds) || 0 });
    else record.reject(new Error(String(body?.error ?? "the node reported a failure").slice(0, 600)));
    return [200, { ok: true }];
  }

  function run({ listing, orderId, payer = null, request = null, input, secrets = null, units, metering = "minute", signal, onStep = () => {} }) {
    const nodeId = lower(listing.custom.nodeId);
    const node = nodes.get(nodeId);
    if (!node || !online(nodeId)) return Promise.reject(new Error("the seller's node is offline"));
    const id = `j${now().toString(36)}${(++seq).toString(36)}`;
    const budgetMs = metering === "minute" ? units * 60_000 : 120_000;
    return new Promise((resolve, reject) => {
      const record = {
        nodeId, onStep, taken: false,
        resolve: ({ result: r, seconds }) => {
          const used = metering === "minute" ? Math.max(1, Math.min(units, Math.ceil(seconds / 60))) : 1;
          resolve({ result: { ...r, metered: { metering, seconds: Math.round(seconds * 10) / 10, unitsUsed: used, unitsPaid: units } }, unitsUsed: used });
        },
        reject,
      };
      record.timer = setTimeout(() => { jobs.delete(id); node.cancel.push(id); wake(node); reject(new Error(`not finished within the ${units} ${metering === "minute" ? (units === 1 ? "minute" : "minutes") : "call"} paid for`)); }, budgetMs + 20_000);
      jobs.set(id, record);
      signal?.addEventListener("abort", () => { if (!jobs.delete(id)) return; clearTimeout(record.timer); node.cancel.push(id); wake(node); reject(new Error("cancelled by the buyer")); });
      node.queue.push({ id, orderId: String(orderId), listingId: listing.id, payer: payer ? lower(payer) : null, request, metering, units, budgetMs, input, secrets });
      wake(node);
      log(`node ${nodeId}: job ${id} queued for order ${orderId}`);
    });
  }

  return { challenge, register, status, leave, next, progress, result, run, online, ownerOf, serves, info: nodeId => nodes.get(lower(nodeId))?.info ?? null, available: true };
}
