// What a buyer fills in, per kind of listing, instead of raw JSON:
//   ComputeJob    a computer: run your own code there, or (in an environment with agents) hand a coding agent a task
//   ChatComposer  a language model: ask it something
//   ResultView    what came back, readable: output files, a script's output, an agent's report, an answer
import { useRef, useState } from "react";
import type { CatalogItem } from "../../shell/lib/ledger";
import { getLang, tr } from "../../shell/lib/i18n";
import { Button, inputCls } from "../../shell/components/ui";
import { CloudOutput } from "./CloudUpload";
import { fileNote, jobFilePayload, takeJobFiles, type JobFile } from "../lib/jobFiles";

const area = `${inputCls} font-mono text-[12.5px] leading-relaxed`;
const Label = ({ children, hint }: { children: React.ReactNode; hint?: string }) => <span className="mb-1 flex items-baseline justify-between gap-3 text-[12.5px]"><span className="font-semibold text-ink-2">{children}</span>{hint && <span className="text-[11.5px] text-mute">{hint}</span>}</span>;

export type { JobFile };

/** An agent's name as people say it; the node reports product names in English. */
export const harnessLabel = (id: string, fallback?: string) => ({ builtin: tr("内置 Agent（OpenAI 兼容接口）", "Built-in agent (OpenAI-compatible)") } as Record<string, string>)[id] ?? fallback ?? id;
export type ComputeForm = { mode: "run" | "agent"; runtime: "python" | "node" | "sh"; code: string; harness: string; task: string; modelSource: "buyer" | "seller"; baseUrl: string; modelName: string; maxTurns: number };
export const SAMPLE_CODE: Record<ComputeForm["runtime"], string> = {
  python: "import csv\nrows = list(csv.DictReader(open('in/sales.csv')))\ntotal = sum(int(r['amount']) for r in rows)\nopen('out/total.txt', 'w').write(str(total))\nprint('total =', total)\n",
  node: "const fs = require('fs');\nconst rows = fs.readFileSync('in/sales.csv', 'utf8').trim().split('\\n').slice(1);\nconst total = rows.reduce((n, r) => n + Number(r.split(',')[1]), 0);\nfs.writeFileSync('out/total.txt', String(total));\nconsole.log('total =', total);\n",
  sh: "wc -l in/*\nls -la in out\n",
};
export const freshCompute = (node?: CatalogItem["custom"]): ComputeForm => ({
  mode: "run", runtime: "python", code: SAMPLE_CODE.python,
  harness: Object.keys(node?.node?.harnesses ?? {})[0] ?? "builtin",
  task: tr("in/sales.csv 是销售记录。算出每个地区的销售总额，写到 out/report.md。", "in/sales.csv holds sales records. Work out each region's total and write it to out/report.md."),
  modelSource: "buyer", baseUrl: "https://api.deepseek.com", modelName: "deepseek-chat", maxTurns: 12,
});

