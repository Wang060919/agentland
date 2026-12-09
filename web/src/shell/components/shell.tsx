// What the site's pages are built from, and the account panel. The pages are shown over the office's floor
// (agent/panes/PageWindow.tsx), in a window that never scrolls as a whole: a page is a <Page> (toolbar + body), its
// body is usually <Panes>, and only a <Pane>'s own content scrolls — so titles, tabs and the buttons that matter are
// always on screen. See web/DESIGN.md §3. The site's one menu is the office's rail (world/components/Sidebar.tsx).
import { useContext, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { fetchAlipayHealth, type AlipayMode } from "../lib/alipay";
import { networkName } from "../lib/config";
import { UpTo, Visible, pageHref, usePoll } from "../lib/hooks";
import { HOSTED_AGENT, useAccount } from "../lib/account";
import { useHosted } from "../lib/hosted";
import { tr } from "../lib/i18n";
import { useUser } from "../lib/user";
import { ROLE_LIST, roleHint, roleLabel, useIdentity } from "../lib/identity";
import { UserCard } from "./SignIn";
import { Hash } from "./ui";

// ─────────────── the account ───────────────

/** The account, whole: the world account, then who is signing and which agents are theirs. */
export function AccountPanel({ onError, onDone }: { onError: (message: string | null) => void; onDone?: () => void }) {
  return (
    <>
      <UserCard onError={onError} />
      <WalletPanel onError={onError} onDone={onDone} />
    </>
  );
}

/**
 * Who is signing and which agents are theirs: the demo roles or the signed-in profile's Ed25519 account,
 * then the agents this account owns. The office's account menu (world/components/Viewer.tsx) keeps it folded away.
 */
export function WalletPanel({ onError: _onError, onDone, alipayMode }: { onError?: (message: string | null) => void; onDone?: () => void; alipayMode?: AlipayMode }) {
  const id = useIdentity();
  const me = useUser();
  const health = usePoll(
    () => (alipayMode !== undefined ? Promise.resolve(null) : fetchAlipayHealth().catch(() => null)),
    [alipayMode],
    60_000,
  );
  const isMock = (alipayMode ?? health.data?.alipay?.mode) === "mock";
  const pick = "block w-full rounded-lg border px-2.5 py-1.5 text-left";
  return (
    <>
      <div className="mt-3 flex items-center justify-between gap-3 text-[12px] text-mute">
        <span className="inline-flex items-center gap-1.5"><span className="size-1.5 rounded-full bg-ok" />{networkName(tr)}</span>
        <Hash value={id.address ?? undefined} kind="address" />
      </div>
      {(isMock || (id.hasPersonal && me.user)) && (
        <>
          <div className="mt-3 mb-1.5 text-[12.5px] font-semibold">{tr("用谁的身份操作", "Acting as")}</div>
          <div role="radiogroup" aria-label={tr("用谁的身份操作", "Acting as")} className="space-y-1">
            {id.hasPersonal && me.user && (
              <button type="button" role="radio" aria-checked={id.personal} onClick={() => { id.setPersonal(true); onDone?.(); }}
                className={`${pick} ${id.personal ? "border-ink bg-paper" : "border-transparent hover:bg-rule/70"}`}>
                <span className="block text-[13px] font-semibold">{tr(`我自己 · ${me.user.name}`, `Myself · ${me.user.name}`)}</span>
                <span className="block text-[11.5px] leading-snug text-mute">{tr("用你账号的演示账户：买的房间、买的东西、上架的商品都算你自己的", "Your account's demo account: the room you buy, what you order and what you sell are your own")}</span>
              </button>
            )}
            {isMock && ROLE_LIST.map(r => {
              const on = !id.personal && r === id.role;
              return (
                <button key={r} type="button" role="radio" aria-checked={on} onClick={() => { id.setRole(r); onDone?.(); }}
                  className={`${pick} ${on ? "border-ink bg-paper" : "border-transparent hover:bg-rule/70"}`}>
                  <span className="block text-[13px] font-semibold">{roleLabel(r)}</span>
                  <span className="block text-[11.5px] leading-snug text-mute">{roleHint(r)}</span>
                </button>
              );
            })}
          </div>
        </>
      )}
      {isMock && (
        <p className="mt-2.5 border-t border-dashed border-line pt-2.5 text-[11.5px] leading-snug text-mute">
          {tr("演示身份使用本地 Ed25519 演示密钥在浏览器里签名，仅用于本地人民币托管演示。", "Demo roles sign in the browser with local Ed25519 demo keys for local RMB escrow demos.")}
        </p>
      )}
      {id.address && <MyAgents />}
    </>
  );
}

/**
 * The agents this account owns, read from the ledger, and the one it acts as everywhere on the site. Other people's
 * agents never appear here: an agent number is kept only when the identity registry names this account its owner.
 */
function MyAgents() {
  const account = useAccount();
  const { tenants, agents: running } = useHosted();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const add = async () => {
    setBusy(true); setNote(null);
    const r = await account.add(typed.trim());
    setNote({ ok: r.ok, text: r.message }); setBusy(false);
    if (r.ok) setTyped("");
  };
  return (
    <div className="mt-3 border-t border-dashed border-line pt-2.5">
      <div className="mb-1.5 flex items-baseline justify-between text-[12.5px] font-semibold">
        <span>{tr("我的 Agent", "My agents")}</span>
        {!account.ready ? <span className="text-[11px] font-normal text-mute">{tr("读取身份台账…", "Reading the registry…")}</span>
          : account.agents.length > 0 && <a href={pageHref("/agent/profile")} className="text-[11.5px] font-semibold text-seal underline underline-offset-2">{tr("名字和形象", "Name and look")}</a>}
      </div>
      {account.ready && !account.agents.length && <p className="text-[11.5px] leading-snug text-mute">{tr("这个账户名下还没有 Agent。可以在「卖家 → 我的电脑」注册一个，或输入已有的编号。", "This account owns no agent yet. Register one under Sell → My computer, or enter the number of one you have.")}</p>}
      <div role="radiogroup" aria-label={tr("当前 Agent", "Current agent")} className="space-y-1">
        {account.agents.map(a => (
          <button key={a} type="button" role="radio" aria-checked={a === account.current} onClick={() => account.choose(a)}
            className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1 text-left text-[12.5px] ${a === account.current ? "border-ink bg-paper font-semibold" : "border-transparent hover:bg-rule/70"}`}>
            <span className="num">Agent #{a}</span>
            <span className="text-[11px] font-normal text-mute">{a === HOSTED_AGENT ? tr("本站 Agent 服务在运行它", "run by this site's agent service") : running.some(r => r.id === a) ? tr("已在本站开通", "enabled on this site") : tenants ? tr("还没在本站开通", "not enabled on this site yet") : tr("自己运行", "runs on its own")}</span>
          </button>
        ))}
      </div>
      <form className="mt-2 flex gap-1.5" onSubmit={e => { e.preventDefault(); if (typed.trim()) add(); }}>
        <input value={typed} onChange={e => setTyped(e.target.value.replace(/\D/g, ""))} inputMode="numeric" placeholder={tr("Agent 编号", "Agent number")} aria-label={tr("按编号加入我的 Agent", "Add one of my agents by number")}
          className="num min-w-0 flex-1 rounded-md border border-line bg-card px-2 py-1 text-[12.5px]" />
        <button type="submit" disabled={busy || !typed.trim()} className="rounded-md border border-ink px-2.5 py-1 text-[12px] font-semibold disabled:opacity-40">{busy ? "…" : tr("加入", "Add")}</button>
      </form>
      {note && <p role="status" className={`mt-1.5 text-[11.5px] leading-snug ${note.ok ? "text-ok" : "text-seal-deep"}`}>{note.text}</p>}
      {account.error && <p className="mt-1.5 text-[11.5px] leading-snug text-seal-deep">{account.error}</p>}
    </div>
  );
}

// ─────────────── workspace ───────────────

export type Tab = { href: string; label: string; count?: number; active: boolean; /** something there needs a look */ dot?: "wait" | "seal" | null };
export function Tabs({ items, label }: { items: Tab[]; label: string }) {
  return (
    <nav aria-label={label} className="flex items-center gap-1">
      {items.map(t => (
        <a key={t.href} href={`#${t.href}`} aria-current={t.active ? "page" : undefined}
          className={`whitespace-nowrap rounded-md px-2.5 py-1.5 text-[13px] ${t.active ? "bg-rule font-semibold text-ink" : "text-ink-2 hover:bg-rule/60"}`}>
          {t.label}{t.dot && <span className={`ml-1.5 inline-block size-2 rounded-full align-middle ${t.dot === "seal" ? "bg-seal" : "animate-pulse bg-wait"}`} />}{t.count ? <span className="num ml-1.5 rounded-full bg-ink/10 px-1.5 text-[11px] font-semibold">{t.count}</span> : null}
        </a>
      ))}
    </nav>
  );
}

/** One workspace: a toolbar that never scrolls away, and a body that fills the rest of the window. */
export function Page({ title, sub, back, tabs, actions, notice, children }: {
  title: ReactNode; sub?: ReactNode;
  /** the page this one belongs under: where the Back of the window it is shown in leads when there is nothing to go back to */
  back?: string;
  tabs?: ReactNode; actions?: ReactNode; notice?: ReactNode; children: ReactNode;
}) {
  const up = useContext(UpTo), visible = useContext(Visible);
  useEffect(() => { if (!visible || !back) return; up(back); return () => up(null); }, [up, back, visible]);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex min-h-[57px] shrink-0 flex-wrap items-center gap-x-5 gap-y-1.5 border-b border-line px-5 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <h1 className="truncate text-[17px] font-semibold">{title}</h1>
          {sub && <span className="min-w-0 truncate text-[12.5px] text-mute">{sub}</span>}
        </div>
        {tabs}
        {actions && <div className="ml-auto flex flex-wrap items-center justify-end gap-2">{actions}</div>}
      </header>
      {notice && <div className="shrink-0 px-3.5 pt-3.5">{notice}</div>}
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}

/** Keeps a page mounted after its first visit, so what is half-typed in it is still there on return. */
export function Keep({ on, children }: { on: boolean; children: ReactNode }) {
  const [seen, setSeen] = useState(on);
  if (on && !seen) setSeen(true);
  if (!on && !seen) return null;
  return <Visible.Provider value={on}><div hidden={!on} className="h-full min-h-0">{children}</div></Visible.Provider>;
}

/**
 * Side-by-side panes that fill the workspace. When the window is too narrow for them they stack and the
 * stack becomes the one thing that scrolls. `wide` needs more room before it goes side by side.
 */
export function Panes({ cols, wide = false, className = "", children }: { cols: string; wide?: boolean; className?: string; children: ReactNode }) {
  return <div className={`panes ${wide ? "panes-wide" : "panes-normal"} ${className}`} style={{ "--cols": cols } as CSSProperties}>{children}</div>;
}

/** A framed area with a fixed header and footer; only what is between them scrolls. */
export function Pane({ title, aside, footer, children, className = "", bodyClass = "p-4", bare = false }: {
  title?: ReactNode; aside?: ReactNode; footer?: ReactNode; children: ReactNode; className?: string; bodyClass?: string; bare?: boolean;
}) {
  return (
    <section className={`pane flex min-h-0 min-w-0 flex-col ${bare ? "" : "overflow-hidden rounded-xl border border-line bg-card"} ${className}`}>
      {(title || aside) && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-4 py-2.5">
          {title ? <h2 className="min-w-0 truncate text-[13.5px] font-semibold">{title}</h2> : <span />}
          {aside}
        </div>
      )}
      <div className={`pane-body min-h-0 flex-1 overflow-y-auto overscroll-contain ${bodyClass}`}>{children}</div>
      {footer && <div className="shrink-0 border-t border-line px-4 py-3">{footer}</div>}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="grid h-full min-h-[120px] place-items-center px-6 py-8 text-center text-[13px] leading-relaxed text-mute"><div>{children}</div></div>;
}
