// Every word a person reads on the site comes in Chinese and English (shell/lib/i18n.tsx). Text is written as a pair:
// tr("中文", "English"), bi("中文", "English"), a ["中文", "English"] row in a table, a { zh, en } object, a name next to
// its nameEn, or a choice on the language (lang === "en" ? "English" : "中文"). These checks read the source of the
// whole web app with the TypeScript parser and fail on text that would show in one language only:
//   · Chinese that is not the Chinese half of a pair (written straight into JSX, into an attribute, or a string alone);
//   · the English half of a pair with Chinese still in it (Han characters or Chinese punctuation such as ，。：（）);
//   · English written straight into the page (JSX text, or an attribute a person reads such as title or placeholder),
//     apart from names and code, which read the same in both languages.
// Text kept in a variable before it is shown is not followed; the pairs cover the rest.
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

let ts = null;
try { ts = createRequire(import.meta.url)("typescript"); } catch { /* the web app's packages are not installed */ }
const test = (name, fn) => nodeTest(name, { skip: !ts && "needs the web app's packages (npm --prefix web install)" }, fn);

const SRC = fileURLToPath(new URL("../..", import.meta.url));
/** Han characters, and the punctuation only Chinese sentences use: 、。《》「」【】 and full-width ！（），：；？ (a full-width
 * symbol such as ＋ used as an icon is not language). */
const CJK = /[\u3400-\u9FFF\uF900-\uFAFF\u3001-\u3003\u3008-\u3011\u3014-\u301F\uFF01\uFF08\uFF09\uFF0C\uFF1A\uFF1B\uFF1F]/u;
const LATIN_WORD = /[A-Za-z]{2,}/;
/** Functions that take ("中文", "English"). */
const PAIR_CALLS = new Set(["tr", "bi"]);
/** Attributes (and component props) a person reads. */
const READABLE = /^(title|sub|subtitle|label|hint|note|tip|tooltip|caption|heading|description|placeholder|alt|aria-label|aria-description|text|empty|confirm|message)$/;
/** Elements whose text is code. */
const CODE_TAGS = new Set(["code", "pre", "kbd", "samp", "C", "Code"]);
/** Names and code that read the same in both languages, matched against the text with separators trimmed off. */
const SAME_IN_BOTH = [
  // names: the exchange, the chain, the standards and the tools it works with
  /^AgentLand( Exchange)?$/i, /^EXCHANGE$/, /^Agent$/, /^Claude (Code|Agent SDK)$/, /^Codex$/,
  // money and units
  /^(CNY|RMB)$/, /^(KB|MB|GB|HTTP|tok\/s)$/,
  // code: identifiers, files, folders, paths, links, calls, commands
  /^[a-z][A-Za-z0-9_]*$/, /^al_[0-9a-f…]*$/i, /^[\w./-]+\.(md|mjs|js|ts|json|toml)$/i, /^[\w.-]+\/$/, /^\/\S*$/, /^https?:\/\/\S*$/, /^[a-z0-9]+(?:[-.][a-z0-9]+)+$/, /^[\w.]+\(\)$/, /^npm run [\w:-]+$/,
];
/** Text that holds both languages at once on purpose: the language switch's label. */
const BOTH_IN_ONE = [/^Language \/ 语言$/];
/** One-language text in files that other work is changing at the moment: each is to be fixed there, then taken off
 * this list. */
const KNOWN_GAPS = new Set([]);