/** Text, Word and PDF for a job's in/ folder. The gateway extracts documents and compresses text that is too long. */
export function FilePicker({ files, onFiles }: { files: JobFile[]; onFiles: (f: JobFile[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [note, setNote] = useState<string | null>(null);
  async function add(list: FileList | null) {
    const { files: next, skipped } = await takeJobFiles(files, list);
    onFiles(next);
    setNote(skipped.length ? skipped.join(tr("；", "; ")) : null);
  }
  return (
    <div>
      <Label hint={tr("放进任务目录的 in/。文本、Word 或 PDF，最多 8 个，合计不超过 8 MB。过长的正文由网关压缩后再用", "Into the job's in/ folder. Text, Word or PDF, up to 8 files, 8 MB in total. Long text is compressed by the gateway before use")}>{tr("附上文件", "Attach files")}</Label>
      {files.length > 0 && (
        <ul className="mb-2 divide-y divide-line rounded-lg border border-line text-[12.5px]">
          {files.map(f => (
            <li key={f.name} className="flex items-center justify-between gap-3 px-3 py-1.5">
              <span className="min-w-0 truncate"><span className="num">in/{f.name}</span> <span className="text-mute">· {(f.bytes / 1024).toFixed(1)} KB{fileNote(f) === "extract" ? tr(" · 下单时抽出正文", " · text extracted when you order") : fileNote(f) === "compress" ? tr(" · 下单时压缩", " · compressed when you order") : ""}</span></span>
              <button type="button" className="shrink-0 text-mute hover:text-seal-deep" onClick={() => onFiles(files.filter(x => x.name !== f.name))}>{tr("移除", "Remove")}</button>
            </li>
          ))}
        </ul>
      )}
      <Button tone="ghost" onClick={() => input.current?.click()}>{tr("选择文件", "Choose files")}</Button>
      <input ref={input} type="file" multiple accept=".txt,.md,.csv,.json,.log,.doc,.docx,.pdf,text/*" className="hidden" onChange={e => { add(e.target.files); e.target.value = ""; }} />
      {note && <p className="mt-1.5 text-[11.5px] text-seal-deep">{tr("没有加入：", "Not added: ")}{note}</p>}
    </div>
  );
}

/**
 * A job for a computer. In a bare environment only code runs; with agents, a task can be handed over instead.
 * The API key stays in this component: it is sent once, with the paid request, and never kept.
 */
export function ComputeJob({ node, form, onForm, files, onFiles, apiKey, onApiKey }: { node: NonNullable<CatalogItem["custom"]>; form: ComputeForm; onForm: (p: Partial<ComputeForm>) => void; files: JobFile[]; onFiles: (f: JobFile[]) => void; apiKey: string; onApiKey: (v: string) => void }) {
  const withAgents = (node.jobs ?? []).includes("agent");
  const harnesses = Object.entries(node.node?.harnesses ?? {});
  const selfHosted = node.node?.sellerModel ?? null;
  const tab = (mode: ComputeForm["mode"], label: string, disabled = false) => (
    <button type="button" role="tab" aria-selected={form.mode === mode} disabled={disabled} onClick={() => onForm({ mode })}
      title={disabled ? tr("这台电脑卖的是纯环境，只跑你的代码", "This computer is sold as a bare environment: it only runs your code") : undefined}
      className={`rounded-md px-3 py-1.5 text-[13px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${form.mode === mode ? "bg-ink text-card" : "text-ink-2 hover:bg-paper"}`}>{label}</button>
  );
  return (
    <div className="space-y-3">
      <div role="tablist" className="inline-flex gap-1 rounded-lg border border-line p-1">
        {tab("run", tr("运行我的代码", "Run my code"))}
        {tab("agent", tr("交给编程 Agent", "Hand it to a coding agent"), !withAgents)}
      </div>
      {form.mode === "run" ? (
        <>
          <label className="block">
            <Label hint={tr("断网运行；把要带回的文件写到 out/", "Runs without network; write what you want back to out/")}>{tr("代码", "Code")}</Label>
            <div className="mb-1.5 flex gap-1.5">
              {(["python", "node", "sh"] as const).map(r => (
                <button key={r} type="button" onClick={() => onForm({ runtime: r, ...(Object.values(SAMPLE_CODE).includes(form.code) && { code: SAMPLE_CODE[r] }) })} aria-pressed={form.runtime === r}
                  className={`rounded border px-2 py-0.5 text-[12px] ${form.runtime === r ? "border-ink bg-paper font-semibold" : "border-line text-ink-2"}`}>{{ python: "Python", node: "Node.js", sh: "Shell" }[r]}</button>
              ))}
            </div>
            <textarea id="compute-code" rows={8} value={form.code} onChange={e => onForm({ code: e.target.value })} className={area} spellCheck={false} />
          </label>
          <FilePicker files={files} onFiles={onFiles} />
        </>
      ) : (
        <>
          <label className="block">
            <Label>{tr("用哪个 Agent", "Which agent")}</Label>
            <select value={form.harness} onChange={e => onForm({ harness: e.target.value, ...(e.target.value !== "builtin" && { modelSource: "buyer" }) })} className={inputCls}>
              {harnesses.map(([id, h]) => <option key={id} value={id}>{harnessLabel(id, h.label)}{h.verified ? "" : tr("（未验证）", " (unverified)")}</option>)}
            </select>
          </label>
          <label className="block">
            <Label hint={tr("它只看得到这段话和你附上的文件", "It sees only this text and the files you attach")}>{tr("要它做什么", "What should it do?")}</Label>
            <textarea id="compute-task" rows={4} value={form.task} onChange={e => onForm({ task: e.target.value })} className={`${inputCls} text-[13.5px] leading-relaxed`} />
          </label>
          <FilePicker files={files} onFiles={onFiles} />
          <fieldset className="space-y-2 rounded-lg border border-line p-3">
            <legend className="px-1 text-[12.5px] font-semibold text-ink-2">{tr("Agent 用的模型，谁付钱", "The agent's model, and who pays for it")}</legend>
            <label className="flex items-start gap-2 text-[12.5px]">
              <input type="radio" className="mt-0.5" checked={form.modelSource === "buyer"} onChange={() => onForm({ modelSource: "buyer" })} />
              <span>{tr("用我自己的 API 密钥：用量记在我自己的模型账号上", "My own API key: usage is billed to my own model account")}</span>
            </label>
            {form.modelSource === "buyer" && (
              <div className="grid gap-2 pl-6 @[480px]:grid-cols-2">
                <input className={`${inputCls} num`} value={form.baseUrl} onChange={e => onForm({ baseUrl: e.target.value })} placeholder="https://api.deepseek.com" aria-label={tr("接口地址", "Endpoint")} />
                <input className={`${inputCls} num`} value={form.modelName} onChange={e => onForm({ modelName: e.target.value })} placeholder="deepseek-chat" aria-label={tr("模型名", "Model")} />
                <input className={`${inputCls} num @[480px]:col-span-2`} type="password" autoComplete="off" value={apiKey} onChange={e => onApiKey(e.target.value)} placeholder={tr("API 密钥（不是订阅账号的登录）", "API key (not a subscription login)")} aria-label={tr("API 密钥", "API key")} />
                {form.harness === "opencode" && <p className="text-[11.5px] leading-snug text-mute @[480px]:col-span-2">{tr("opencode 的模型名写成「提供方/模型」，例如 deepseek/deepseek-chat。", "For opencode, name the model as provider/model, e.g. deepseek/deepseek-chat.")}</p>}
                <p className="text-[11.5px] leading-snug text-mute @[480px]:col-span-2">{tr("密钥只随这一单发给卖家的电脑，不存证、不落盘，任务结束就删。会进入卖家的机器，建议用限额或临时密钥。", "The key travels with this order only, to the seller's computer: never logged to ledger, never written to disk, deleted when the job ends. It does reach the seller's machine, so use a limited or short-lived key.")}</p>
              </div>
            )}
            <label className={`flex items-start gap-2 text-[12.5px] ${selfHosted && form.harness === "builtin" ? "" : "opacity-50"}`}>
              <input type="radio" className="mt-0.5" disabled={!selfHosted || form.harness !== "builtin"} checked={form.modelSource === "seller"} onChange={() => onForm({ modelSource: "seller" })} />
              <span>{selfHosted ? tr(`用这台电脑自托管的模型（${selfHosted}），不需要密钥；只有内置 Agent 能用`, `The model this computer hosts itself (${selfHosted}); no key needed, built-in agent only`) : tr("这台电脑没有自托管的模型", "This computer hosts no model of its own")}</span>
            </label>
          </fieldset>
        </>
      )}
    </div>
  );
}

/** opencode reads the provider's own variable (DEEPSEEK_API_KEY…); say which, from the endpoint. */
export function keyEnvFor(baseUrl: string): string | undefined {
  let host = "";
  try { host = new URL(baseUrl).hostname; } catch { return undefined; }
  const known: [RegExp, string][] = [[/deepseek\.com$/, "DEEPSEEK_API_KEY"], [/(moonshot\.(cn|ai)|kimi\.com)$/, "MOONSHOT_API_KEY"], [/(bigmodel\.cn|z\.ai)$/, "ZHIPU_API_KEY"], [/anthropic\.com$/, "ANTHROPIC_API_KEY"], [/openai\.com$/, "OPENAI_API_KEY"], [/openrouter\.ai$/, "OPENROUTER_API_KEY"], [/googleapis\.com$/, "GEMINI_API_KEY"]];
  return known.find(([re]) => re.test(host))?.[1];
}

/** The job a ComputeJob describes, and the secret that goes with it. */
export function computeInput(form: ComputeForm, files: JobFile[], apiKey: string): { input: unknown; secrets?: Record<string, string> } | string {
  if (form.mode === "run") {
    if (!form.code.trim()) return tr("写点要运行的代码", "Write some code to run");
    return { input: { kind: "run", runtime: form.runtime, code: form.code, ...(files.length && { files: files.map(jobFilePayload) }) } };
  }
  if (!form.task.trim()) return tr("写清楚要它做什么", "Say what it should do");
  if (form.modelSource === "seller") return { input: { kind: "agent", harness: form.harness, task: form.task.trim(), maxTurns: form.maxTurns, ...(files.length && { files: files.map(jobFilePayload) }), model: { source: "seller" } } };
  if (!/^https?:\/\/\S+$/.test(form.baseUrl.trim())) return tr("模型接口地址要以 http(s):// 开头", "The model endpoint must start with http(s)://");
  if (!apiKey.trim()) return tr("填上你自己的 API 密钥，或者改用这台电脑自托管的模型", "Enter your own API key, or use the model this computer hosts");
  const keyEnv = form.harness === "opencode" ? keyEnvFor(form.baseUrl.trim()) : undefined;
  return { input: { kind: "agent", harness: form.harness, task: form.task.trim(), maxTurns: form.maxTurns, ...(files.length && { files: files.map(jobFilePayload) }), model: { source: "buyer", baseUrl: form.baseUrl.trim(), model: form.modelName.trim(), ...(keyEnv && { keyEnv }) } }, secrets: { apiKey: apiKey.trim() } };
}

export type ChatForm = { system: string; question: string; maxTokens: number };
export const freshChat = (): ChatForm => ({ system: "", question: tr("用一句话介绍你自己", "Introduce yourself in one sentence"), maxTokens: 512 });

/** Ask a language model something. */
export function ChatComposer({ form, onForm }: { form: ChatForm; onForm: (p: Partial<ChatForm>) => void }) {
  return (
    <div className="space-y-2.5">
      <label className="block"><Label hint={tr("可选", "Optional")}>{tr("系统提示", "System prompt")}</Label><input className={inputCls} value={form.system} onChange={e => onForm({ system: e.target.value })} placeholder={tr("比如：你是一位简洁的英语老师", "e.g. You are a concise English teacher")} /></label>
      <label className="block"><Label>{tr("你的问题", "Your question")}</Label><textarea id="chat-question" rows={4} value={form.question} onChange={e => onForm({ question: e.target.value })} className={`${inputCls} text-[13.5px] leading-relaxed`} /></label>
      <label className="flex items-center gap-2 text-[12.5px] text-ink-2">{tr("最多生成", "At most")}<input type="number" min={16} max={4096} value={form.maxTokens} onChange={e => onForm({ maxTokens: Math.max(16, Math.min(4096, Number(e.target.value) || 512)) })} className={`${inputCls} num !w-24`} />{tr("个词元", "tokens")}</label>
    </div>
  );
}

/** The request a chat listing takes: a hosted model and a seller's server take messages; a computer's model takes a chat job. */
export function chatInput(form: ChatForm, listing: CatalogItem): unknown | string {
  if (!form.question.trim()) return tr("写下你的问题", "Write your question");
  const messages = [...(form.system.trim() ? [{ role: "system", content: form.system.trim() }] : []), { role: "user", content: form.question.trim() }];
  if (listing.custom?.kind === "node") return { kind: "chat", messages, maxTokens: form.maxTokens };
  return { messages, max_tokens: form.maxTokens };
}

export type InkworkForm = {
  prompt: string;
  view: "all" | "three-view" | "section" | "exploded";
  theme: "blueprint" | "paper";
};

/** One-click examples, in the language the page is in. The seller's built-in models answer to both names
 * (exchange/providers/inkwork.mjs); anything else it designs from the words. */
export const INKWORK_EXAMPLES = (): { label: string; prompt: string }[] => [
  { label: tr("螺旋千斤顶", "Screw jack"), prompt: tr("画一台螺旋千斤顶，包含铸铁锥台底座、锡青铜梯形螺母、矩形螺纹丝杠、旋转鞍座托杯与加力绞杠手柄", "Draw a screw jack with a cast-iron conical base, a tin-bronze trapezoidal nut, a square-thread screw, a swivel saddle cup and a tommy-bar handle") },
  { label: tr("行星齿轮减速器", "Planetary gearbox"), prompt: tr("画一台单级行星齿轮减速器，包含输入太阳轮轴、3 个均布行星齿轮、固定内齿圈、输出行星架与法兰机壳", "Draw a single-stage planetary gearbox with an input sun-gear shaft, 3 evenly spaced planet gears, a fixed ring gear, an output planet carrier and a flanged housing") },
  { label: tr("深沟球轴承", "Deep-groove ball bearing"), prompt: tr("画一套深沟球轴承装配体，包含外圈滚道、内圈、均布轴承钢球组、冲压保持架与防尘密封圈", "Draw a deep-groove ball bearing assembly with an outer race, an inner ring, an evenly spaced set of steel balls, a pressed cage and dust seals") },
  { label: tr("法兰截止阀", "Flanged globe valve"), prompt: tr("画一台直通式法兰截止阀，包含带进出口法兰的空心阀体、阀座、锥形阀瓣、梯形螺纹阀杆、填料压盖与手轮", "Draw a straight-through flanged globe valve with a hollow body with inlet and outlet flanges, a seat, a conical disc, a trapezoidal-thread stem, a packing gland and a handwheel") },
  { label: tr("弹性柱销联轴器", "Pin coupling"), prompt: tr("弹性柱销联轴器", "Pin coupling") },
  { label: tr("MacBook Pro 拆解", "MacBook Pro teardown"), prompt: "MacBook Pro" },
];

export const freshInkwork = (): InkworkForm => ({
  prompt: INKWORK_EXAMPLES()[0].prompt,
  view: "all",
  theme: "blueprint",
});

/** Natural-language mechanical engineering drawing composer for Inkwork (`inkwork-drawing`). */
export function InkworkComposer({ form, onForm }: { form: InkworkForm; onForm: (p: Partial<InkworkForm>) => void }) {
  const views: [InkworkForm["view"], string][] = [
    ["all", tr("全套工程图（三视图+剖视+爆炸图）", "Full suite (3-view + section + exploded)")],
    ["three-view", tr("第一角工程三视图", "First-angle 3-view")],
    ["section", tr("z = 0 全剖视图", "z = 0 section view")],
    ["exploded", tr("分层爆炸拆解图", "Exploded assembly")],
  ];
  const themes: [InkworkForm["theme"], string][] = [
    ["blueprint", tr("工程蓝图", "Blueprint")],
    ["paper", tr("白底墨线", "Ink on paper")],
  ];
  return (
    <div className="space-y-3">
      <div>
        <div className="mb-1 flex items-baseline justify-between gap-2 text-[12.5px]">
          <span className="font-semibold text-ink-2">{tr("机械制图提示词", "Mechanical assembly prompt")}</span>
          <button type="button" onClick={() => onForm({ prompt: "" })} className="text-[11.5px] text-mute hover:text-seal-deep">{tr("清空重写", "Clear")}</button>
        </div>
        <textarea
          id="inkwork-prompt"
          rows={4}
          value={form.prompt}
          onChange={e => onForm({ prompt: e.target.value })}
          placeholder={tr("输入你想生成的机械装置或零件描述，例如：画一台螺旋千斤顶，包含底座、青铜螺母、丝杠、托杯与绞杠手柄", "Describe the mechanical assembly or part you want drawn, e.g. A screw jack with cast-iron base, bronze nut, square-thread screw, swivel cup and handle")}
          className={`${inputCls} text-[13.5px] leading-relaxed`}
        />
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11.5px] text-mute">{tr("示例一键填入：", "Examples:")}</span>
          {INKWORK_EXAMPLES().map(({ label, prompt: val }) => (
            <button
              key={label}
              type="button"
              onClick={() => onForm({ prompt: val })}
              className={`rounded-md border px-2 py-0.5 text-[11.5px] transition-colors ${form.prompt === val ? "border-ink bg-ink text-card" : "border-line bg-paper text-ink-2 hover:border-ink"}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="grid gap-3 @[520px]:grid-cols-[minmax(0,1fr)_auto]">
        <div>
          <Label>{tr("输出图幅", "Drawing sheets")}</Label>
          <div className="flex flex-wrap gap-1.5">
            {views.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={form.view === id}
                onClick={() => onForm({ view: id })}
                className={`rounded-md border px-2.5 py-1 text-[12px] transition-colors ${form.view === id ? "border-ink bg-ink font-semibold text-card" : "border-line bg-card text-ink-2 hover:border-ink"}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <Label>{tr("图纸底色", "Sheet style")}</Label>
          <div className="flex flex-wrap gap-1.5">
            {themes.map(([id, label]) => (
              <button
                key={id}
                type="button"
                aria-pressed={form.theme === id}
                onClick={() => onForm({ theme: id })}
                className={`rounded-md border px-2.5 py-1 text-[12px] transition-colors ${form.theme === id ? "border-ink bg-ink font-semibold text-card" : "border-line bg-card text-ink-2 hover:border-ink"}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
      <p className="text-[11.5px] leading-snug text-mute">
        {tr("格物（Inkwork）3D 引擎将按毫米尺寸建立对称三维零件模型，实时执行三维线稿投影渲染（粗实线、细虚线、45° 剖面线、序号引线与国标标题栏），同步交付高清工程图与三维建模源码。", "Inkwork builds a parametric 3D assembly in millimetres and renders technical drawings (visible edges, hidden dashed lines, 45° section hatching, callouts and title block), delivering drawing sheets and 3D TypeScript source.")}
      </p>
    </div>
  );
}

export function inkworkInput(form: InkworkForm): unknown | string {
  if (!form.prompt.trim()) return tr("请先输入想绘制的机械装置或零件描述", "Enter a mechanical drawing prompt first");
  return { prompt: form.prompt.trim(), view: form.view, theme: form.theme };
}

type Artifact = { name: string; label?: string; mime?: string; bytes: number; text?: string; base64?: string };
function save(a: Artifact) {
  const mime = a.mime ?? (a.text !== undefined ? "text/plain;charset=utf-8" : "application/octet-stream");
  const blob = a.text !== undefined ? new Blob([a.text], { type: mime }) : new Blob([Uint8Array.from(atob(a.base64 ?? ""), c => c.charCodeAt(0))], { type: mime });
  const url = URL.createObjectURL(blob);
  Object.assign(document.createElement("a"), { href: url, download: a.name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** What came back, in the form the listing returns it. Unknown shapes fall back to JSON. */
export function ResultView({ result }: { result: any }) {
  const [zoom, setZoom] = useState<{ src: string; title: string } | null>(null);
  const artifacts: Artifact[] = Array.isArray(result?.artifacts) ? result.artifacts : [];
  const isImage = (a: Artifact) => Boolean(a.base64 && (a.mime?.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg)$/i.test(a.name)));
  const imageArtifacts = artifacts.filter(isImage);
  const otherArtifacts = artifacts.filter(a => !isImage(a));
  const images = imageArtifacts.length > 0 && (
    <div className="mb-3 space-y-2.5">
      <div className="grid gap-3 @[680px]:grid-cols-2">
        {imageArtifacts.map(a => {
          const src = `data:${a.mime || "image/png"};base64,${a.base64}`;
          const title = a.label || a.name;
          return (
            <div key={a.name} className="overflow-hidden rounded-lg border border-line bg-card shadow-sm">
              <button type="button" onClick={() => setZoom({ src, title })} className="block w-full bg-stage/5" title={tr("点击全屏放大查看工程图纸", "Click to inspect full-size sheet")}>
                <img src={src} alt={title} className="max-h-80 w-full object-contain" />
              </button>
              <div className="flex items-center justify-between gap-2 border-t border-line px-3 py-1.5 text-[12px]">
                <span className="min-w-0 truncate font-semibold text-ink">{title} <span className="num font-normal text-mute">· {(a.bytes / 1024).toFixed(1)} KB</span></span>
                <button type="button" className="shrink-0 font-semibold text-seal underline underline-offset-2" onClick={() => save(a)}>
                  {(a.mime === "image/svg+xml" || /\.svg$/i.test(a.name)) ? tr("下载 SVG", "Download SVG") : tr("下载 PNG", "Download PNG")}
                </button>
              </div>
            </div>
          );
        })}
      </div>
      {zoom && (
        <div role="dialog" aria-label={zoom.title} onClick={() => setZoom(null)} className="fixed inset-0 z-50 grid cursor-zoom-out place-items-center bg-ink/80 p-6">
          <img src={zoom.src} alt={zoom.title} className="max-h-full max-w-full rounded-lg bg-paper object-contain shadow-2xl" />
        </div>
      )}
    </div>
  );
  const files = otherArtifacts.length > 0 && (
    <div className="mt-3 border-t border-dashed border-line pt-2.5">
      <div className="mb-1.5 text-[12px] font-semibold text-ink-2">{tr("产物文件与建模源码", "Files & 3D source code")}</div>
      <ul className="space-y-1.5">
        {otherArtifacts.map(a => (
          <li key={a.name}>
            <details>
              <summary className="flex cursor-pointer items-center justify-between gap-3 text-[12.5px]">
                <span><span className="num">{a.name}</span> <span className="text-mute">· {(a.bytes / 1024).toFixed(1)} KB</span></span>
                <button type="button" className="text-seal underline underline-offset-2" onClick={e => { e.preventDefault(); save(a); }}>{tr("下载", "Download")}</button>
              </summary>
              {a.text !== undefined && <pre className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-card p-2.5 text-[12px] leading-relaxed text-ink-2">{a.text}</pre>}
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
  if (result?.kind === "run") {
    return (
      <div>
        <div className="mb-1.5 flex flex-wrap gap-x-3 text-[11.5px] text-mute"><span>{tr("退出码", "Exit code")} <span className={`num font-semibold ${result.exitCode === 0 ? "text-ok" : "text-seal-deep"}`}>{result.exitCode}</span></span><span>{result.isolation === "container" ? tr("容器里运行，断网", "Ran in a container, no network") : tr("系统沙箱里运行，断网", "Ran in the OS sandbox, no network")}</span>{result.metered && <span className="num">{result.metered.seconds}s</span>}</div>
        {result.stdout && <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-md bg-stage p-2.5 text-[12px] leading-relaxed text-cream">{result.stdout}</pre>}
        {result.stderr && <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap rounded-md bg-paper p-2.5 text-[12px] leading-relaxed text-seal-deep">{result.stderr}</pre>}
        {files}
      </div>
    );
  }
  if (result?.kind === "agent") {
    return (
      <div>
        <div className="mb-1.5 text-[11.5px] text-mute">{result.harness} · {tr(`${result.turns ?? "?"} 轮`, `${result.turns ?? "?"} turns`)} · {result.modelPaidBy === "buyer" ? tr("模型用量记在你自己的账号上", "model usage billed to your own account") : result.modelPaidBy === "seller" ? tr("用的是卖家自托管的模型", "on the seller's self-hosted model") : result.modelPaidBy}</div>
        <div className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink">{result.text}</div>
        {files}
      </div>
    );
  }
  if (result?.kind === "chat" && result.message) return <div className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink">{result.message.content}</div>;
  if (result?.kind === "pose-workout-summary") {
    const en = getLang() === "en";
    const items: any[] = Array.isArray(result.breakdown) ? result.breakdown : [];
    const mistakes: any[] = Array.isArray(result.topMistakes) ? result.topMistakes : [];
    return (
      <div className="space-y-2 text-[12.5px] text-ink-2">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <span><span className="text-mute">{tr("本节完成动作", "Total reps")} </span><span className="num text-[18px] font-bold text-ink">{result.totalReps ?? 0}</span></span>
          <span><span className="text-mute">{tr("实际训练时长", "Active duration")} </span><span className="num font-semibold text-ink">{result.elapsedSeconds}s</span></span>
          <span><span className="text-mute">{tr("计费时长", "Billed time")} </span><span className="num font-semibold text-ok">{result.minutesUsed} {tr("分钟（不限动作次数）", "min (unlimited reps)")}</span></span>
          {result.caloriesKcal !== undefined && <span className="num text-mute">~{result.caloriesKcal} kcal</span>}
        </div>
        {items.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {items.map((it, idx) => (
              <span key={`${it.exercise}-${idx}`} className="rounded-md border border-line bg-card px-2 py-0.5 text-[12px]">
                <span className="font-semibold text-ink">{en ? it.labelEn : it.label}</span> <span className="num text-ok">×{it.reps}</span>
              </span>
            ))}
          </div>
        )}
        {mistakes.length > 0 && (
          <ul className="space-y-0.5">{mistakes.map((m: any) => <li key={m.code}><span className="num text-mute">×{m.count}</span> {en ? m.cueEn : m.cue}</li>)}</ul>
        )}
        {result.nextFocus && <div><span className="text-mute">{tr("私教总结：", "Coach summary: ")}</span>{en ? result.nextFocus.en : result.nextFocus.zh}</div>}
        <div className="text-[11.5px] text-mute">{result.model} · <span className="num">{result.frames ?? 0}</span> {tr("帧已分析", "frames analysed")}</div>
      </div>
    );
  }
  if (result?.served?.by === "agentland-cloud" || typeof result?.reps === "number" || result?.task === "classify-baduanjin") {
    return (
      <div>
        <CloudOutput output={result} />
        {result.served && <div className="mt-2 text-[11.5px] text-mute">{tr("平台推理云运行", "Run by the platform's model cloud")}{result.served.coldStart ? tr(" · 这次先加载了模型", " · the model was loaded first") : ""} · <span className="num">{result.served.ms} ms</span>{result.served.metering === "verified-rep" && result.served.counted !== null ? tr(` · 数到 ${result.served.counted} 次`, ` · counted ${result.served.counted}`) : ""}{result.tokensPerSecond ? ` · ${result.tokensPerSecond} tok/s` : ""}</div>}
      </div>
    );
  }
  if (typeof result?.text === "string") return <div>{images}<div className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink">{result.text}</div>{files}</div>;
  if (imageArtifacts.length > 0) return <div>{images}{files}</div>;
  return <pre className="num overflow-x-auto whitespace-pre-wrap break-words text-[12px] text-ink-2">{JSON.stringify(result, null, 2)}</pre>;
}
