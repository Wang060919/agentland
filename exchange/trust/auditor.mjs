// L3 · Platform canary auditor ("mystery shopper").
//
// For every listing whose declared fingerprint matches a reference model the platform can run,
// the auditor:
//   1. builds a private probe set (input + reference output at temperature 0, random salt each),
//      and commits its SHA-256 Merkle root in the ledger (commitCanarySet) BEFORE any probing;
//   2. periodically buys a probe through the normal gateway (using real Alipay HTTP 402 trade binding
//      in mock mode, or the platform's RMB escrow account in live/sandbox mode);
//   3. judges the delivered output against the reference;
//   4. pass → confirms delivery (the seller earns and builds reputation);
//      fail → challenges the order and resolves it with the revealed probe + SHA-256 Merkle proof
//      → 2× stake slashed to the buyer, Alipay refund triggered via onSlash (when backed by an Alipay trade; null otherwise), reputation penalized.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ZERO_HASH, sha256Hex } from "../ledger/crypto.mjs";
import { payAndInvoke } from "../gateway/client.mjs";
import { buildCanaryReveal, buildCanarySet, judge, normalizeOutput } from "./canary.mjs";
import { canonicalJson } from "./receipt.mjs";

const CANARY_SCHEMA = "agentland-canary/v2";

/**
 * @param {object} deps
 * @param {{ ledger: object, account: object }} deps.wallet  platform Ed25519 account + ledger client
 * @param {string} deps.gatewayUrl
 * @param {bigint} deps.auditorAgentId
 * @param {Record<string, {name: string, run: (input) => Promise<any>, probes: () => any[], appliesTo?: (listing) => boolean}>} deps.references
 * @param {string} [deps.stateFile]
 * @param {(info: object) => Promise<any>} [deps.onSlash]
 */
