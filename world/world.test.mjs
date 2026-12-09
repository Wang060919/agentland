// The pixel office's service: accounts, linked accounts, presence, and local office plots.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLocalLedger } from "../exchange/ledger/client.mjs";
import { LAND_ID, LEDGER_ID, accountFromKey, generateSecretKey } from "../exchange/ledger/crypto.mjs";
import { AGENT_IDS, DEV_KEYS } from "../exchange/ledger/dev-keys.mjs";
import { plotOfKey, ringPrice } from "../exchange/ledger/types.mjs";
import { cleanName, createAccounts } from "./accounts.mjs";
import { DRIP } from "./ledger.mjs";
import { cleanSay, createPresence, createWorkBoard } from "./presence.mjs";
import { startWorld } from "./server.mjs";
import { createWorldService, listen } from "./service.mjs";
import { linkMessage, workMessage } from "./sign-in.mjs";

const key = n => String(n).repeat(64).slice(0, 64);
const tmp = () => mkdtempSync(path.join(os.tmpdir(), "agentland-world-"));
const PAGE = "http://localhost:5180";

test("注册、登录、重启后还在 / accounts: register, sign in, still there after a restart", async () => {
  const dir = tmp();
  try {
    const a = createAccounts({ stateDir: dir });
    const made = await a.register({ username: "Mira_01", authKey: key(1), name: "  米拉\u0000 的 小屋 ", hero: 3 });
    assert.equal(made.ok, true);
    assert.equal(made.user.name, "米拉 的 小屋");
    assert.equal(a.own(made.user).hero, 3);
    assert.equal((await a.register({ username: "mira_01", authKey: key(2) })).error, "username_taken");
    assert.equal((await a.register({ username: "Admin", authKey: key(2) })).error, "username_taken");
    for (const bad of ["ab", "has space", "名字", "x".repeat(21)]) assert.equal((await a.register({ username: bad, authKey: key(2) })).error, "invalid_username");
    assert.equal((await a.register({ username: "nohero", authKey: key(2), hero: 9 })).error, "invalid_hero");
    assert.equal((await a.register({ username: "rawpass", authKey: "hunter2" })).error, "invalid_auth_key");

    assert.equal((await a.login({ username: "MIRA_01", authKey: key(1) })).ok, true);
    assert.equal((await a.login({ username: "Mira_01", authKey: key(2) })).error, "wrong_name_or_password");
    assert.equal((await a.login({ username: "nobody", authKey: key(1) })).error, "wrong_name_or_password");

    const { token } = a.open(made.user.id);
    assert.equal(a.who(token).username, "Mira_01");
    assert.equal(a.who("not-a-token"), null);

    const disk = readFileSync(path.join(dir, "users.json"), "utf8") + readFileSync(path.join(dir, "sessions.json"), "utf8");
    assert.ok(!disk.includes(key(1)) && !disk.includes(token));

    const again = createAccounts({ stateDir: dir });
    assert.equal(again.who(token).username, "Mira_01");
    assert.equal((await again.login({ username: "mira_01", authKey: key(1) })).ok, true);
    again.close(token);
    assert.equal(createAccounts({ stateDir: dir }).who(token), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("会话会过期 / a session ends", async () => {
  let t = 1_000_000;
  const a = createAccounts({ sessionMs: 1000, now: () => t });
  const { user } = await a.register({ username: "shortly", authKey: key(3) });
  const { token } = a.open(user.id);
  assert.equal(a.who(token).id, user.id);
  t += 1001;
  assert.equal(a.who(token), null);
});

test("名字和说的话都收拾干净 / names and speech are cleaned", () => {
  assert.equal(cleanName("  a\tb\n"), "a b");
  assert.equal(cleanName("\u0007​ "), null);
  assert.equal([...cleanName("字".repeat(40))].length, 24);
  assert.equal(cleanSay(" hi\u0000  there "), "hi there");
  assert.equal([...cleanSay("x".repeat(200))].length, 80);
  assert.equal(cleanSay("   "), null);
});

test("谁在世界里：过一会儿不报到就不在了 / presence: gone a few seconds after the last word", () => {
  let t = 0;
  const p = createPresence({ now: () => t, staleMs: 5000 });
  const mira = { id: "m", name: "Mira", hero: 2 }, leo = { id: "l", name: "Leo", hero: 5 };
  assert.equal(p.put(mira, { x: 10.4, y: -20.6, say: "hello" }), true);
  assert.equal(p.put(leo, { x: 1e9, y: 0 }), false);
  assert.equal(p.put(leo, { x: "nowhere", y: 0 }), false);
  p.put(leo, { x: 5, y: 5 });
  assert.deepEqual(p.list("l"), [{ id: "m", name: "Mira", hero: 2, x: 10, y: -21, say: "hello" }]);
  t = 3000; p.put(mira, { x: 11, y: -20 });
  assert.equal(p.list("l")[0].say, "hello");
  t = 9000; p.put(leo, { x: 5, y: 5 });
  assert.deepEqual(p.list().map(x => x.id), ["l"]);
});

async function service(extra = {}) {
  const world = await startWorld({ network: "alipay", ledgerId: LEDGER_ID, allowDemoCredit: false, port: 0, stateDir: null, log: () => {}, ...extra });
  const call = async (method, at, { body, token, origin = PAGE } = {}) => {
    const res = await fetch(`${world.url}${at}`, { method, headers: { ...(origin && { origin }), ...(body && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
    return { status: res.status, headers: res.headers, body: res.status === 204 ? null : await res.json() };
  };
  return { world, call };
}

test("只有我们的页面能用；账号、改名、换形象 / only our pages may ask; an account, its name and look", async () => {
  const { world, call } = await service();
  try {
    assert.equal((await call("GET", "/config", { origin: "https://evil.example" })).status, 403);
    const pre = await call("OPTIONS", "/register");
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get("access-control-allow-origin"), PAGE);

    const config = (await call("GET", "/config")).body;
    assert.deepEqual({ network: config.network, land: config.land, demoCredit: config.demoCredit }, { network: "alipay", land: null, demoCredit: false });

    const made = await call("POST", "/register", { body: { username: "mira", authKey: key(1), hero: 4 } });
    assert.equal(made.status, 200);
    const { token } = made.body;
    assert.deepEqual({ username: made.body.user.username, name: made.body.user.name, hero: made.body.user.hero, wallets: made.body.user.wallets }, { username: "mira", name: "mira", hero: 4, wallets: [] });
    assert.equal(made.body.user.hash, undefined);
    assert.equal(made.body.user.salt, undefined);

    assert.equal((await call("GET", "/me")).status, 401);
    assert.equal((await call("GET", "/me", { token })).body.user.username, "mira");
    const changed = await call("POST", "/me", { token, body: { name: "米拉", hero: 7 } });
    assert.deepEqual([changed.body.user.name, changed.body.user.hero], ["米拉", 7]);
    assert.equal((await call("POST", "/me", { token, body: { hero: 99 } })).status, 400);
    assert.equal((await call("POST", "/me", { token, body: { vault: { address: "al_12", iv: "00", data: "ff" } } })).body.error, "invalid_vault");

    const back = await call("POST", "/login", { body: { username: "Mira", authKey: key(1) } });
    assert.equal(back.status, 200);
    assert.equal((await call("POST", "/login", { body: { username: "mira", authKey: key(9) } })).status, 401);
    assert.equal((await call("POST", "/demo-credit", { token, body: { address: accountFromKey(generateSecretKey()).address } })).status, 404);

    await call("POST", "/logout", { token });
    assert.equal((await call("GET", "/me", { token })).status, 401);
    assert.equal((await call("GET", "/me", { token: back.body.token })).status, 200);
    assert.equal((await call("GET", "/nothing")).status, 404);
  } finally { await world.stop(); }
});

test("猜密码有次数限制 / guessing a password is rate-limited", async () => {
  const { world, call } = await service();
  try {
    await call("POST", "/register", { body: { username: "target", authKey: key(1) } });
    const tries = [];
    for (let i = 0; i < 12; i++) tries.push((await call("POST", "/login", { body: { username: "target", authKey: key(5) } })).status);
    assert.deepEqual(tries.slice(0, 10), Array(10).fill(401));
    assert.deepEqual(tries.slice(10), [429, 429]);
    assert.equal((await call("POST", "/login", { body: { username: "target", authKey: key(1) } })).status, 429);
  } finally { await world.stop(); }
});

test("签名才能把账户绑定到办公档案，一个账户只属于一个档案 / an account joins a profile by Ed25519 signing, and only one profile", async () => {
  const { world, call } = await service();
  try {
    const wallet = accountFromKey(generateSecretKey()), other = accountFromKey(generateSecretKey());
    const mira = (await call("POST", "/register", { body: { username: "mira", authKey: key(1) } })).body;
    const leo = (await call("POST", "/register", { body: { username: "leo", authKey: key(2), name: "Leo" } })).body;
    const link = async (who, signer, { as = signer.address, kind } = {}) => {
      const asked = (await call("POST", "/wallets/challenge", { token: who.token, body: { address: as } })).body;
      const signature = await signer.signMessage({ message: linkMessage({ site: PAGE, ...asked }) });
      return call("POST", "/wallets/link", { token: who.token, body: { address: as, nonce: asked.nonce, signature, kind } });
    };
    assert.equal((await link(mira, other, { as: wallet.address })).body.error, "bad_signature");
    const linked = await link(mira, wallet, { kind: "demo" });
    assert.equal(linked.status, 200);
    assert.deepEqual(linked.body.user.wallets.map(w => [w.address, w.kind]), [[wallet.address.toLowerCase(), "demo"]]);
    assert.equal((await link(mira, wallet)).status, 200);
    assert.equal((await link(leo, wallet)).body.error, "wallet_taken");

    const asked = (await call("POST", "/wallets/challenge", { token: mira.token, body: { address: other.address } })).body;
    const signature = await other.signMessage({ message: linkMessage({ site: PAGE, ...asked }) });
    assert.equal((await call("POST", "/wallets/link", { token: leo.token, body: { address: other.address, nonce: asked.nonce, signature } })).body.error, "challenge_expired");
    assert.equal((await call("POST", "/wallets/link", { token: mira.token, body: { address: other.address, nonce: asked.nonce, signature } })).body.error, "challenge_expired");

    assert.deepEqual((await call("GET", "/directory")).body.people, { [wallet.address.toLowerCase()]: { id: mira.user.id, name: "mira", hero: 1 } });

    const vault = { address: wallet.address, iv: "ab".repeat(12), data: "cd".repeat(48) };
    assert.equal((await call("POST", "/me", { token: mira.token, body: { vault } })).body.user.vault.address, wallet.address.toLowerCase());
    assert.equal((await call("POST", "/wallets/unlink", { token: leo.token, body: { address: wallet.address } })).status, 404);
    const left = await call("POST", "/wallets/unlink", { token: mira.token, body: { address: wallet.address } });
    assert.deepEqual([left.body.user.wallets, left.body.user.vault], [[], null]);
    assert.equal((await link(leo, wallet)).status, 200);
  } finally { await world.stop(); }
});

test("在世界里走：互相看得见 / walking the world: people see each other", async () => {
  const { world, call } = await service();
  try {
    const mira = (await call("POST", "/register", { body: { username: "mira", authKey: key(1), hero: 2 } })).body;
    const leo = (await call("POST", "/register", { body: { username: "leo", authKey: key(2), hero: 6 } })).body;
    assert.equal((await call("POST", "/presence", { body: { x: 0, y: 0 } })).status, 401);
    assert.deepEqual((await call("POST", "/presence", { token: mira.token, body: { x: 120, y: -340, say: "有人吗" } })).body.people, []);
    assert.deepEqual((await call("POST", "/presence", { token: leo.token, body: { x: 5, y: 6 } })).body.people, [{ id: mira.user.id, name: "mira", hero: 2, x: 120, y: -340, say: "有人吗" }]);
    assert.equal((await call("GET", "/presence")).body.people.length, 2);
    assert.equal((await call("POST", "/presence", { token: leo.token, body: { x: 9e9, y: 0 } })).status, 400);
    await call("POST", "/logout", { token: leo.token });
    assert.deepEqual((await call("GET", "/presence")).body.people.map(p => p.name), ["mira"]);
  } finally { await world.stop(); }
});

test("哪些 Agent 在干活：只认更新的一句，停报就熄灯 / the work board: only a newer word counts, and silence puts the light out", () => {
  let t = 1_000_000;
  const b = createWorkBoard({ now: () => t, staleMs: 20_000, keepMs: 180_000 });
  assert.equal(b.put("61", "code", 100), true);
  assert.deepEqual(b.list(), [{ id: "61", doing: "code", since: 1_000_000 }]);
  t += 5000; assert.equal(b.put("61", "code", 200), true);
  assert.equal(b.list()[0].since, 1_000_000);
  t += 1000; assert.equal(b.put("61", "browse", 300), true);
  assert.deepEqual(b.list(), [{ id: "61", doing: "browse", since: 1_006_000 }]);
  assert.equal(b.put("61", "code", 300), false);
  assert.equal(b.put("61", "code", 150), false);
  assert.equal(b.put("61", null, 400), true);
  assert.deepEqual(b.list(), []); assert.equal(b.size, 0);
  assert.equal(b.put("7", "test", 50), true);
  t += 21_000; assert.deepEqual(b.list(), []);
  assert.equal(b.put("7", "test", 50), false);
  assert.equal(b.put("61", "browse", 300), false);
  t += 200_000; assert.equal(b.put("7", "test", 50), true);
  const small = createWorkBoard({ now: () => t, max: 1 });
  small.put("1", "code", 1);
  assert.equal(small.put("2", "code", 1), true);
  assert.deepEqual(small.list().map(a => a.id), ["1"]);
});

test("Agent 在干什么：它的服务签名说了才算，别人冒充不了 / what an agent is doing: said and signed by its own service, by nobody else", async () => {
  let t = Date.parse("2026-12-03T08:00:00Z"), asked = 0, ledgerDown = false;
  const world = { network: "alipay", ledgerId: LEDGER_ID, settleAsset: "CNY", land: null };
  const operator = accountFromKey(generateSecretKey()), stranger = accountFromKey(generateSecretKey());
  const named = new Set([`61|${operator.address.toLowerCase()}`]);
  const speaksFor = async (agent, key) => { asked += 1; if (ledgerDown) throw new Error("no answer"); return named.has(`${agent}|${key.toLowerCase()}`); };
  const svc = createWorldService({ accounts: createAccounts({ stateDir: null }), presence: createPresence({ now: () => t }), world, work: createWorkBoard({ now: () => t }), speaksFor, now: () => t, log: () => {} });
  const server = await listen(svc.handler, 0);
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = async (body, origin = null) => { const res = await fetch(`${url}/agents/activity`, { method: "POST", headers: { "content-type": "application/json", ...(origin && { origin }) }, body: JSON.stringify(body) }); return { status: res.status, body: await res.json() }; };
  const word = async (account, agent, doing, at, as = {}) => ({ agent, operator: account.address, doing, at, signature: await account.signMessage({ message: workMessage({ ledgerId: world.ledgerId, agent, doing, at, ...as }) }) });
  const working = async () => (await (await fetch(`${url}/presence`, { headers: { origin: PAGE } })).json()).agents;
  try {
    assert.deepEqual(await working(), []);
    assert.deepEqual(await post(await word(operator, "61", "code", t)), { status: 200, body: { ok: true } });
    assert.deepEqual(await working(), [{ id: "61", doing: "code", since: t }]);
    assert.equal((await (await fetch(`${url}/health`)).json()).working, 1);

    for (const doing of ["src/secret.py", "<b>x</b>", 5, "", ["code"]]) assert.equal((await post({ ...(await word(operator, "61", "code", t + 1)), doing })).body.error, "invalid_report");
    for (const bad of [{ agent: "sixty-one" }, { agent: "061" }, { operator: "al_12" }, { at: "now" }, { at: 1.5 }, { signature: "ed25519:00:00" }]) assert.equal((await post({ ...(await word(operator, "61", "code", t + 1)), ...bad })).status, 400);

    assert.equal((await post(await word(stranger, "61", "browse", t + 2))).body.error, "not_its_operator");
    assert.equal((await post({ ...(await word(operator, "61", "browse", t + 2)), agent: "62" })).body.error, "bad_signature");
    assert.equal((await post({ ...(await word(operator, "61", "browse", t + 2)), doing: "test" })).body.error, "bad_signature");
    assert.equal((await post({ ...(await word(operator, "61", "browse", t + 2)), at: t + 3 })).body.error, "bad_signature");
    assert.equal((await post({ ...(await word(stranger, "61", "browse", t + 2)), operator: operator.address })).body.error, "bad_signature");
    assert.equal((await post(await word(operator, "61", "browse", t + 2, { ledgerId: "other-ledger" }))).body.error, "bad_signature");
    assert.equal((await post(await word(operator, "62", "browse", t + 2))).body.error, "not_its_operator");
    assert.deepEqual(await working(), [{ id: "61", doing: "code", since: t }]);

    assert.equal((await post(await word(operator, "61", "code", t))).body.error, "old_report");
    assert.equal((await post(await word(operator, "61", "browse", t - 5))).body.error, "old_report");
    assert.equal((await post(await word(operator, "61", "browse", t - 120_000))).body.error, "stale_report");
    assert.equal((await post(await word(operator, "61", "browse", t + 120_000))).body.error, "stale_report");

    const before = asked;
    t += 4000; assert.equal((await post(await word(operator, "61", "browse", t))).status, 200);
    assert.equal(asked, before);
    assert.deepEqual(await working(), [{ id: "61", doing: "browse", since: t }]);
    assert.equal((await fetch(`${url}/presence`, { headers: { origin: "https://evil.example" } })).status, 403);
    assert.equal((await post(await word(operator, "61", "test", t + 1), "https://evil.example")).status, 403);

    t += 1000; assert.equal((await post(await word(operator, "61", null, t))).status, 200);
    assert.deepEqual(await working(), []);
    t += 1000; await post(await word(operator, "61", "doc", t));
    assert.equal((await working()).length, 1);
    t += 25_000; assert.deepEqual(await working(), []);

    named.clear();
    t += 6 * 60_000; assert.equal((await post(await word(operator, "61", "code", t))).body.error, "not_its_operator");
    ledgerDown = true;
    t += 60_000; assert.deepEqual(await post(await word(operator, "61", "code", t)), { status: 503, body: { error: "ledger_unavailable" } });
    assert.deepEqual(await working(), []);
  } finally { await new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }); }
});

test("没接台账的世界不收 Agent 的上报 / a world without a ledger takes no word from agents", async () => {
  const { world, call } = await service();
  try {
    const me = accountFromKey(generateSecretKey()), at = Date.now();
    const said = await call("POST", "/agents/activity", { origin: null, body: { agent: "61", operator: me.address, doing: "code", at, signature: await me.signMessage({ message: workMessage({ ledgerId: LEDGER_ID, agent: "61", doing: "code", at }) }) } });
    assert.deepEqual([said.status, said.body.error], [503, "no_ledger"]);
    assert.deepEqual((await call("GET", "/presence")).body.agents, []);
  } finally { await world.stop(); }
});

test("本地演示模式：像素办公室地块、体验金领取与工位认领 / local demo mode: office plots, demo CNY credit, and plot claiming", async () => {
  const dir = tmp();
  const stack = createLocalLedger({ land: true });
  try {
    const world = await startWorld({ network: "local", ledger: stack.client, land: LAND_ID, port: 0, stateDir: dir, log: () => {} });
    try {
      assert.equal(world.land, LAND_ID);
      const call = async (method, at, { body, token } = {}) => {
        const res = await fetch(`${world.url}${at}`, { method, headers: { origin: PAGE, ...(body && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
        return { status: res.status, body: await res.json() };
      };
      const config = (await call("GET", "/config")).body;
      assert.equal(config.land.id, LAND_ID);
      assert.deepEqual(config.land.rules, { centerRadius: 2, maxRadius: 64, basePrice: "50000000", floorPrice: "1000000", decayBps: 8500 });
      assert.equal(config.demoCredit, true);
      assert.deepEqual(plotOfKey(await stack.client.landRead("homePlot", [AGENT_IDS.buyer])), { x: -3, y: 1 });

      const wallet = accountFromKey(generateSecretKey());
      const me = (await call("POST", "/register", { body: { username: "settler", authKey: key(7) } })).body;
      assert.equal((await call("POST", "/demo-credit", { token: me.token, body: { address: wallet.address } })).body.error, "not_your_wallet");
      const asked = (await call("POST", "/wallets/challenge", { token: me.token, body: { address: wallet.address } })).body;
      await call("POST", "/wallets/link", { token: me.token, body: { address: wallet.address, nonce: asked.nonce, signature: await wallet.signMessage({ message: linkMessage({ site: PAGE, ...asked }) }), kind: "demo" } });
      const drip = await call("POST", "/demo-credit", { token: me.token, body: { address: wallet.address } });
      assert.deepEqual([drip.status, drip.body.cny, drip.body.currency], [200, DRIP.cny.toString(), "CNY"]);
      assert.equal((await call("POST", "/demo-credit", { token: me.token, body: { address: wallet.address } })).status, 429);

      await stack.client.landWrite(wallet, "claim", [4, -2]);
      const balance = await stack.client.balanceOf(wallet.address);
      assert.equal(balance, DRIP.cny - ringPrice(4));
      const plot = await stack.client.landRead("getPlot", [4, -2]);
      assert.equal(plot.owner.toLowerCase(), wallet.address.toLowerCase());

      const operator = accountFromKey(DEV_KEYS.operator), agent = String(AGENT_IDS.buyer), at = Date.now();
      const word = async (account, doing, stamp) => ({ agent, operator: account.address, doing, at: stamp, signature: await account.signMessage({ message: workMessage({ ledgerId: config.ledgerId, agent, doing, at: stamp }) }) });
      assert.equal((await call("POST", "/agents/activity", { body: await word(wallet, "code", at) })).body.error, "not_its_operator");
      assert.equal((await call("POST", "/agents/activity", { body: await word(operator, "code", at) })).status, 200);
      assert.deepEqual((await call("GET", "/presence")).body.agents.map(a => [a.id, a.doing]), [[agent, "code"]]);
    } finally { await world.stop(); }
  } finally { await stack.stop(); rmSync(dir, { recursive: true, force: true }); }
});
