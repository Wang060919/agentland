// The world's accounts on screen (docs/GAME.md §2): the dialog that signs somebody in or registers them, and the
// card that shows who is signed in, their wallets, and what they can do about both. The account itself is
// shell/lib/user.ts; the password never leaves this page.
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  ALIPAY_PERSONAS,
  clearAlipaySession,
  consumeOAuthCallbackFromHash,
  fetchAlipayHealth,
  isDemoPersonaSession,
  loginAlipayDemoPersona,
  personaFromRole,
  saveOAuthState,
  startAlipayOAuth,
  useAlipaySession,
  type AlipayMode,
  type AlipayPersonaKey,
} from "../lib/alipay";
import { balanceOf, formatAmount, sameAccount, short, type Address } from "../lib/ledger";
import { IS_ALIPAY, IS_LOCAL } from "../lib/config";
import { usePoll } from "../lib/hooks";
import { pick, tr } from "../lib/i18n";
import { HEROES, askSignIn, drip, explainWorld, linkAccount, login, logout, register, unlinkAccount, updateProfile, useSignInAsked, useUser, worldConfig } from "../lib/user";
import { signText, useIdentity } from "../lib/identity";
import { Button, Field, inputCls } from "./ui";

/** Somebody's look, cut to the face: the walking figures of the world are the portraits too. */
export function HeroFace({ hero, size = 36, className = "" }: { hero: number; size?: number; className?: string }) {
  const n = Number.isInteger(hero) && hero >= 1 && hero <= HEROES ? hero : 1;
  return (
    <span className={`inline-block shrink-0 overflow-hidden rounded-full border border-line bg-rule ${className}`} style={{ width: size, height: size }} aria-hidden>
      <img src={`/art/hero_${n}.webp`} alt="" draggable={false} className="block h-auto w-full max-w-none" style={{ transform: "scale(1.25)", transformOrigin: "50% 12%" }} />
    </span>
  );
}

function HeroPicker({ value, onChange }: { value: number; onChange: (hero: number) => void }) {
  return (
    <div role="radiogroup" aria-label={tr("形象", "Look")} className="grid grid-cols-8 gap-1.5">
      {Array.from({ length: HEROES }, (_, i) => i + 1).map(n => (
        <button key={n} type="button" role="radio" aria-checked={n === value} aria-label={tr(`形象 ${n}`, `Look ${n}`)} onClick={() => onChange(n)}
          className={`grid aspect-[5/8] place-items-end overflow-hidden rounded-lg border-2 bg-paper px-0.5 pt-1 ${n === value ? "border-seal" : "border-line hover:border-ink-2"}`}>
          <img src={`/art/hero_${n}.webp`} alt="" draggable={false} className="max-h-full w-full object-contain object-bottom" />
        </button>
      ))}
    </div>
  );
}

