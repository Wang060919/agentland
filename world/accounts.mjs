// Accounts of the open world: who somebody is here (a name and a look), how they sign in, and which wallets are
// theirs (docs/GAME.md §2).
//
// What is kept, and what never is:
//   · The password never reaches this service. The page stretches it (PBKDF2-SHA-512, 210,000 rounds) into two
//     keys: one it signs in with (the "authKey"), and one that never leaves the browser and locks the demo
//     wallet. Here the authKey is stretched again (scrypt, a salt per account) and only that is stored: a copy
//     of this file signs nobody in.
//   · A session is a random token the page sends in the Authorization header. Only its hash is kept.
//   · A wallet is put on an account by signing (sign-in.mjs), so nobody can name somebody else's land as theirs.
//     A wallet belongs to one account at a time.
//   · The demo wallet (local network only) is a key the browser makes itself and locks with its second key
//     before it is stored here (the "vault"). This service cannot open it.
import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export const HEROES = 8;
const USERNAME = /^[a-zA-Z0-9_]{3,20}$/;
const AUTH_KEY = /^[0-9a-f]{64}$/;
const ADDRESS = /^al_[0-9a-f]{40}$/i;
const RESERVED = new Set(["admin", "administrator", "agentland", "platform", "system", "root", "support", "official", "dotti", "auditor", "null", "undefined"]);
const MAX_WALLETS = 5, MAX_SESSIONS_EACH = 10, MAX_USERS = 200_000;

const sha256 = text => createHash("sha256").update(text).digest("hex");
const stretch = (key, salt) => new Promise((resolve, reject) => scrypt(Buffer.from(key, "hex"), salt, 32, (error, out) => (error ? reject(error) : resolve(out))));
const refuse = (status, error, hint) => ({ ok: false, status, error, ...(hint && { hint }) });

