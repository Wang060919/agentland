// Bilingual UI (project principle P1: every user-facing text ships in Chinese AND English).
// Usage: tr("中文", "English") anywhere; components re-render on switch because <App> consumes
// the language context. Bilingual values coming from services use { zh, en } — pick with pick().
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

export type Lang = "zh" | "en";
export type Bi = { zh: string; en: string };

function initialLang(): Lang {
  try {
    const q = new URLSearchParams(window.location.search).get("lang");
    if (q === "en" || q === "zh") {
      localStorage.setItem("al.lang", q);
      return q;
    }
    return (localStorage.getItem("al.lang") as Lang) === "en" ? "en" : "zh";
  } catch {
    return "zh";
  }
}

let current: Lang = initialLang();

export const getLang = () => current;
export const tr = (zh: string, en: string) => (current === "en" ? en : zh);
/** Pick from a bilingual value, a plain string (shown as-is), or zh/en field pairs. */
export function pick(value: Bi | string | null | undefined, fallback = ""): string {
  if (value == null) return fallback;
  if (typeof value === "string") return value;
  return current === "en" ? value.en || value.zh : value.zh || value.en;
}
export const bi = (zh: string, en: string): Bi => ({ zh, en });
/** "1 order", "2 orders". English only; Chinese has no plural. */
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** The colon after a label: full-width in Chinese, half-width plus a space in English. */
export const colon = () => tr("：", ": ");
/** Quote what somebody said, with the marks of the current language. */
export const quoted = (text: string) => tr(`「${text}」`, `“${text}”`);

const Ctx = createContext<{ lang: Lang; setLang: (l: Lang) => void }>({ lang: current, setLang: () => {} });

/** `title`: the window title of this page, in both languages (the exchange's by default). */
export function LangProvider({ children, title }: { children: ReactNode; title?: Bi }) {
  const [lang, setLangState] = useState<Lang>(current);
  const setLang = (l: Lang) => { current = l; localStorage.setItem("al.lang", l); setLangState(l); };
  useEffect(() => {
    document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
    document.title = title ? pick(title) : tr("AgentLand Exchange · 可验证的 Agent 能力市场", "AgentLand Exchange · Verifiable capability market for AI agents");
  }, [lang, title?.zh, title?.en]);
  return <Ctx.Provider value={{ lang, setLang }}>{children}</Ctx.Provider>;
}

export const useLang = () => useContext(Ctx);

export function LangToggle({ dark = false }: { dark?: boolean }) {
  const { lang, setLang } = useLang();
  const base = dark ? "border-[#b67c4238] text-cream-dim" : "border-line text-ink-2";
  const on = dark ? "bg-amber text-stage" : "bg-ink text-card";
  return (
    <div className={`inline-flex overflow-hidden rounded-md border text-center text-[12.5px] ${base}`} role="group" aria-label="Language / 语言">
      {(["zh", "en"] as const).map(l => (
        <button key={l} type="button" onClick={() => setLang(l)} className={`flex-1 px-2 py-1 ${lang === l ? on : ""}`} aria-pressed={lang === l}>
          {l === "zh" ? "中" : "EN"}
        </button>
      ))}
    </div>
  );
}