function files(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** The text with separators around it trimmed off: "RMB /" → "RMB", "· Agent #" → "Agent". */
const bare = t => t.replace(/&[a-z]+;|\$\{…\}/gi, " ").replace(/\s+/g, " ").trim().replace(/^(?:[·•|#:–—]+ ?|\/ )+/, "").replace(/(?: ?[·•|#:–—]+| \/)+$/, "").trim();
const sameInBoth = t => SAME_IN_BOTH.some(r => r.test(bare(t)));
const bothInOne = t => BOTH_IN_ONE.some(r => r.test(t.trim()));

/** Every piece of text in a file: { text, line, place } where place is "zh" or "en" (one half of a pair), "page"
 * (shown as it is: JSX text or a readable attribute), "code" (inside a code element) or null (anything else). */
function texts(path, src) {
  const sf = ts.createSourceFile(path, src, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const line = n => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const isText = n => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n);
  const textOf = n => (ts.isTemplateExpression(n) ? n.head.text + n.templateSpans.map(s => "${…}" + s.literal.text).join("") : n.text);
  const keyOf = p => (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : "");
  const tagOf = n => {
    for (let p = n.parent; p; p = p.parent) {
      if (ts.isJsxElement(p)) return p.openingElement.tagName.getText(sf);
      if (!ts.isJsxExpression(p) && !ts.isJsxFragment(p)) return "";
    }
    return "";
  };
  const shown = n => (CODE_TAGS.has(tagOf(n)) ? "code" : "page");
  /** Which branch of a choice on the language is English, or null when the choice is not about the language. */
  function englishBranch(cond) {
    const c = cond.getText(sf);
    if (/(===|==)\s*["']en["']|(!==|!=)\s*["']zh["']/.test(c)) return "true";
    if (/(===|==)\s*["']zh["']|(!==|!=)\s*["']en["']|^\s*!?\s*(isZh|zh)\s*$/.test(c)) return c.trim().startsWith("!") ? "true" : "false";
    return null;
  }
  /** Wrappers a text passes through on its way to wherever it is used: (…), as, !, a template, a + b, a || b, a ?? b,
   * cond && b. */
  const { PlusToken, BarBarToken, QuestionQuestionToken, AmpersandAmpersandToken } = ts.SyntaxKind;
  const passes = (p, c) => ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p) || Boolean(ts.isSatisfiesExpression?.(p))
    || ts.isTemplateSpan(p) || ts.isTemplateExpression(p)
    || (ts.isBinaryExpression(p) && ([PlusToken, BarBarToken, QuestionQuestionToken].includes(p.operatorToken.kind) || (p.operatorToken.kind === AmpersandAmpersandToken && c === p.right)));
  function placeOf(n) {
    // a choice on the language makes one branch English and the other Chinese, unless a pair further out says which
    // half the whole choice is: tr(view.language === "en" ? "英文" : "中文", …) names a language in Chinese
    let byLang = null;
    // once a text has gone into some other function (list.join("、")), what comes out is not the text as written: it
    // still belongs to whichever half of a pair that call is in, but it is not shown as it is
    let through = false;
    for (let c = n, p = n.parent; p; c = p, p = p.parent) {
      if (ts.isCallExpression(p)) {
        if (ts.isIdentifier(p.expression) && PAIR_CALLS.has(p.expression.text)) { const i = p.arguments.indexOf(c); return i === 0 ? "zh" : i === 1 ? "en" : byLang; }
        if (!p.arguments.includes(c)) return byLang;
        through = true;
        continue;
      }
      if (ts.isArrayLiteralExpression(p)) {
        const [a, b] = p.elements, i = p.elements.indexOf(c);
        return i <= 1 && a && b && isText(a) && isText(b) ? (i === 0 ? "zh" : "en") : byLang;
      }
      if (ts.isPropertyAssignment(p)) {
        if (p.initializer !== c) return byLang;
        const key = keyOf(p);
        if (key === "zh") return "zh";
        if (key === "en" || /.En$/.test(key)) return "en";
        return p.parent.properties.some(q => keyOf(q) === `${key}En`) ? "zh" : byLang;
      }
      if (ts.isConditionalExpression(p)) {
        if (c === p.condition) return byLang;
        const en = englishBranch(p.condition);
        if (en && !byLang) byLang = (c === p.whenTrue) === (en === "true") ? "en" : "zh";
        continue; // the text goes wherever the choice goes
      }
      if (ts.isJsxAttribute(p)) return byLang ?? (!through && READABLE.test(p.name.getText(sf)) ? "page" : null);
      if (ts.isJsxExpression(p)) {
        if (ts.isJsxAttribute(p.parent)) continue;
        return byLang ?? (!through && (ts.isJsxElement(p.parent) || ts.isJsxFragment(p.parent)) ? shown(p) : null);
      }
      if (!passes(p, c)) return byLang;
    }
    return byLang;
  }
  const out = [];
  (function walk(n) {
    if (ts.isJsxText(n)) { if (n.text.trim()) out.push({ text: n.text, line: line(n), place: shown(n) }); }
    else if (isText(n)) out.push({ text: textOf(n), line: line(n), place: placeOf(n) });
    ts.forEachChild(n, walk);
  })(sf);
  return out;
}

const sources = ts ? files(SRC).map(p => ({ path: relative(SRC, p), texts: texts(p, readFileSync(p, "utf8")) })) : [];
const report = (f, t) => `${f.path}:${t.line}: ${t.text.replace(/\s+/g, " ").trim().slice(0, 100)}`;
const known = (f, t) => KNOWN_GAPS.has(`${f.path}: ${t.text.trim()}`);

test("Chinese is always the Chinese half of a pair", () => {
  const bad = [];
  for (const f of sources) for (const t of f.texts) if (CJK.test(t.text) && t.place !== "zh" && t.place !== "en" && !bothInOne(t.text) && !known(f, t)) bad.push(report(f, t));
  assert.deepEqual(bad, [], `Chinese with no English next to it:\n${bad.join("\n")}`);
});

test("the English half of every pair is English", () => {
  const bad = [];
  for (const f of sources) for (const t of f.texts) if (t.place === "en" && CJK.test(t.text) && !known(f, t)) bad.push(report(f, t));
  assert.deepEqual(bad, [], `English halves with Chinese in them:\n${bad.join("\n")}`);
});

test("no English is written straight into the page, apart from names and code", () => {
  const bad = [];
  for (const f of sources) for (const t of f.texts) if (t.place === "page" && LATIN_WORD.test(t.text) && !CJK.test(t.text) && !sameInBoth(t.text) && !known(f, t)) bad.push(report(f, t));
  assert.deepEqual(bad, [], `English with no Chinese next to it:\n${bad.join("\n")}`);
});

test("the checks see what they are meant to see", () => {
  const seen = (src, path = "x.tsx") => texts(path, src).map(t => `${t.place}:${t.text.trim()}`);
  assert.deepEqual(seen(`const a = tr("你好", "Hello");`), ["zh:你好", "en:Hello"]);
  assert.deepEqual(seen("const a = tr(`共 ${n} 家`, `${n} shops`);"), ["zh:共 ${…} 家", "en:${…} shops"]);
  assert.deepEqual(seen('const a = tr(`有 ${xs.join("、")}`, `Has ${xs.join(", ")}`);'), ["zh:有 ${…}", "zh:、", "en:Has ${…}", "en:,"]);
  assert.deepEqual(seen(`const x = <p>{fmt("Hello")}</p>;`), ["null:Hello"]);
  assert.deepEqual(seen(`const m = { ok: ["好", "Fine", "text-ok"] };`), ["zh:好", "en:Fine", "null:text-ok"]);
  assert.deepEqual(seen(`const d = { name: "锻造", nameEn: "Forge" };`), ["zh:锻造", "en:Forge"]);
  assert.deepEqual(seen(`const s = getLang() === "en" ? "Mine" : "我的";`), ["null:en", "en:Mine", "zh:我的"]);
  assert.deepEqual(seen(`const s = tr(v === "en" ? "英文" : "中文", v === "en" ? "English" : "Chinese");`), ["null:en", "zh:英文", "zh:中文", "null:en", "en:English", "en:Chinese"]);
  assert.deepEqual(seen(`const x = <p title="Hi">Hello <b>{busy ? "Wait" : tr("好", "OK")}</b><code>npm i</code></p>;`),
    ["page:Hi", "page:Hello", "page:Wait", "zh:好", "en:OK", "code:npm i"]);
  assert.deepEqual(seen(`const x = <p className="mb-2">中文</p>;`), ["null:mb-2", "page:中文"]);
  assert.ok(sameInBoth("RMB /") && sameInBoth("· Agent #${…}") && sameInBoth("${…} KB") && sameInBoth("references/") && !sameInBoth("Settings"));
  assert.ok(CJK.test("（") && CJK.test("、") && !CJK.test("📷 Take a photo · 1×") && !CJK.test("＋"));
});
