import assert from "node:assert/strict";
import { createPrivateKey, sign as nodeSign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, statSync, symlinkSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createInternalBuyer } from "../../stack/services.mjs";
import {
  CNY_ASSET,
  ZERO_ACCOUNT,
  accountFromKey,
  canaryLeafHash,
  formatCnyUnits,
  formatUnits,
  generateSecretKey,
  isAccountId,
  merklePairHash,
  parseUnits,
  recoverSigner,
  sha256Hex,
  signMessage,
  signReceiptRaw,
  verifyMessage,
} from "./crypto.mjs";
import { AGENT_IDS, DEV_ACCOUNTS, DEV_KEYS, createHttpLedgerClient, createLedgerRouteHandler, createLocalLedger } from "./client.mjs";
import { createLedgerEngine } from "./engine.mjs";
import { parseEnvValue } from "./env.mjs";
import { ASSET_TYPES, DELIVERY_MODES, ORDER_STATUS, PLOT_KIND, PRICING_MODELS } from "./types.mjs";

test("Ed25519 + SHA-256 crypto matches Node stdlib node:crypto byte-for-byte", async () => {
  const key = generateSecretKey();
  const acct = accountFromKey(key);
  assert.ok(isAccountId(acct.accountId));
  assert.match(acct.accountId, /^al_[0-9a-f]{40}$/);

  const msg = "AgentLand Alipay Escrow Test · 支付宝测试";
  const sig = await acct.signMessage({ message: msg });
  assert.equal(verifyMessage({ accountId: acct.accountId, message: msg, signature: sig }), true);
  assert.equal(recoverSigner(msg, sig), acct.accountId);
  assert.equal(verifyMessage({ accountId: acct.accountId, message: `${msg}!`, signature: sig }), false);

  // Verify exact byte-for-byte signature match with Node built-in Ed25519 (zero-dep SDK compatibility)
  const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  const privKey = createPrivateKey({
    key: Buffer.concat([pkcs8Prefix, Buffer.from(key.slice(2), "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const nodeSigHex = nodeSign(null, Buffer.from(msg, "utf8"), privKey).toString("hex");
  assert.equal(sig, `ed25519:${acct.publicKey}:${nodeSigHex}`);

  assert.equal(formatUnits(1_250_000n, 6), "1.25");
  assert.equal(parseUnits("1.25", 6), 1_250_000n);
  assert.equal(formatCnyUnits(250_000n), "¥0.25");
});

test("full Alipay escrow lifecycle: mandate, hosting executor receipt, metered 90/5/5 split, withdrawal", async () => {
  const { platform, provider, buyerOwner, operator, collaborator, hosting } = DEV_ACCOUNTS;
  const engine = createLedgerEngine({ platform: platform.accountId, nowSec: () => 1_750_000_000 });

  engine.setAgentOwner(platform.accountId, 1n, provider.accountId);
  engine.setAgentOwner(platform.accountId, 2n, buyerOwner.accountId);
  engine.demoCredit(provider.accountId, 50_000_000n); // ¥50
  engine.demoCredit(operator.accountId, 50_000_000n); // ¥50

  const fp = sha256Hex("model-weights-v1");
  const { result: listingId } = engine.write(provider.accountId, "publishHostedListing", [
    1n,
    ASSET_TYPES.indexOf("Compute"),
    PRICING_MODELS.indexOf("PerMinute"),
    DELIVERY_MODES.indexOf("Async"),
    fp,
    CNY_ASSET,
    1_000_000n, // ¥1.00 / minute
    0,
    collaborator.accountId,
    "custom://gpu-node",
    "data:application/json,{}",
    hosting.accountId,
  ]);
  engine.write(provider.accountId, "depositStake", [listingId, 10_000_000n]); // ¥10 stake

  // Mandate: total ¥10, per-order ¥5, daily ¥6, Compute allowed
  const computeMask = 1 << ASSET_TYPES.indexOf("Compute");
  engine.write(buyerOwner.accountId, "setMandate", [
    2n, operator.accountId, CNY_ASSET, 10_000_000n, 5_000_000n, 6_000_000n, 1_750_000_000n + 86400n, computeMask,
  ]);

  // Over per-order limit (6 units = ¥6 > ¥5) fails
  assert.throws(
    () => engine.write(operator.accountId, "createOrder", [listingId, 2n, 0n, 6, sha256Hex("req-big"), 600n, 120n]),
    e => e.code === "PerOrderLimitExceeded",
  );

  // Valid 4-unit order (¥4.00 escrowed)
  const reqHash = sha256Hex("req-1");
  const { result: orderId } = engine.write(operator.accountId, "createOrder", [listingId, 2n, 0n, 4, reqHash, 600n, 120n]);
  assert.equal(engine.balanceOf(operator.accountId), 46_000_000n);

  // Stake locked while order open
  assert.throws(
    () => engine.write(provider.accountId, "withdrawStake", [listingId, 1_000_000n]),
    e => e.code === "StakeLocked",
  );

  engine.write(hosting.accountId, "acceptOrder", [orderId]);
  const outputHash = sha256Hex("output-1");
  const issuedAt = 1_750_000_010n;
  const receipt = { orderId, listingId, providerAgentId: 1n, fingerprint: fp, requestHash: reqHash, outputHash, unitsUsed: 2, issuedAt };

  // Wrong signer rejected
  const badSigned = await signReceiptRaw(operator, engine.domain, receipt);
  assert.throws(
    () => engine.write(hosting.accountId, "deliver", [orderId, outputHash, 2, issuedAt, badSigned.signature]),
    e => e.code === "BadReceiptSignature",
  );

  // Appointed hosting executor signs valid Ed25519 receipt (2 of 4 minutes used)
  const goodSigned = await signReceiptRaw(hosting, engine.domain, receipt);
  engine.write(hosting.accountId, "deliver", [orderId, outputHash, 2, issuedAt, goodSigned.signature]);

  // Cannot settle before review window closes
  assert.throws(
    () => engine.write(hosting.accountId, "settleAfterReview", [orderId]),
    e => e.code === "ReviewStillOpen",
  );

  engine.advanceTime(121);
  engine.write(hosting.accountId, "settleAfterReview", [orderId]);

  const ord = engine.read("getOrder", [orderId]);
  assert.equal(ORDER_STATUS[ord.status], "Settled");
  // Charged ¥2.00 (2/4 units): provider ¥1.80, collaborator ¥0.10, platform ¥0.10; unused ¥2.00 refunded to operator
  assert.equal(engine.read("pendingWithdrawal", [provider.accountId, CNY_ASSET]), 1_800_000n);
  assert.equal(engine.read("pendingWithdrawal", [collaborator.accountId, CNY_ASSET]), 100_000n);
  assert.equal(engine.read("pendingWithdrawal", [platform.accountId, CNY_ASSET]), 100_000n);
  assert.equal(engine.read("pendingWithdrawal", [operator.accountId, CNY_ASSET]), 2_000_000n);

  // Unused ¥2.00 restored to mandate budget (spent = ¥2.00, remaining total = ¥8.00, remaining today = ¥4.00)
  const [remTotal, remToday] = engine.read("remainingBudget", [2n, operator.accountId]);
  assert.equal(remTotal, 8_000_000n);
  assert.equal(remToday, 4_000_000n);

  // Provider withdraws ¥1.80 and withdrawal txHash is auditable
  const { result: wdAmt, txHash } = engine.write(provider.accountId, "withdraw", [CNY_ASSET]);
  assert.equal(wdAmt, 1_800_000n);
  const wdRec = engine.getWithdrawal(txHash);
  assert.equal(wdRec.account, provider.accountId);
  assert.equal(wdRec.amount, 1_800_000n);

  // Audit hash chain intact
  assert.equal(engine.verifyChain().ok, true);
});

test("canary Merkle proof challenge & 2x slashing + persistence reload", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agentland-ledger-"));
  const stateFile = path.join(dir, "ledger.json");
  try {
    const { platform, fakeProvider, buyerOwner } = DEV_ACCOUNTS;
    const engine = createLedgerEngine({ platform: platform.accountId, stateFile, nowSec: () => 1_750_000_000 });
    engine.setAgentOwner(platform.accountId, 3n, fakeProvider.accountId);
    engine.setAgentOwner(platform.accountId, 2n, buyerOwner.accountId);
    engine.demoCredit(fakeProvider.accountId, 5_000_000n);
    engine.demoCredit(buyerOwner.accountId, 5_000_000n);

    const fp = sha256Hex("wordlink-fp");
    const { result: lid } = engine.write(fakeProvider.accountId, "publishListing", [
      3n, ASSET_TYPES.indexOf("Model"), PRICING_MODELS.indexOf("PerCall"), DELIVERY_MODES.indexOf("Instant"),
      fp, CNY_ASSET, 100_000n, 0, platform.accountId, "local://fake", "data:application/json,{}",
    ]);
    engine.write(fakeProvider.accountId, "depositStake", [lid, 1_000_000n]); // ¥1.00 stake

    // Commit 2-leaf SHA-256 Merkle canary set
    const salt0 = sha256Hex("salt-0"), in0 = sha256Hex("prompt-0"), exp0 = sha256Hex("expected-0");
    const salt1 = sha256Hex("salt-1"), in1 = sha256Hex("prompt-1"), exp1 = sha256Hex("expected-1");
    const leaf0 = canaryLeafHash(salt0, in0, exp0);
    const leaf1 = canaryLeafHash(salt1, in1, exp1);
    const root = merklePairHash(leaf0, leaf1);
    engine.write(platform.accountId, "commitCanarySet", [lid, root]);

    // Order & fake delivery
    const req = sha256Hex("canary-req");
    const { result: oid } = engine.write(buyerOwner.accountId, "createOrder", [lid, 2n, 0n, 1, req, 600n, 120n]);
    const out = sha256Hex("bad-output");
    const receipt = { orderId: oid, listingId: lid, providerAgentId: 3n, fingerprint: fp, requestHash: req, outputHash: out, unitsUsed: 1, issuedAt: 1_750_000_001n };
    const signed = await signReceiptRaw(fakeProvider, engine.domain, receipt);
    engine.write(fakeProvider.accountId, "deliver", [oid, out, 1, 1_750_000_001n, signed.signature]);

    // Challenge & reject bogus proof
    engine.write(platform.accountId, "challenge", [oid, sha256Hex("evidence")]);
    assert.throws(
      () => engine.write(platform.accountId, "resolveChallenge", [oid, true, { salt: salt0, inputHash: in0, expectedHash: sha256Hex("wrong"), proof: [leaf1] }]),
      e => e.code === "BadCanaryProof",
    );

    // Valid proof upholds challenge and slashes 2x = ¥0.20
    const { result: slashed } = engine.write(platform.accountId, "resolveChallenge", [oid, true, { salt: salt0, inputHash: in0, expectedHash: exp0, proof: [leaf1] }]);
    assert.equal(slashed, 200_000n);
    assert.equal(engine.read("getListing", [lid]).stake, 800_000n);
    assert.equal(engine.read("pendingWithdrawal", [buyerOwner.accountId, CNY_ASSET]), 300_000n); // ¥0.10 refund + ¥0.20 slash
    assert.equal(engine.read("reputationOf", [3n]).challengesLost, 1n);

    // Reload from disk and verify chain + persisted state
    const reloaded = createLedgerEngine({ platform: platform.accountId, stateFile });
    assert.equal(reloaded.verifyChain().ok, true);
    assert.equal(reloaded.read("getListing", [lid]).stake, 800_000n);
    assert.equal(ORDER_STATUS[reloaded.read("getOrder", [oid]).status], "Slashed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("office plots & HTTP signed ledger routes reject replay and bad signatures", async () => {
  const local = createLocalLedger({
    listings: [{ id: "wordlink-inference", name: "WordLink", assetType: "Model", pricingModel: "PerCall", alipay: { priceFen: 10, stakeFen: 1000 }, local: { priceUnits: 100_000 } }],
    land: true,
  });
  const handler = createLedgerRouteHandler(local.engine, { allowDemoCredit: true });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    let raw = "";
    for await (const c of req) raw += c;
    const [code, payload] = handler(req.method, url, raw ? JSON.parse(raw) : null) ?? [404, { error: "not_found" }];
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(payload));
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const httpClient = createHttpLedgerClient(baseUrl);
    const status = await httpClient.status();
    assert.equal(status.chainValid, true);
    assert.equal(status.listings, 1);

    // Claim & build a new office plot over signed HTTP
    const { creator, buyerOwner } = DEV_ACCOUNTS;
    await httpClient.landWrite(creator, "claim", [3, 3]);
    const plot = await httpClient.landRead("getPlot", [3, 3]);
    assert.equal(plot.owner, creator.accountId);
    assert.equal(plot.kind, PLOT_KIND.empty);

    // Put on sale & buy
    await httpClient.landWrite(creator, "setAsk", [3, 3, 20_000_000n]);
    await httpClient.landWrite(buyerOwner, "buy", [3, 3, 20_000_000n]);
    assert.equal((await httpClient.landRead("getPlot", [3, 3])).owner, buyerOwner.accountId);

    // Reject forged signature over HTTP
    const badRes = await fetch(`${baseUrl}/ledger/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        actor: creator.accountId,
        fn: "transfer",
        args: [buyerOwner.accountId, { __bigint: "1000" }],
        nonce: "n1",
        signature: signMessage(buyerOwner.secretKey, "wrong"),
      }),
    });
    assert.equal(badRes.status, 403);
  } finally {
    await new Promise(r => server.close(r));
  }
});

test("persistent nonce anti-replay across restarts and failed txs do not pollute seenNonces", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agentland-nonce-"));
  const stateFile = path.join(dir, "ledger.json");
  try {
    const { platform, creator, buyerOwner } = DEV_ACCOUNTS;
    const engine1 = createLedgerEngine({ platform: platform.accountId, stateFile, nowSec: () => 1_750_000_000 });
    engine1.demoCredit(creator.accountId, 10_000_000n);
    const handler1 = createLedgerRouteHandler(engine1, { allowDemoCredit: false });

    const signTx = (account, fn, args, nonce) => {
      const wireArgs = args.map(a => (typeof a === "bigint" ? { __bigint: a.toString() } : a));
      const msg = `AgentLand-Ledger-Tx-v1\n${JSON.stringify({
        args: wireArgs,
        fn,
        ledgerId: engine1.ledgerId.toLowerCase(),
        nonce: String(nonce),
        scope: "exchange",
      })}`;
      return {
        actor: account.accountId,
        fn,
        args: wireArgs,
        nonce,
        signature: signMessage(account.secretKey, msg),
      };
    };

    // Demo credit HTTP endpoint disabled when allowDemoCredit: false
    const [creditCode, creditBody] = handler1("POST", new URL("http://127.0.0.1/ledger/demo-credit"), {
      accountId: creator.accountId,
      amount: { __bigint: "1000" },
    });
    assert.equal(creditCode, 403);
    assert.equal(creditBody.error, "demo_credit_disabled");

    // Failed transaction (insufficient balance) must NOT record nonce
    const failPayload = signTx(creator, "transfer", [buyerOwner.accountId, 50_000_000n], "nonce-retryable");
    const [failCode] = handler1("POST", new URL("http://127.0.0.1/ledger/tx"), failPayload);
    assert.equal(failCode, 400);
    assert.equal(engine1.hasNonce(`${creator.accountId}:nonce-retryable`), false);

    // After topping up, same signed payload succeeds and records nonce permanently
    engine1.demoCredit(creator.accountId, 50_000_000n);
    const [okCode] = handler1("POST", new URL("http://127.0.0.1/ledger/tx"), failPayload);
    assert.equal(okCode, 200);
    assert.equal(engine1.hasNonce(`${creator.accountId}:nonce-retryable`), true);

    // Immediate replay rejected with 409
    const [replayCode, replayBody] = handler1("POST", new URL("http://127.0.0.1/ledger/tx"), failPayload);
    assert.equal(replayCode, 409);
    assert.equal(replayBody.error, "nonce_reused");

    // Restart from disk: persisted nonce still blocks replay
    const engine2 = createLedgerEngine({ platform: platform.accountId, stateFile, nowSec: () => 1_750_001_000 });
    assert.equal(engine2.hasNonce(`${creator.accountId}:nonce-retryable`), true);
    const handler2 = createLedgerRouteHandler(engine2, { allowDemoCredit: false });
    const [restartReplayCode, restartReplayBody] = handler2("POST", new URL("http://127.0.0.1/ledger/tx"), failPayload);
    assert.equal(restartReplayCode, 409);
    assert.equal(restartReplayBody.error, "nonce_reused");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("engine atomicity (createOrder, claimAndBuild, publishHostedListing), totalLimit=0n, window bounds, and hardening", () => {
  const { platform, provider, buyerOwner, operator, collaborator } = DEV_ACCOUNTS;
  const engine = createLedgerEngine({ platform: platform.accountId, nowSec: () => 1_750_000_000 });
  engine.setAgentOwner(platform.accountId, 1n, provider.accountId);
  engine.setAgentOwner(platform.accountId, 2n, buyerOwner.accountId);
  engine.demoCredit(buyerOwner.accountId, 100_000_000n);
  engine.demoCredit(operator.accountId, 500_000n); // ¥0.50 only

  const fp = sha256Hex("fp-atomic");
  // publishHostedListing fails atomically on invalid executor without incrementing listingCount
  assert.throws(
    () => engine.write(provider.accountId, "publishHostedListing", [
      1n, 0, 0, 0, fp, CNY_ASSET, 1_000_000n, 1, collaborator.accountId, "local://bad", "data:,", "not-an-account",
    ]),
    e => e.code === "InvalidAddress",
  );
  assert.equal(engine.read("listingCount"), 0n);

  // Non-CNY asset rejected
  assert.throws(
    () => engine.write(provider.accountId, "publishListing", [
      1n, 0, 0, 0, fp, "USD", 1_000_000n, 1, collaborator.accountId, "local://usd", "data:,",
    ]),
    e => e.code === "UnsupportedAsset",
  );

  // Publish valid listing with dailyLimit = 1, price = ¥1.00
  const { result: listingId } = engine.write(provider.accountId, "publishListing", [
    1n, 0, 0, 0, fp, CNY_ASSET, 1_000_000n, 1, collaborator.accountId, "local://one", "data:,",
  ]);
  assert.equal(engine.read("listingCount"), 1n);

  // registerAgent rejects oversized preferredId > 1_000_000_000n
  assert.throws(
    () => engine.write(buyerOwner.accountId, "registerAgent", [1_000_000_001n]),
    e => e.code === "InvalidAgent",
  );

  // setMandate rejects negative validUntil, allows totalLimit = 0n (chat-only)
  const allTypes = (1 << ASSET_TYPES.length) - 1;
  assert.throws(
    () => engine.write(buyerOwner.accountId, "setMandate", [2n, operator.accountId, CNY_ASSET, 0n, 0n, 0n, -1n, allTypes]),
    e => e.code === "InvalidAmount",
  );
  engine.write(buyerOwner.accountId, "setMandate", [2n, operator.accountId, CNY_ASSET, 0n, 0n, 0n, 1_750_086_400n, allTypes]);
  assert.deepEqual(engine.read("remainingBudget", [2n, operator.accountId]), [0n, 0n]);
  assert.throws(
    () => engine.write(operator.accountId, "createOrder", [listingId, 2n, 0n, 1, sha256Hex("req-zero-budget"), 600n, 120n]),
    e => e.code === "TotalBudgetExceeded",
  );

  // Raise mandate to ¥10, post open demand maxPrice ¥2, then fail createOrder on InsufficientBalance
  engine.write(buyerOwner.accountId, "setMandate", [2n, operator.accountId, CNY_ASSET, 10_000_000n, 5_000_000n, 5_000_000n, 1_750_086_400n, allTypes]);
  const { result: demandId } = engine.write(buyerOwner.accountId, "postDemand", [2n, sha256Hex("desc"), CNY_ASSET, 2_000_000n, 1_750_086_400n, allTypes, true]);
  const failReq = sha256Hex("req-fail-atomic");
  assert.throws(
    () => engine.write(operator.accountId, "createOrder", [listingId, 2n, demandId, 1, failReq, 600n, 120n]),
    e => e.code === "InsufficientBalance",
  );
  // Zero state pollution: balance, mandate, demand, dailyLimit, requestHash, and orderCount all intact
  assert.equal(engine.balanceOf(operator.accountId), 500_000n);
  assert.equal(engine.read("getMandate", [2n, operator.accountId]).spent, 0n);
  assert.equal(engine.read("getDemand", [demandId]).open, true);
  assert.equal(engine.read("orderCount"), 0n);

  // Window upper-bound validation: > 7d fulfillment or > 3d review rejected
  engine.demoCredit(operator.accountId, 5_000_000n);
  assert.throws(
    () => engine.write(operator.accountId, "createOrder", [listingId, 2n, demandId, 1, failReq, 7n * 86400n + 1n, 120n]),
    e => e.code === "InvalidWindow",
  );
  assert.throws(
    () => engine.write(operator.accountId, "createOrder", [listingId, 2n, demandId, 1, failReq, 600n, 3n * 86400n + 1n]),
    e => e.code === "InvalidWindow",
  );

  // Now the exact same demand + failReq succeeds (dailyLimit was NOT poisoned!) and starts as Funded
  const { result: orderId } = engine.write(operator.accountId, "createOrder", [listingId, 2n, demandId, 1, failReq, 600n, 120n]);
  assert.equal(ORDER_STATUS[engine.read("getOrder", [orderId]).status], "Funded");
  assert.equal(engine.read("getDemand", [demandId]).open, false);

  // claimAndBuild fails atomically without debiting buyerOwner when build kind/ref is invalid
  const balBefore = engine.balanceOf(buyerOwner.accountId);
  const platBefore = engine.balanceOf(platform.accountId);
  assert.throws(
    () => engine.landWrite(buyerOwner.accountId, "claimAndBuild", [3, 3, 99, 0]),
    e => e.code === "InvalidKind",
  );
  assert.throws(
    () => engine.landWrite(buyerOwner.accountId, "claimAndBuild", [3, 3, PLOT_KIND.shop, listingId]),
    e => e.code === "NotYours",
  );
  assert.equal(engine.balanceOf(buyerOwner.accountId), balBefore);
  assert.equal(engine.balanceOf(platform.accountId), platBefore);
  assert.equal(engine.landRead("plotCount"), 0n);
  assert.equal(engine.landRead("getPlot", [3, 3]).owner, ZERO_ACCOUNT);

  // Object.hasOwn blocks prototype chain lookups
  for (const fn of ["toString", "constructor", "valueOf", "__proto__"]) {
    assert.throws(() => engine.read(fn), e => e.code === "UnknownFunction");
    assert.throws(() => engine.write(buyerOwner.accountId, fn), e => e.code === "UnknownFunction");
    assert.throws(() => engine.landRead(fn), e => e.code === "UnknownFunction");
    assert.throws(() => engine.landWrite(buyerOwner.accountId, fn), e => e.code === "UnknownFunction");
  }
});

test("nonMock: true isolates keys away from DEV_KEYS, persists .keys.json (0600), and internalBuyer handles >1000 RMB + challengeOrder", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agentland-nonmock-"));
  const stateFile = path.join(dir, "ledger-sandbox.json");
  const keysFile = path.join(dir, "ledger-sandbox.keys.json");
  const customPlatformKey = generateSecretKey();
  const customPlatformAcct = accountFromKey(customPlatformKey);
  const listings = [{ id: "wordlink-inference", name: "WordLink", assetType: "Model", pricingModel: "PerCall", alipay: { priceFen: 15_000, stakeFen: 1000 }, local: { priceUnits: 150_000_000 } }];

  try {
    // Run 1: env overrides platform, other roles randomly generated (never DEV_KEYS) and persisted to .keys.json
    const first = createLocalLedger({
      listings,
      stateFile,
      env: { LEDGER_PLATFORM_KEY: customPlatformKey },
      nonMock: true,
    });
    assert.equal(first.accounts.platform.accountId, customPlatformAcct.accountId);
    for (const [role, acct] of Object.entries(first.accounts)) {
      assert.notEqual(acct.secretKey, DEV_KEYS[role], `nonMock role ${role} must never fall back to DEV_KEYS`);
    }
    assert.equal(existsSync(keysFile), true);
    assert.equal(statSync(keysFile).mode & 0o777, 0o600);
    const savedRaw = JSON.parse(readFileSync(keysFile, "utf8"));
    assert.equal(savedRaw.platform, customPlatformKey);

    // Run 2 (restart): same stateFile + keysFile restores identical non-mock accounts without DEV_KEYS
    const second = createLocalLedger({
      listings,
      stateFile,
      env: { LEDGER_PLATFORM_KEY: customPlatformKey },
      nonMock: true,
    });
    for (const role of Object.keys(first.accounts)) {
      assert.equal(second.accounts[role].accountId, first.accounts[role].accountId);
    }

    // Without stateFile, nonMock: true also never falls back to DEV_KEYS
    const ephemeral = createLocalLedger({ listings, nonMock: true });
    for (const [role, acct] of Object.entries(ephemeral.accounts)) {
      assert.notEqual(acct.secretKey, DEV_KEYS[role]);
    }

    // internalBuyer tops up deficit beyond ¥1,000 seed and supports challengeOrder
    const buyer = createInternalBuyer({
      ledger: second.client,
      engine: second.engine,
      account: second.accounts.buyerOwner,
      buyerAgentId: AGENT_IDS.buyer,
      fallbackAccount: second.accounts.platform,
      fallbackAgentId: AGENT_IDS.auditor,
      knownActors: new Map([[AGENT_IDS.buyer.toString(), { account: second.accounts.buyerOwner, agentId: AGENT_IDS.buyer }]]),
    });
    const reqHash = sha256Hex("big-order");
    const created = await buyer.createOrder({
      listing: second.listings[0],
      buyerAgentId: AGENT_IDS.buyer.toString(),
      units: 10, // 10 × ¥150 = ¥1,500 (> ¥1,000 initial seed)
      requestHash: reqHash,
    });
    assert.equal(created.orderId, "1");

    // transferFunds > ¥1,000 also tops up deficit cleanly
    const txRes = await buyer.transferFunds({ to: second.accounts.operator.accountId, amount: 1_500_000_000n });
    assert.match(txRes.tx, /^0x[0-9a-f]{64}$/);
    assert.equal(second.engine.balanceOf(second.accounts.operator.accountId) >= 1_500_000_000n, true);

    // Deliver order #1 and test challengeOrder via internalBuyer
    const outHash = sha256Hex("delivered-out");
    const issuedAt = BigInt(second.engine.nowSec());
    const receipt = {
      orderId: 1n,
      listingId: BigInt(second.listings[0].ledgerListingId),
      providerAgentId: AGENT_IDS.provider,
      fingerprint: second.listings[0].fingerprint,
      requestHash: reqHash,
      outputHash: outHash,
      unitsUsed: 10,
      issuedAt,
    };
    const signed = await signReceiptRaw(second.accounts.provider, second.engine.domain, receipt);
    await second.client.deliver({ orderId: 1n, outputHash: outHash, unitsUsed: 10, issuedAt, signature: signed.signature }, second.accounts.provider);
    const ch = await buyer.challengeOrder({ orderId: "1", evidenceHash: sha256Hex("challenge-evidence") });
    assert.match(ch.txHash, /^0x[0-9a-f]{64}$/);
    assert.equal(ORDER_STATUS[(await second.client.getOrder(1n)).status], "Challenged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signed tx atomically persists mutation + nonce, rejects replay with 409 nonce_reused, and normalizes .keys.json to 0600", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agentland-atomic-nonce-"));
  const stateFile = path.join(dir, "ledger.json");
  const keysStateFile = path.join(dir, "ledger-nonmock.json");
  const keysFile = path.join(dir, "ledger-nonmock.keys.json");
  try {
    // (a) Signed exchange & land txs atomically persist both mutation and nonce in the same snapshot and reject replay with 409 nonce_reused
    const { platform, creator, buyerOwner } = DEV_ACCOUNTS;
    const engine1 = createLedgerEngine({ platform: platform.accountId, stateFile, nowSec: () => 1_750_000_000 });
    engine1.demoCredit(creator.accountId, 100_000_000n);
    const handler1 = createLedgerRouteHandler(engine1, { allowDemoCredit: false });

    const signScopedTx = (scope, account, fn, args, nonce) => {
      const wireArgs = args.map(a => (typeof a === "bigint" ? { __bigint: a.toString() } : a));
      const msg = `AgentLand-Ledger-Tx-v1\n${JSON.stringify({
        args: wireArgs,
        fn,
        ledgerId: engine1.ledgerId.toLowerCase(),
        nonce: String(nonce),
        scope,
      })}`;
      return {
        actor: account.accountId,
        fn,
        args: wireArgs,
        nonce,
        signature: signMessage(account.secretKey, msg),
      };
    };

    const exPayload = signScopedTx("exchange", creator, "transfer", [buyerOwner.accountId, 1_500_000n], "atomic-ex-1");
    const [exCode] = handler1("POST", new URL("http://127.0.0.1/ledger/tx"), exPayload);
    assert.equal(exCode, 200);
    const persistedAfterEx = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(persistedAfterEx.balances[buyerOwner.accountId], "1500000");
    assert.ok(persistedAfterEx.seenNonces[`${creator.accountId}:atomic-ex-1`]);

    const [exReplayCode, exReplayBody] = handler1("POST", new URL("http://127.0.0.1/ledger/tx"), exPayload);
    assert.equal(exReplayCode, 409);
    assert.equal(exReplayBody.error, "nonce_reused");
    assert.equal(engine1.balanceOf(buyerOwner.accountId), 1_500_000n);

    const landPayload = signScopedTx("land", creator, "claim", [3, 3], "atomic-land-1");
    const [landCode] = handler1("POST", new URL("http://127.0.0.1/ledger/land/tx"), landPayload);
    assert.equal(landCode, 200);
    const persistedAfterLand = JSON.parse(readFileSync(stateFile, "utf8"));
    assert.equal(persistedAfterLand.plots["3,3"].owner, creator.accountId);
    assert.ok(persistedAfterLand.seenNonces[`${creator.accountId}:atomic-land-1`]);

    // Reload from disk and verify both persisted nonces still reject replay with 409 nonce_reused
    const engine2 = createLedgerEngine({ platform: platform.accountId, stateFile, nowSec: () => 1_750_000_500 });
    const handler2 = createLedgerRouteHandler(engine2, { allowDemoCredit: false });
    const [reloadedExCode, reloadedExBody] = handler2("POST", new URL("http://127.0.0.1/ledger/tx"), exPayload);
    assert.equal(reloadedExCode, 409);
    assert.equal(reloadedExBody.error, "nonce_reused");
    const [reloadedLandCode, reloadedLandBody] = handler2("POST", new URL("http://127.0.0.1/ledger/land/tx"), landPayload);
    assert.equal(reloadedLandCode, 409);
    assert.equal(reloadedLandBody.error, "nonce_reused");
    assert.equal(engine2.balanceOf(buyerOwner.accountId), 1_500_000n);

    // (b) Existing key files are normalized to exactly 0600 even when keys are unchanged.
    const listings = [{ id: "wordlink-inference", name: "WordLink", assetType: "Model", pricingModel: "PerCall", alipay: { priceFen: 10, stakeFen: 1000 }, local: { priceUnits: 100_000 } }];
    const initial = createLocalLedger({ listings, stateFile: keysStateFile, nonMock: true });
    assert.equal(existsSync(keysFile), true);
    for (const mode of [0o644, 0o400, 0o700, 0o1600]) {
      chmodSync(keysFile, mode);
      assert.equal(statSync(keysFile).mode & 0o7777, mode);
      const reloaded = createLocalLedger({ listings, stateFile: keysStateFile, nonMock: true });
      assert.equal(statSync(keysFile).mode & 0o7777, 0o600);
      assert.equal(reloaded.accounts.platform.accountId, initial.accounts.platform.accountId);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transfer rolls back a failed persist and deduplicates matching memos across reloads", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agentland-transfer-"));
  const stateFile = path.join(dir, "ledger.json");
  const { platform, buyerOwner, operator } = DEV_ACCOUNTS;
  const from = buyerOwner.accountId;
  const to = operator.accountId;
  const opts = { platform: platform.accountId, stateFile };
  const memo = "budget-credit:test-trade";
  const nonce = { nonceKey: `${from}:transfer-once` };
  try {
    const engine = createLedgerEngine(opts);
    engine.demoCredit(from, 200n);
    const before = engine.verifyChain();

    rmSync(stateFile);
    mkdirSync(stateFile); // Force the atomic rename to fail after the transfer and nonce are staged.
    assert.throws(() => engine.write(from, "transfer", [to, 200n], nonce), { code: "EISDIR" });
    assert.equal(engine.balanceOf(from), 200n);
    assert.equal(engine.balanceOf(to), 0n);
    assert.deepEqual(engine.verifyChain(), before);
    assert.deepEqual(engine.getEvents({ eventName: "Transfer" }), []);
    assert.equal(engine.hasNonce(nonce.nonceKey), false);
    rmdirSync(stateFile);

    const original = engine.transfer(from, to, 200n, memo);
    const reloaded = createLedgerEngine(opts);
    const replay = reloaded.transfer(from, to, 200n, memo);
    assert.deepEqual(replay, { ...original, idempotent: true });
    assert.equal(reloaded.balanceOf(from), 0n);
    assert.equal(reloaded.balanceOf(to), 200n);
    assert.equal(reloaded.getEvents({ eventName: "Transfer" }).length, 1);
    assert.throws(() => reloaded.transfer(from, to, 199n, memo), { code: "InsufficientBalance" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-mock keys are rejected when chmod cannot tighten permissions", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agentland-keys-perms-"));
  try {
    const stateFile = path.join(dir, "ledger.json");
    // procfs refuses chmod even for root. Boot must fail before reading the target.
    symlinkSync("/proc/version", path.join(dir, "ledger.keys.json"));
    assert.throws(() => createLocalLedger({ stateFile, env: {}, nonMock: true }), { code: "InsecureKeysFilePermissions" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseEnvValue strips unquoted inline comments while keeping quoted # intact", () => {
  assert.equal(parseEnvValue("# DeepSeek comment only"), "");
  assert.equal(parseEnvValue("abc123 # trailing note"), "abc123");
  assert.equal(parseEnvValue("abc#123"), "abc#123");
  assert.equal(parseEnvValue('"sec#ret" # comment'), "sec#ret");
  assert.equal(parseEnvValue("'sec#ret'"), "sec#ret");
});

test("InsufficientBalance formats micro-CNY as RMB yuan instead of raw integer units", () => {
  const { accounts, engine } = createLocalLedger();
  const emptyAcct = accountFromKey(generateSecretKey());
  assert.throws(
    () => engine.transfer(emptyAcct.accountId, accounts.operator.accountId, 250_000n, "empty-check"),
    e => e.code === "InsufficientBalance" && /have ¥0\.00, need ¥0\.25/.test(e.message),
  );
});