/** A name as it is shown: no control characters, single spaces, at most 24 characters. Null when nothing is left. */
export function cleanName(text) {
  const name = [...String(text ?? "").replace(/\s+/g, " ").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").replace(/ {2,}/g, " ").trim()].slice(0, 24).join("").trim();
  return name || null;
}

/** The locked demo wallet as the page stores it: its address, and the key under AES-256-GCM. */
function cleanVault(vault) {
  if (vault === null) return null;
  if (!vault || typeof vault !== "object") return undefined;
  const { address, iv, data } = vault;
  if (!ADDRESS.test(String(address)) || !/^[0-9a-f]{24}$/.test(String(iv)) || !/^[0-9a-f]{64,512}$/.test(String(data))) return undefined;
  return { v: 1, address: String(address).toLowerCase(), iv, data };
}

function readJson(file, fallback) {
  try { return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : fallback; } catch { return fallback; }
}
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * @param {object} p
 * @param {string|null} p.stateDir   where accounts and sessions are kept; null keeps them in memory (tests)
 */
export function createAccounts({ stateDir = null, sessionMs = 30 * 86400_000, now = () => Date.now() } = {}) {
  const usersFile = stateDir && path.join(stateDir, "users.json");
  const sessionsFile = stateDir && path.join(stateDir, "sessions.json");
  const users = new Map(); // id → user
  const byName = new Map(); // lowercase username → id
  const byWallet = new Map(); // lowercase address → id
  const sessions = new Map(Object.entries((sessionsFile && readJson(sessionsFile, {})) || {})); // hash of the token → { user, expires }
  for (const u of (usersFile && readJson(usersFile, { users: [] }).users) || []) {
    users.set(u.id, u);
    byName.set(u.username.toLowerCase(), u.id);
    for (const w of u.wallets ?? []) byWallet.set(w.address, u.id);
  }
  // a wrong name costs as much time as a wrong password
  const nobody = { salt: randomBytes(16).toString("hex"), hash: randomBytes(32).toString("hex") };

  const saveUsers = () => { if (usersFile) writeJson(usersFile, { users: [...users.values()] }); };
  const saveSessions = () => { if (sessionsFile) writeJson(sessionsFile, Object.fromEntries(sessions)); };
  const sweep = () => { let gone = false; for (const [key, s] of sessions) if (s.expires < now() || !users.has(s.user)) { sessions.delete(key); gone = true; } return gone; };
  if (sweep()) saveSessions();

  /** What the account's holder sees of it. */
  const own = u => ({ id: u.id, username: u.username, name: u.name, hero: u.hero, createdAt: u.createdAt, wallets: u.wallets.map(w => ({ ...w })), vault: u.vault ?? null });
  /** What everybody sees of it. */
  const shown = u => ({ id: u.id, name: u.name, hero: u.hero });

  return {
    own, shown,
    get size() { return users.size; },
    byId: id => users.get(id) ?? null,

    async register({ username, authKey, name, hero, vault } = {}) {
      const handle = String(username ?? "");
      if (!USERNAME.test(handle)) return refuse(400, "invalid_username", "3 to 20 letters, digits or _");
      if (!AUTH_KEY.test(String(authKey))) return refuse(400, "invalid_auth_key");
      if (RESERVED.has(handle.toLowerCase()) || byName.has(handle.toLowerCase())) return refuse(409, "username_taken");
      if (users.size >= MAX_USERS) return refuse(503, "world_full");
      const look = Number(hero ?? 1);
      if (!Number.isInteger(look) || look < 1 || look > HEROES) return refuse(400, "invalid_hero");
      const locked = vault === undefined ? null : cleanVault(vault);
      if (locked === undefined) return refuse(400, "invalid_vault");
      const salt = randomBytes(16).toString("hex");
      const hash = (await stretch(authKey, salt)).toString("hex");
      if (byName.has(handle.toLowerCase())) return refuse(409, "username_taken"); // two at once
      const user = { id: randomBytes(9).toString("base64url"), username: handle, name: cleanName(name) ?? handle, hero: look, salt, hash, createdAt: now(), wallets: [], vault: locked };
      users.set(user.id, user);
      byName.set(handle.toLowerCase(), user.id);
      saveUsers();
      return { ok: true, user };
    },

    async login({ username, authKey } = {}) {
      if (!AUTH_KEY.test(String(authKey))) return refuse(400, "invalid_auth_key");
      const user = users.get(byName.get(String(username ?? "").toLowerCase()));
      const made = await stretch(authKey, (user ?? nobody).salt);
      if (!user || !timingSafeEqual(made, Buffer.from(user.hash, "hex"))) return refuse(401, "wrong_name_or_password");
      return { ok: true, user };
    },

    /** A new session: the token goes to the page once and is never kept here. */
    open(userId) {
      sweep();
      const mine = [...sessions].filter(([, s]) => s.user === userId);
      for (const [key] of mine.slice(0, Math.max(0, mine.length - MAX_SESSIONS_EACH + 1))) sessions.delete(key);
      const token = randomBytes(32).toString("base64url"), expires = now() + sessionMs;
      sessions.set(sha256(token), { user: userId, expires });
      saveSessions();
      return { token, expiresAt: new Date(expires).toISOString() };
    },
    /** Whose session a token is, or null. */
    who(token) {
      const key = token && sha256(token), s = key && sessions.get(key);
      if (!s) return null;
      if (s.expires < now()) { sessions.delete(key); return null; }
      return users.get(s.user) ?? null;
    },
    close(token) {
      if (token && sessions.delete(sha256(token))) saveSessions();
    },

    /** Change the name, the look or the locked demo wallet. */
    update(userId, { name, hero, vault } = {}) {
      const user = users.get(userId);
      if (!user) return refuse(404, "no_account");
      if (name !== undefined) {
        const next = cleanName(name);
        if (!next) return refuse(400, "invalid_name");
        user.name = next;
      }
      if (hero !== undefined) {
        if (!Number.isInteger(hero) || hero < 1 || hero > HEROES) return refuse(400, "invalid_hero");
        user.hero = hero;
      }
      if (vault !== undefined) {
        const locked = cleanVault(vault);
        if (locked === undefined) return refuse(400, "invalid_vault");
        user.vault = locked;
      }
      saveUsers();
      return { ok: true, user };
    },

    /** Put a wallet on an account. The caller has checked the signature (service.mjs). `kind`: "demo" for the wallet the page made, else "own". */
    link(userId, address, kind = "own") {
      const user = users.get(userId), wallet = String(address).toLowerCase();
      if (!user) return refuse(404, "no_account");
      if (!ADDRESS.test(wallet)) return refuse(400, "invalid_address");
      const holder = byWallet.get(wallet);
      if (holder && holder !== userId) return refuse(409, "wallet_taken", "this wallet is on another account");
      if (!holder) {
        if (user.wallets.length >= MAX_WALLETS) return refuse(409, "too_many_wallets", `an account holds at most ${MAX_WALLETS} wallets`);
        user.wallets.push({ address: wallet, kind: kind === "demo" ? "demo" : "own", addedAt: now() });
        byWallet.set(wallet, userId);
        saveUsers();
      }
      return { ok: true, user };
    },
    unlink(userId, address) {
      const user = users.get(userId), wallet = String(address).toLowerCase();
      if (!user) return refuse(404, "no_account");
      if (byWallet.get(wallet) !== userId) return refuse(404, "not_your_wallet");
      user.wallets = user.wallets.filter(w => w.address !== wallet);
      byWallet.delete(wallet);
      if (user.vault?.address === wallet) user.vault = null;
      saveUsers();
      return { ok: true, user };
    },

    /** Whose wallet this is, as everybody may see it: a name and a look. */
    holder(address) {
      const user = users.get(byWallet.get(String(address).toLowerCase()));
      return user ? shown(user) : null;
    },
    /** Every wallet that is on an account, with its holder's name and look. */
    directory(limit = 5000) {
      const out = {};
      let n = 0;
      for (const [wallet, id] of byWallet) { if (n++ >= limit) break; const u = users.get(id); if (u) out[wallet] = shown(u); }
      return out;
    },
  };
}