function generateOAuthState() {
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** The one sign-in dialog of the app. Mounted once per page; opened from anywhere with askSignIn(). */
export function SignInDialog() {
  const asked = useSignInAsked();
  const id = useIdentity();
  const [oauthCallbackErr, setOauthCallbackErr] = useState<string | null>(null);

  useEffect(() => {
    const handle = () => {
      const res = consumeOAuthCallbackFromHash();
      if (!res) return;
      if (res.ok && res.session) {
        setOauthCallbackErr(null);
        id.setRole(ALIPAY_PERSONAS[res.session.persona].walletRole);
        askSignIn(null);
      } else {
        setOauthCallbackErr(res.error || tr("支付宝授权失败，请重试", "Alipay authorization failed; please try again"));
        askSignIn("login");
      }
    };
    handle();
    window.addEventListener("hashchange", handle);
    return () => window.removeEventListener("hashchange", handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!asked) return null;
  return <SignInForm first={asked} initialOauthError={oauthCallbackErr} onClearOauthError={() => setOauthCallbackErr(null)} />;
}

function alipayModeMeta(mode?: AlipayMode) {
  if (mode === "aipay" || mode === "dual") {
    return {
      label: tr("支付宝 Agent Pay", "Alipay Agent Pay"),
      acct: tr("支付宝托管结算账户", "Alipay settlement account"),
      linked: tr("绑定的支付宝结算账户", "Linked Alipay accounts"),
      drip: tr("领体验额度", "Add demo funds"),
      dripDone: tr("体验额度已到账", "Demo funds added"),
      bal: tr("人民币余额", "RMB"),
    };
  }
  if (mode === "sandbox") {
    return {
      label: tr("支付宝沙箱", "Alipay Sandbox"),
      acct: tr("支付宝沙箱托管账户", "Alipay sandbox account"),
      linked: tr("绑定的沙箱结算账户", "Linked sandbox accounts"),
      drip: tr("领沙箱体验金", "Get sandbox funds"),
      dripDone: tr("沙箱体验金已到账", "Sandbox funds added"),
      bal: tr("沙箱余额", "sandbox"),
    };
  }
  return {
    label: tr("本地演示模式", "Local Demo Mode"),
    acct: tr("本地演示结算账户", "Local demo account"),
    linked: tr("绑定的演示结算账户", "Linked demo accounts"),
    drip: tr("领演示体验金", "Get demo funds"),
    dripDone: tr("演示体验金已到账", "Demo funds added"),
    bal: tr("演示余额", "demo"),
  };
}

function AlipayIdentityPanel({
  onPicked,
  initialError,
  onClearError,
  modeMeta,
  alipayMode,
}: {
  onPicked?: () => void;
  initialError?: string | null;
  onClearError?: () => void;
  modeMeta: ReturnType<typeof alipayModeMeta>;
  alipayMode?: AlipayMode;
}) {
  const id = useIdentity();
  const session = useAlipaySession();
  const [oauthBusy, setOauthBusy] = useState(false);
  const [oauthErr, setOauthErr] = useState<string | null>(initialError ?? null);
  const isDemo = isDemoPersonaSession(session?.userId);
  const activePersona: AlipayPersonaKey = session?.persona ?? personaFromRole(id.role);
  const isMock = alipayMode === "mock";

  useEffect(() => {
    if (initialError) setOauthErr(initialError);
  }, [initialError]);

  useEffect(() => {
    const res = consumeOAuthCallbackFromHash();
    if (!res) return;
    if (res.ok && res.session) {
      setOauthErr(null);
      onClearError?.();
      id.setRole(ALIPAY_PERSONAS[res.session.persona].walletRole);
      onPicked?.();
    } else {
      setOauthErr(res.error || tr("支付宝授权失败，请重试", "Alipay authorization failed; please try again"));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function switchPersona(key: AlipayPersonaKey) {
    const spec = ALIPAY_PERSONAS[key];
    loginAlipayDemoPersona(key);
    id.setRole(spec.walletRole);
    setOauthErr(null);
    onClearError?.();
    onPicked?.();
  }

  async function oauthLogin() {
    setOauthBusy(true);
    setOauthErr(null);
    onClearError?.();
    try {
      const oauthState = generateOAuthState();
      saveOAuthState(oauthState);
      const res = await startAlipayOAuth(oauthState);
      if (res.mode === "mock") {
        switchPersona("buyer");
        return;
      }
      if (res.url) {
        window.location.assign(res.url);
        return;
      }
      throw new Error(tr("网关未返回有效的支付宝 OAuth 授权地址", "Gateway did not return a valid Alipay OAuth URL"));
    } catch (e: any) {
      setOauthErr(e?.message || tr("支付宝 OAuth 授权请求失败，请检查网关连接或配置", "Alipay OAuth request failed; check gateway status or configuration"));
    } finally {
      setOauthBusy(false);
    }
  }

  return (
    <div className="mb-4 rounded-xl border-2 border-[var(--color-alipay)]/45 bg-[var(--color-alipay)]/5 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="inline-flex size-5 items-center justify-center rounded bg-[var(--color-alipay)] text-[11px] font-extrabold text-white">
            {tr("支", "A")}
          </span>
          <span className="text-[13px] font-bold text-ink">{session?.verified ? tr("支付宝实名身份", "Alipay Verified Identity") : tr("支付宝 OAuth 登录", "Alipay OAuth Sign-In")}</span>
        </div>
        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--color-alipay)]/40 bg-card px-2 py-0.5 text-[10.5px] font-bold text-[var(--color-alipay)]">
          {modeMeta.label}{session?.verified ? ` · ${tr("已实名", "Verified")}` : ""}{session?.creditScore !== undefined ? ` · ${tr("信用护盾", "Credit Shield")}` : ""}
          {session?.creditScore !== undefined && <span className="num">({session.creditScore})</span>}
        </span>
      </div>
      {session && !isDemo && (
        <div className="mt-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--color-alipay)]/30 bg-card px-2.5 py-1.5 text-[11.5px]">
          <span className="truncate text-ink">{tr("已授权：", "Signed in: ")}<b>{session.nickName}</b> <span className="num text-mute">({session.alipayAccount})</span></span>
          <button type="button" className="shrink-0 text-mute underline hover:text-ink" onClick={clearAlipaySession}>{tr("退出", "Sign out")}</button>
        </div>
      )}
      <div className="mt-2.5">
        <button
          type="button"
          disabled={oauthBusy}
          onClick={oauthLogin}
          className="flex w-full items-center justify-center gap-2 rounded-lg bg-[var(--color-alipay)] px-3 py-2 text-[13px] font-bold text-white hover:opacity-95 disabled:opacity-50"
        >
          {oauthBusy ? tr("正在跳转支付宝授权…", "Redirecting to Alipay OAuth…") : tr("支付宝 OAuth 授权登录", "Sign in with Alipay OAuth")}
        </button>
      </div>
      {oauthErr && <p role="alert" className="mt-2 rounded-lg border border-seal-deep/40 bg-seal/10 px-2.5 py-1.5 text-[11.5px] text-seal-deep">{oauthErr}</p>}
      {isMock && (
        <div className="mt-3 border-t border-dashed border-[var(--color-alipay)]/30 pt-2.5">
          <div className="mb-1 text-[11px] font-semibold text-mute">{tr("演示身份快速切换（免授权体验）", "Quick Demo Personas")}</div>
          <div className="grid grid-cols-3 gap-1.5" role="group" aria-label={tr("演示身份快速切换", "Quick Demo Personas")}>
            {(["buyer", "creator", "impostor"] as AlipayPersonaKey[]).map(key => {
              const p = ALIPAY_PERSONAS[key];
              const on = !!session && isDemo && activePersona === key && !id.personal;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={on}
                  onClick={() => switchPersona(key)}
                  title={pick(p.desc)}
                  className={`rounded-md border px-2 py-1.5 text-[12px] font-semibold transition ${on ? "border-[var(--color-alipay)] bg-[var(--color-alipay)] text-white" : "border-line bg-card text-ink-2 hover:border-[var(--color-alipay)]"}`}
                >
                  {pick(p.name)}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

function SignInForm({
  first,
  initialOauthError,
  onClearOauthError,
}: {
  first: "login" | "register";
  initialOauthError?: string | null;
  onClearOauthError?: () => void;
}) {
  const id = useIdentity();
  const [mode, setMode] = useState(first);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [name, setName] = useState("");
  const [hero, setHero] = useState(() => 1 + Math.floor(Math.random() * HEROES));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alipayHealth = usePoll(() => fetchAlipayHealth().catch(() => null), [], 60_000);
  const alipayMode = alipayHealth.data?.alipay?.mode;
  const isMock = alipayMode === "mock";
  const modeMeta = alipayModeMeta(alipayMode);
  const title = useId();
  const box = useRef<HTMLDivElement>(null);
  const close = () => { if (!busy) askSignIn(null); };
  useEffect(() => {
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", esc);
    box.current?.querySelector<HTMLInputElement>("input")?.focus();
    return () => document.removeEventListener("keydown", esc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy]);

  const registering = mode === "register";
  const problem = !/^[a-zA-Z0-9_]{3,20}$/.test(username) ? tr("用户名要 3 到 20 位，只能用字母、数字和下划线", "A username is 3 to 20 letters, digits or underscores")
    : password.length < 8 ? tr("密码至少 8 位", "A password has at least 8 characters")
    : registering && password !== again ? tr("两次输入的密码不一样", "The two passwords differ")
    : null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (problem) { setError(problem); return; }
    setBusy(true); setError(null);
    try {
      if (registering) await register({ username, password, name, hero });
      else await login(username, password);
      id.setPersonal(true); // signed in: act as yourself
      askSignIn(null);
    } catch (err) { setError(explainWorld(err)); }
    finally { setBusy(false); }
  }

  const tab = (m: "login" | "register", label: string) => (
    <button type="button" role="tab" aria-selected={mode === m} onClick={() => { setMode(m); setError(null); }}
      className={`flex-1 rounded-md px-3 py-1.5 text-[13.5px] font-semibold ${mode === m ? "bg-ink text-card" : "text-ink-2 hover:bg-paper"}`}>{label}</button>
  );
  return (
    <div className="fixed inset-0 z-[80] grid place-items-center overflow-y-auto bg-ink/55 p-4" onPointerDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div ref={box} role="dialog" aria-modal="true" aria-labelledby={title} className="w-[420px] max-w-full rounded-2xl border border-line bg-card p-5 shadow-[0_30px_80px_-30px_rgba(28,25,17,0.7)]">
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <h2 id={title} className="text-[17px] font-semibold">{registering ? tr("注册 AgentLand 账号", "Create an AgentLand account") : tr("登录 AgentLand", "Sign in to AgentLand")}</h2>
            <p className="mt-1 text-[12.5px] leading-relaxed text-mute">
              {tr("使用支付宝实名身份或世界账号登录，即可管理智能体预授权额度卡并体验人民币担保交易。", "Sign in with your Alipay verified identity or world account to manage agent pre-auth cards and RMB escrow.")}
            </p>
          </div>
          <button type="button" onClick={close} aria-label={tr("关闭", "Close")} className="grid size-8 shrink-0 place-items-center rounded-md border border-line text-[15px] text-ink-2 hover:border-ink hover:text-ink">×</button>
        </div>
        {IS_ALIPAY && <AlipayIdentityPanel onPicked={() => askSignIn(null)} initialError={initialOauthError} onClearError={onClearOauthError} modeMeta={modeMeta} alipayMode={alipayHealth.data?.alipay?.mode} />}
        <div role="tablist" aria-label={tr("登录或注册", "Sign in or register")} className="mb-4 flex gap-1 rounded-lg border border-line bg-rule/60 p-1">
          {tab("login", tr("登录", "Sign in"))}{tab("register", tr("注册", "Register"))}
        </div>
        <form onSubmit={submit} className="space-y-3">
          <Field label={tr("用户名", "Username")}>
            <input className={inputCls} value={username} onChange={e => setUsername(e.target.value.trim())} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={20} placeholder={tr("字母、数字、下划线", "letters, digits, underscores")} />
          </Field>
          <Field label={tr("密码", "Password")}>
            <input className={inputCls} type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete={registering ? "new-password" : "current-password"} maxLength={200} placeholder={tr("至少 8 位", "at least 8 characters")} />
          </Field>
          {registering && (
            <>
              <Field label={tr("再输一次密码", "Password again")}>
                <input className={inputCls} type="password" value={again} onChange={e => setAgain(e.target.value)} autoComplete="new-password" maxLength={200} />
              </Field>
              <Field label={tr("别人看到的名字", "The name others see")} hint={tr("不填就用用户名，之后可以改", "Left empty, your username is used. You can change it later")}>
                <input className={inputCls} value={name} onChange={e => setName(e.target.value)} maxLength={24} autoComplete="nickname" />
              </Field>
              <div>
                <span className="mb-1 block text-[12.5px] font-semibold text-ink-2">{tr("选一个形象", "Choose a look")}</span>
                <HeroPicker value={hero} onChange={setHero} />
              </div>
            </>
          )}
          {error && <p role="alert" className="rounded-lg border border-seal-deep/40 bg-seal/10 px-3 py-2 text-[12.5px] leading-snug text-seal-deep">{error}</p>}
          <Button type="submit" tone="seal" busy={busy} className="w-full">{registering ? tr("注册并进入办公室", "Register and enter the office") : tr("登录", "Sign in")}</Button>
        </form>
        <p className="mt-3.5 border-t border-dashed border-line pt-3 text-[11.5px] leading-relaxed text-mute">
          {tr("密码不会离开这个页面：发出去的是用它算出来的一把登录钥匙，服务器上存的又是再加工过一遍的。所以也没有「找回密码」，请记好。", "The password never leaves this page: what is sent is a sign-in key worked out from it, and the server stores that only after working it over once more. So there is no password recovery: keep it safe.")}
          {registering && " "}
          {registering && (isMock
            ? `${modeMeta.label}${tr(" 会为你自动配置托管结算账户和初始体验额度。", " sets up a hosted settlement account with a starter RMB balance.")}`
            : `${modeMeta.label}${tr(" 会为你创建独立世界账号（资金需通过支付宝收银台充值）。", " creates your world account (fund spending via Alipay checkout).")}`)}
        </p>
      </div>
    </div>
  );
}

/**
 * Who is signed in to the world, inside the account panel: the name and look, the wallets on the account, play
 * money on the demo network, and the way in for somebody who is not signed in.
 */
export function UserCard({ onError }: { onError: (message: string | null) => void }) {
  const me = useUser();
  const id = useIdentity();
  const alipay = useAlipaySession();
  const alipayHealth = usePoll(() => fetchAlipayHealth().catch(() => null), [], 60_000);
  const alipayMode = alipayHealth.data?.alipay?.mode;
  const isMock = alipayMode === "mock";
  const effectiveAlipay = alipay && (!isDemoPersonaSession(alipay.userId) || isMock) ? alipay : null;
  const modeMeta = alipayModeMeta(alipayMode);
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const user = me.user;
  const config = usePoll(() => worldConfig().catch(() => null), [], 0);
  const mine = (address?: string | null) => !!address && !!user?.wallets.some(w => sameAccount(w.address, address));
  const funds = usePoll(() => (id.address ? balanceOf(id.address) : Promise.resolve(null)), [id.address], 6000);
  const activePersona = effectiveAlipay?.persona ?? personaFromRole(id.role);

  async function run(key: string, fn: () => Promise<unknown>, done?: string) {
    setBusy(key); setNote(null); onError(null);
    try { await fn(); if (done) setNote(done); } catch (e) { onError(explainWorld(e)); } finally { setBusy(null); }
  }

  function switchAlipayPersona(key: AlipayPersonaKey) {
    const spec = ALIPAY_PERSONAS[key];
    loginAlipayDemoPersona(key);
    id.setRole(spec.walletRole);
  }

  if (!user) {
    return (
      <div className="space-y-2">
        {IS_ALIPAY && (
          <div className="rounded-lg border border-[var(--color-alipay)]/45 bg-[var(--color-alipay)]/5 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-bold text-ink">{tr("支付宝身份", "Alipay Identity")}</span>
              <span className="rounded-full border border-[var(--color-alipay)]/40 bg-card px-1.5 py-0.5 text-[10px] font-bold text-[var(--color-alipay)]">
                {modeMeta.label}{effectiveAlipay?.verified ? ` · ${tr("已实名", "Verified")}` : ""}{effectiveAlipay?.creditScore !== undefined ? ` · ${tr("信用护盾", "Credit Shield")}` : ""}
              </span>
            </div>
            <div className="mt-1.5 flex items-center justify-between gap-2 text-[11.5px] text-ink-2">
              <span className="min-w-0 truncate">
                {effectiveAlipay
                  ? isDemoPersonaSession(effectiveAlipay.userId)
                    ? `${pick(ALIPAY_PERSONAS[activePersona].name)} · ${effectiveAlipay.alipayAccount}`
                    : `${effectiveAlipay.nickName} · ${effectiveAlipay.alipayAccount}`
                  : tr("尚未授权支付宝", "Not signed in with Alipay")}
              </span>
              {effectiveAlipay && <button type="button" className="shrink-0 text-[11px] text-mute underline" onClick={clearAlipaySession}>{tr("退出", "Sign out")}</button>}
            </div>
            {isMock && (
              <>
                <div className="mt-2 text-[10.5px] font-semibold text-mute">{tr("演示身份快速切换", "Quick demo personas")}</div>
                <div className="mt-1 grid grid-cols-3 gap-1" role="group" aria-label={tr("演示身份快速切换", "Quick demo personas")}>
                  {(["buyer", "creator", "impostor"] as AlipayPersonaKey[]).map(key => {
                    const p = ALIPAY_PERSONAS[key];
                    const on = !!effectiveAlipay && isDemoPersonaSession(effectiveAlipay.userId) && activePersona === key && !id.personal;
                    return (
                      <button
                        key={key}
                        type="button"
                        aria-pressed={on}
                        onClick={() => switchAlipayPersona(key)}
                        className={`rounded border px-1.5 py-1 text-[11.5px] font-semibold ${on ? "border-[var(--color-alipay)] bg-[var(--color-alipay)] text-white" : "border-line bg-card text-ink-2 hover:border-[var(--color-alipay)]"}`}
                      >
                        {pick(p.name)}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )}
        <div className="rounded-lg border border-line bg-paper px-3 py-2.5">
          <div className="text-[12.5px] font-semibold">{tr("AgentLand 账号", "AgentLand account")}</div>
          <p className="mt-0.5 text-[11.5px] leading-snug text-mute">
            {me.offline
              ? tr("世界服务没有回应，暂时登录不了。", "The world's service does not answer, so signing in is not possible right now.")
              : IS_ALIPAY
              ? tr("点击下方按钮使用支付宝 OAuth 授权登录，或注册独立世界账号。", "Sign in with Alipay OAuth or register a world account below.")
              : tr("登录后有自己的 Agent，可以买房间、开店。", "Sign in to get an agent of your own, buy a room and open a shop.")}
          </p>
          <div className="mt-2 flex gap-1.5">
            <Button tone="seal" className="flex-1 !py-1.5 !text-[12.5px]" onClick={() => askSignIn("login")}>{IS_ALIPAY ? tr("支付宝 / 登录", "Alipay / Sign in") : tr("登录", "Sign in")}</Button>
            <Button tone="ghost" className="flex-1 !py-1.5 !text-[12.5px]" onClick={() => askSignIn("register")}>{tr("注册", "Register")}</Button>
          </div>
        </div>
      </div>
    );
  }

  const canLink = !IS_ALIPAY && !IS_LOCAL && !!id.address && !!id.wallet && !mine(id.address);
  return (
    <div className="rounded-lg border border-line bg-paper px-3 py-2.5">
      <div className="flex items-center gap-2.5">
        <HeroFace hero={user.hero} size={38} />
        <div className="min-w-0 flex-1 leading-tight">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13.5px] font-semibold">{user.name}</span>
            {IS_ALIPAY && effectiveAlipay?.verified && (
              <span className="shrink-0 rounded border border-[var(--color-alipay)]/40 bg-[var(--color-alipay)]/10 px-1 py-px text-[10px] font-bold text-[var(--color-alipay)]">
                {tr("实名护盾", "Verified Shield")}
              </span>
            )}
          </div>
          <div className="num truncate text-[11.5px] text-mute">@{user.username}</div>
        </div>
        <button type="button" className="shrink-0 text-[11.5px] text-ink-2 underline underline-offset-2 hover:text-ink" onClick={() => { setEditing(v => !v); setName(user.name); }}>{editing ? tr("收起", "Close") : tr("修改", "Edit")}</button>
      </div>
      {me.offline && <p className="mt-2 text-[11.5px] leading-snug text-seal-deep">{tr("世界服务没有回应：别人暂时看不到你。", "The world's service does not answer: others cannot see you for now.")}</p>}
      {editing && (
        <form className="mt-2.5 space-y-2 border-t border-dashed border-line pt-2.5" onSubmit={e => { e.preventDefault(); run("name", () => updateProfile({ name }), tr("已保存", "Saved")); }}>
          <div className="flex gap-1.5">
            <input className={`${inputCls} !py-1 !text-[12.5px]`} value={name} onChange={e => setName(e.target.value)} maxLength={24} aria-label={tr("别人看到的名字", "The name others see")} />
            <Button type="submit" tone="ink" className="!px-2.5 !py-1 !text-[12px]" busy={busy === "name"} disabled={!name.trim() || name.trim() === user.name}>{tr("保存", "Save")}</Button>
          </div>
          <HeroPicker value={user.hero} onChange={hero => run("hero", () => updateProfile({ hero }))} />
        </form>
      )}
      <div className="mt-2.5 border-t border-dashed border-line pt-2 text-[11.5px]">
        <div className="mb-1 font-semibold text-ink-2">{modeMeta.linked}</div>
        {!user.wallets.length && <p className="leading-snug text-mute">{isMock ? tr("演示账户还没建好：退出再登录一次就有了。", "The demo account is not there yet: sign out and in again to make it.") : tr("暂未绑定托管结算账户。", "No settlement account linked yet.")}</p>}
        <ul className="space-y-0.5">
          {user.wallets.map(w => (
            <li key={w.address} className="flex items-center justify-between gap-2">
              <span className="num">{short(w.address, 6, 4)}</span>
              <span className="flex items-center gap-2 text-mute">
                {w.kind === "demo" ? modeMeta.acct : tr("自有账户", "own account")}
                {w.kind === "own" && <button type="button" disabled={busy !== null} className="underline underline-offset-2 hover:text-ink" onClick={() => run(`unlink:${w.address}`, () => unlinkAccount(w.address))}>{tr("解绑", "Remove")}</button>}
              </span>
            </li>
          ))}
        </ul>
        {canLink && <Button tone="ink" className="mt-2 w-full !py-1.5 !text-[12.5px]" busy={busy === "link"} onClick={() => run("link", () => linkAccount(id.address as Address, message => signText(id.wallet!, message)), tr("已绑定", "Account linked"))}>{tr("把当前账户绑到账号（签名，不花钱）", "Link the connected account (signature only, no cost)")}</Button>}
        {IS_LOCAL && me.demoKey && id.personal && (
          <div className="mt-2 flex items-center justify-between gap-2">
            <span className="num text-ink-2">
              {funds.data !== null && funds.data !== undefined
                ? `${formatAmount(funds.data, config.data?.settleAsset ?? undefined)} ${modeMeta.bal}`
                : "…"}
            </span>
            {config.data?.demoCredit && isMock && (
              <button type="button" disabled={busy !== null} className="font-semibold underline underline-offset-2 hover:text-seal-deep disabled:opacity-50" onClick={() => run("drip", async () => { await drip(); await funds.refresh(); }, modeMeta.dripDone)}>{busy === "drip" ? "…" : modeMeta.drip}</button>
            )}
          </div>
        )}
      </div>
      {note && <p role="status" className="mt-1.5 text-[11.5px] text-ok">{note}</p>}
      <button type="button" disabled={busy !== null} className="mt-2 text-[11.5px] text-mute underline underline-offset-2 hover:text-ink" onClick={() => run("out", logout)}>{tr("退出登录", "Sign out")}</button>
    </div>
  );
}