export function createAuditor({ wallet, gatewayUrl, auditorAgentId, references, stateFile = null, onSlash = null, log = () => {} }) {
  const { ledger, account } = wallet;
  const sets = new Map(); // listingId(catalog) → { listing, set, used:Set }
  const audits = [];
  let timer = null;
  let running = Promise.resolve();

  function savedSets() {
    if (!stateFile || !existsSync(stateFile)) return {};
    try {
      const saved = JSON.parse(readFileSync(stateFile, "utf8"));
      return saved?.schema === CANARY_SCHEMA && saved.sets && typeof saved.sets === "object" ? saved.sets : {};
    } catch { return {}; }
  }

  function persist() {
    if (!stateFile) return;
    const payload = {
      schema: CANARY_SCHEMA,
      sets: Object.fromEntries([...sets].map(([id, s]) => [id, {
        ledgerListingId: String(s.listing.ledgerListingId),
        root: s.set.root,
        reference: s.reference,
        referenceEn: s.referenceEn,
        used: [...s.used],
        items: s.set.items.map(({ id: probeId, input, expected, salt }) => ({ id: probeId, input, expected, salt })),
      }])),
    };
    try {
      mkdirSync(path.dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(payload)}\n`);
      renameSync(tmp, stateFile);
    } catch (error) { log(`抽查题库没写下来：${error.message}`); }
  }

  async function catalog() {
    const res = await fetch(`${gatewayUrl.replace(/\/$/, "")}/listings`);
    return (await res.json()).listings;
  }

  async function detectAlipayMode() {
    try {
      const res = await fetch(`${gatewayUrl.replace(/\/$/, "")}/health`);
      const data = await res.json();
      return data?.alipay?.mode ?? null;
    } catch {
      return null;
    }
  }

  /** Build probe sets for every auditable listing and commit their SHA-256 Merkle roots in the ledger. */
  async function init() {
    const saved = savedSets();
    for (const listing of await catalog()) {
      if (!listing.ledgerListingId || sets.has(listing.id)) continue;
      const ref = references[String(listing.fingerprint).toLowerCase()];
      if (!ref || !(ref.appliesTo ?? (l => l.pricingModel === "PerCall" || l.pricingModel === "PerMinute"))(listing)) continue;
      const committedRoot = await ledger.read("canaryRoot", [BigInt(listing.ledgerListingId)]).catch(() => null);
      const prior = saved[listing.id];
      const sameRoot =
        prior &&
        String(prior.ledgerListingId) === String(listing.ledgerListingId) &&
        committedRoot &&
        String(committedRoot).toLowerCase() === String(prior.root).toLowerCase() &&
        String(committedRoot).toLowerCase() !== ZERO_HASH;
      if (sameRoot) {
        const set = buildCanarySet(prior.items);
        if (set.root.toLowerCase() !== String(prior.root).toLowerCase()) {
          log(`抽查题库文件与台账承诺根不一致，跳过 ${listing.id}`);
          continue;
        }
        sets.set(listing.id, { listing, set, used: new Set(prior.used ?? []), reference: prior.reference ?? ref.name, referenceEn: prior.referenceEn ?? ref.nameEn ?? ref.name });
        log(`抽查题库沿用已承诺的 ${prior.items.length} 题：${listing.name}，已用 ${prior.used?.length ?? 0}`);
        continue;
      }
      const items = [];
      for (const [i, input] of ref.probes().entries()) {
        const out = await ref.run(input);
        items.push({ id: `${listing.id}#${i}`, input, expected: canonicalJson(out.result ?? out) });
      }
      const set = buildCanarySet(items);
      const tx = await ledger.commitCanarySet(BigInt(listing.ledgerListingId), set.root, account);
      sets.set(listing.id, { listing, set, used: new Set(), reference: ref.name, referenceEn: ref.nameEn ?? ref.name });
      log(`抽查题库已承诺：${listing.name} · ${items.length} 题 · root ${set.root.slice(0, 10)}… · ${tx.slice(0, 10)}…`);
    }
    persist();
    return [...sets.values()].map(s => ({ listingId: s.listing.id, name: s.listing.name, nameEn: s.listing.nameEn ?? s.listing.name, probes: s.set.items.length, root: s.set.root, reference: s.reference }));
  }

  /** New / unproven sellers first, then least recently audited. */
  async function pickTarget() {
    const live = new Map((await catalog()).map(l => [l.id, l]));
    const candidates = [...sets.values()].filter(s => s.used.size < s.set.items.length && Number(live.get(s.listing.id)?.reputation?.challengesLost ?? 0) === 0);
    const lastAudit = id => audits.findLast?.(a => a.listingId === id)?.at ?? 0;
    candidates.sort((a, b) => {
      const sa = Number(live.get(a.listing.id)?.reputation?.totalSold ?? 0);
      const sb = Number(live.get(b.listing.id)?.reputation?.totalSold ?? 0);
      return sa - sb || lastAudit(a.listing.id) - lastAudit(b.listing.id);
    });
    return candidates[0]?.listing.id;
  }

  async function auditOnce(listingId) {
    const run = running.then(() => doAudit(listingId));
    running = run.catch(() => {});
    return run;
  }

  async function doAudit(listingId) {
    if (!sets.size) await init();
    const id = listingId ?? (await pickTarget());
    const entry = id && sets.get(id);
    if (!entry) {
      return {
        ok: false,
        error: listingId
          ? { zh: `「${listingId}」没有可用的抽查题库`, en: `No canary probe set for "${listingId}"` }
          : { zh: "没有需要抽查的商品", en: "Nothing to audit right now" },
      };
    }
    const probe = entry.set.items.find(p => !entry.used.has(p.id));
    if (!probe) {
      return {
        ok: false,
        error: { zh: `「${entry.listing.name}」的抽查题已用完`, en: `All probes for "${entry.listing.nameEn ?? entry.listing.name}" are used up` },
      };
    }
    entry.used.add(probe.id);
    persist();

    const audit = { at: Date.now(), listingId: id, name: entry.listing.name, nameEn: entry.listing.nameEn ?? entry.listing.name, probe: probe.id, status: "buying" };
    audits.push(audit);
    try {
      const alipayMode = await detectAlipayMode();
      const payMode = alipayMode === "mock" ? "alipay-mock" : "mandate";
      const out = await payAndInvoke({
        gatewayUrl,
        listingId: id,
        buyerAgentId: auditorAgentId,
        input: probe.input,
        nonce: `audit-${probe.salt.slice(2, 14)}`,
        wallet,
        payMode,
      });
      audit.orderId = out.orderId?.toString();
      if (out.outTradeNo) audit.outTradeNo = out.outTradeNo;
      if (out.failed) {
        audit.status = "provider-failed";
        audit.detail = out.message || out.error;
        log(`抽查 ${entry.listing.name}：卖家执行失败，订单已退款`);
        return { ok: true, audit };
      }
      const verdict = judge(canonicalJson(out.result), probe.expected, { mode: "exact" });
      audit.verdict = verdict;
      audit.output = out.result;
      if (verdict.pass) {
        audit.confirmTx = await ledger.confirmDelivery(out.orderId, account);
        audit.status = "passed";
        log(`抽查 ${entry.listing.name}：订单 #${audit.orderId} 答案与参考一致，通过`);
      } else {
        const evidence = {
          probe: probe.id,
          expectedHash: sha256Hex(normalizeOutput(probe.expected)),
          got: canonicalJson(out.result),
          receipt: out.receipt,
        };
        audit.challengeTx = await ledger.challenge(out.orderId, sha256Hex(canonicalJson(evidence)), account);
        const reveal = buildCanaryReveal(entry.set, probe.id);
        audit.resolveTx = await ledger.resolveChallenge(out.orderId, true, reveal, account);
        audit.status = "slashed";
        log(`抽查 ${entry.listing.name}：订单 #${audit.orderId} 答案与参考不符 → 公开该题 SHA-256 Merkle 证明 → 挑战成立，罚没保证金`);
        if (typeof onSlash === "function") {
          try {
            const ord = await ledger.getOrder(out.orderId).catch(() => null);
            const slashHook = await onSlash({
              orderId: out.orderId.toString(),
              listingId: id,
              ledgerListingId: String(entry.listing.ledgerListingId),
              amount: ord?.amount ?? null,
              outTradeNo: out.outTradeNo ?? null,
              audit,
            });
            if (slashHook !== undefined) audit.slashHook = slashHook;
          } catch (hookError) {
            log(`抽查罚没回调失败：${hookError.message}`);
          }
        }
      }
      return { ok: true, audit };
    } catch (error) {
      audit.status = "error";
      audit.detail = error.message;
      log(`抽查 ${entry.listing.name} 出错：${error.message}`);
      return { ok: false, audit, error: { zh: `抽查出错：${error.message}`, en: `Audit error: ${error.message}` } };
    }
  }

  return {
    init,
    auditOnce,
    audits,
    status: () => [...sets.values()].map(s => ({ listingId: s.listing.id, name: s.listing.name, nameEn: s.listing.nameEn ?? s.listing.name, root: s.set.root, probes: s.set.items.length, used: s.used.size, reference: s.reference, referenceEn: s.referenceEn })),
    start(intervalMs) {
      if (!intervalMs) return;
      timer = setInterval(() => { auditOnce().catch(() => {}); }, intervalMs);
    },
    stop() { if (timer) clearInterval(timer); },
  };
}
