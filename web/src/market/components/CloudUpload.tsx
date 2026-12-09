// "Model → hosted by the platform" on the seller page: upload the model, see what the cloud made of it, try it once,
// confirm the licence. The upload goes straight to the model cloud; its SHA-256, computed there, becomes the
// listing's committed fingerprint.
import { useRef, useState } from "react";
import { getLang, tr } from "../../shell/lib/i18n";
import { Button, Hash, Notice, Seal, inputCls } from "../../shell/components/ui";
import { fileFields, fileToBase64, fmtBytes, modelSummary, plainExample, tryCloudModel, uploadModel, type CloudModel, type CloudTry } from "../lib/cloud";
import { PoseWorkout, freshPose, poseWorkoutInput, type PoseForm } from "./PoseWorkout";

const area = `${inputCls} min-h-[84px] font-mono text-[12.5px] leading-relaxed`;

/** What came back from a hosted model, readable: text for a chat model, the main numbers for a pose model, JSON otherwise. */
export function CloudOutput({ output }: { output: any }) {
  const en = getLang() === "en";
  if (typeof output?.text === "string") return <div className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink">{output.text}</div>;
  if (output && typeof output.reps === "number") {
    return (
      <div className="space-y-1.5 text-[12.5px] text-ink-2">
        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
          <span><span className="text-mute">{tr("动作", "Exercise")} </span><span className="font-semibold text-ink">{en ? output.exerciseLabelEn : output.exerciseLabel}</span></span>
          <span><span className="text-mute">{tr("有效次数", "Verified reps")} </span><span className="num text-[16px] font-bold text-ink">{output.reps}</span></span>
          {output.recognized && <span><span className="text-mute">{tr("模型认出", "Recognised as")} </span>{en ? output.recognized.label : output.recognized.action} <span className="num text-mute">({Math.round(output.recognized.confidence * 100)}%)</span></span>}
          <span className="num text-mute">{output.frames} {tr("帧", "frames")} · {output.seconds}s</span>
        </div>
        {!output.countsReps && <div className="text-mute">{tr("这个动作没有计数规则，只做识别", "This exercise has no counting rules; it is only recognised")}</div>}
        {(output.topMistakes ?? []).length > 0 && (
          <ul className="space-y-0.5">{output.topMistakes.map((m: any) => <li key={m.code}><span className="num text-mute">×{m.count}</span> {en ? m.cueEn : m.cue}</li>)}</ul>
        )}
        {output.nextFocus && <div><span className="text-mute">{tr("下一组重点：", "Next set: ")}</span>{en ? output.nextFocus.en : output.nextFocus.zh}</div>}
      </div>
    );
  }
  if (output?.task === "classify-baduanjin") return <div className="text-[13px]"><span className="font-semibold">{en ? output.movementEn : output.movement}</span> <span className="num text-mute">({Math.round(output.confidence * 100)}%)</span></div>;
  return <pre className="num max-h-64 overflow-auto whitespace-pre-wrap break-words text-[12px] text-ink-2">{JSON.stringify(output, (k, v) => (k === "keypoints" && Array.isArray(v) ? `[${v.length} frames]` : v), 2)}</pre>;
}

/** One file for a package's input: the site's own button (the browser's says "Choose file" in its own language). */
function FileField({ name, hint, file, onFile }: { name: string; hint: string; file: File | null; onFile: (f: File | null) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="text-[12.5px]">
      <span className="mb-1 block font-semibold text-ink-2">{name} <span className="font-normal text-mute">· {hint}</span></span>
      <div className="flex flex-wrap items-center gap-2">
        <Button tone="ghost" onClick={() => input.current?.click()}>{file ? tr("换一个文件", "Choose another file") : tr("选择文件", "Choose a file")}</Button>
        {file ? <span className="num text-ink-2">{file.name} · {fmtBytes(file.size)} <button type="button" className="ml-1 text-mute hover:text-seal-deep" onClick={() => onFile(null)}>{tr("移除", "Remove")}</button></span> : <span className="text-mute">{tr("没选文件", "No file chosen")}</span>}
      </div>
      <input ref={input} type="file" className="hidden" onChange={e => { onFile(e.target.files?.[0] ?? null); e.target.value = ""; }} />
    </div>
  );
}

/** The input form for a model package: file pickers for its `<base64 …>` fields, JSON for the rest. */
export function PackageInput({ example, value, onChange, files, onFiles }: { example: Record<string, unknown> | null | undefined; value: string; onChange: (v: string) => void; files: Record<string, File | null>; onFiles: (f: Record<string, File | null>) => void }) {
  const fields = fileFields(example);
  return (
    <div className="space-y-2">
      {fields.map(f => <FileField key={f.key} name={f.key} hint={f.hint} file={files[f.key] ?? null} onFile={file => onFiles({ ...files, [f.key]: file })} />)}
      <textarea className={area} value={value} onChange={e => onChange(e.target.value)} spellCheck={false} />
      {fields.length > 0 && <p className="text-[11.5px] text-mute">{tr("文件会编码后放进上面 JSON 的同名字段；也可以不选文件，直接在 JSON 里写别的输入（比如 keypoints）。", "Files are encoded into the field of the same name; or leave them empty and give other input in the JSON (keypoints, say).")}</p>}
    </div>
  );
}

/** The JSON a package call sends: the typed fields plus the chosen files, base64-encoded. */
export async function packageInput(text: string, files: Record<string, File | null>): Promise<Record<string, unknown>> {
  let input: Record<string, unknown>;
  try { input = text.trim() ? JSON.parse(text) : {}; } catch { throw new Error(tr("输入不是合法 JSON", "The input is not valid JSON")); }
  for (const [key, file] of Object.entries(files)) if (file) input[key] = await fileToBase64(file);
  return input;
}

export function CloudUpload({ model, onModel, licensed, onLicensed }: { model: CloudModel | null; onModel: (m: CloudModel | null) => void; licensed: boolean; onLicensed: (v: boolean) => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<{ name: string; sent: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState(() => tr("用一句话介绍你自己", "Introduce yourself in one sentence"));
  const [input, setInput] = useState("");
  const [files, setFiles] = useState<Record<string, File | null>>({});
  const [poseForm, setPoseForm] = useState<PoseForm>(() => freshPose());
  const [poseVideo, setPoseVideo] = useState<File | null>(null);
  const [trial, setTrial] = useState<CloudTry | null>(null);
  const [trying, setTrying] = useState(false);
  const [trialError, setTrialError] = useState<string | null>(null);
  const en = getLang() === "en";

  async function upload(file?: File) {
    if (!file || progress) return;
    setError(null); setTrial(null); setTrialError(null); onModel(null); onLicensed(false);
    setProgress({ name: file.name, sent: 0, total: file.size });
    try {
      const r = await uploadModel(file, sent => setProgress({ name: file.name, sent, total: file.size }));
      onModel(r.model);
      setInput(JSON.stringify(plainExample(r.model.package?.example), null, 2));
      setFiles({});
      setPoseForm(freshPose());
      setPoseVideo(null);
    } catch (e: any) { setError(e.message); }
    finally { setProgress(null); }
  }

  async function run() {
    if (!model) return;
    setTrying(true); setTrialError(null); setTrial(null);
    try {
      const body = model.kind === "gguf"
        ? { messages: [{ role: "user", content: prompt }], max_tokens: 200 }
        : model.package?.task === "pose"
        ? await poseWorkoutInput(poseForm, poseVideo)
        : await packageInput(input, files);
      setTrial(await tryCloudModel(model.id, body));
    } catch (e: any) { setTrialError(e.message); }
    finally { setTrying(false); }
  }

  const g = model?.model, p = model?.package;
  return (
    <>
      <div
        onDragOver={e => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
        onDrop={e => { e.preventDefault(); setDragging(false); upload(e.dataTransfer.files?.[0]); }}
        className={`rounded-lg border-2 border-dashed px-4 py-5 text-center text-[13px] ${dragging ? "border-ink bg-paper" : "border-line"}`}>
        <p className="font-semibold text-ink-2">{tr("把模型文件拖到这里", "Drop the model file here")}</p>
        <p className="mt-1 text-[11.5px] leading-relaxed text-mute">{tr(
          "两种都行：GGUF 大语言模型（.gguf），或模型包（.zip：agentland-model.json + predict.py + 权重，可以用 npm run cloud:pack 打包，比如姿态识别模型）。文件直接传到平台的推理云，推理云自己算 SHA-256，这就是能力指纹。模型在隔离环境里运行，不能联网，买家拿不到权重。",
          "Either works: a GGUF chat model (.gguf), or a model package (.zip with agentland-model.json, predict.py and the weights; npm run cloud:pack makes one, e.g. for a pose model). The file goes straight to the platform's model cloud, which computes its SHA-256 itself: that is the verifiable fingerprint. The model runs isolated, with no network, and buyers never get the weights.",
        )}</p>
        <div className="mt-3"><Button tone="ghost" disabled={!!progress} onClick={() => picker.current?.click()}>{tr("选择模型文件", "Choose the model file")}</Button></div>
        <input ref={picker} id="cloud-model-file" type="file" accept=".gguf,.zip" className="hidden" onChange={e => { upload(e.target.files?.[0]); e.target.value = ""; }} />
      </div>
      {progress && (
        <div className="rounded-lg border border-line bg-paper px-3.5 py-2.5 text-[12.5px]" aria-live="polite">
          <div className="flex justify-between gap-3"><span className="min-w-0 truncate font-semibold">{tr(`上传 ${progress.name}`, `Uploading ${progress.name}`)}</span><span className="num shrink-0 text-mute">{fmtBytes(progress.sent)} / {fmtBytes(progress.total)}</span></div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-line"><div className="h-full bg-wait transition-[width]" style={{ width: `${Math.round((progress.sent / Math.max(1, progress.total)) * 100)}%` }} /></div>
          {progress.sent >= progress.total && <div className="mt-1 text-[11.5px] text-mute">{tr("推理云正在核对文件…", "The model cloud is checking the file…")}</div>}
        </div>
      )}
      {error && <Notice tone="error" onClose={() => setError(null)}>{error}</Notice>}
      {model && (
        <div className="space-y-3 rounded-lg border border-ok/40 bg-ok/10 px-3.5 py-3 text-[12.5px] text-ink-2">
          <div className="flex flex-wrap items-center gap-2">
            <Seal tone="ok">{tr("推理云已收下", "Received by the model cloud")}</Seal>
            <span className="font-semibold text-ink">{g ? modelSummary({ kind: "gguf", ...g }) : en ? p?.nameEn : p?.name}</span>
            <span className="num text-mute">{fmtBytes(model.bytes)}</span>
          </div>
          <div>{model.engine === "llama" ? tr("引擎：llama.cpp（大语言模型，OpenAI 兼容对话）", "Engine: llama.cpp (chat model, OpenAI-style)") : tr(`引擎：Python 模型包 · 任务 ${p?.task} · ${p?.files} 个文件 · ${p?.metering === "verified-rep" ? "会数有效动作" : "按次"}`, `Engine: Python package · task ${p?.task} · ${p?.files} files · ${p?.metering === "verified-rep" ? "counts verified actions" : "per call"}`)}</div>
          <div className="flex flex-wrap items-center gap-1.5"><span className="text-mute">{tr("能力指纹（推理云算出的 SHA-256）", "Verifiable fingerprint (SHA-256 computed by the cloud)")}</span><Hash value={model.id} head={10} tail={8} /></div>
          {p?.description && <p className="leading-relaxed">{en ? p.descriptionEn ?? p.description : p.description}</p>}

          <div className="border-t border-dashed border-ok/40 pt-2.5">
            <div className="mb-1.5 flex items-center justify-between gap-2"><span className="font-semibold text-ink">{tr("试一下", "Try it")}</span><span className="text-[11.5px] text-mute">{tr(`免费，还剩 ${trial?.trialCallsLeft ?? model.trialCallsLeft} 次 · 第一次要先加载模型`, `Free, ${trial?.trialCallsLeft ?? model.trialCallsLeft} left · the first call loads the model`)}</span></div>
            {model.kind === "gguf"
              ? <textarea className={area} value={prompt} onChange={e => setPrompt(e.target.value)} />
              : p?.task === "pose"
              ? <PoseWorkout form={poseForm} onForm={patch => setPoseForm(prev => ({ ...prev, ...patch }))} videoFile={poseVideo} onVideoFile={setPoseVideo} />
              : <PackageInput example={p?.example} value={input} onChange={setInput} files={files} onFiles={setFiles} />}
            <div className="mt-2 flex items-center gap-3">
              <Button tone="ghost" busy={trying} onClick={run}>{trying ? tr("推理中…", "Running…") : tr("运行一次", "Run once")}</Button>
              {trial && <span className="num text-[11.5px] text-mute">{trial.coldStart ? tr(`加载 ${((trial.startMs ?? 0) / 1000).toFixed(1)} 秒 · `, `loaded in ${((trial.startMs ?? 0) / 1000).toFixed(1)} s · `) : ""}{tr(`推理 ${trial.ms} ms`, `inference ${trial.ms} ms`)}{trial.counted !== null ? tr(` · 数到 ${trial.counted}`, ` · counted ${trial.counted}`) : ""}</span>}
            </div>
            {trialError && <div className="mt-2"><Notice tone="error">{trialError}</Notice></div>}
            {trial && <div className="mt-2 rounded-md bg-card p-2.5"><CloudOutput output={trial.output} /></div>}
          </div>

          <label className="flex items-start gap-2 border-t border-dashed border-ok/40 pt-2.5">
            <input type="checkbox" className="mt-0.5" checked={licensed} onChange={e => onLicensed(e.target.checked)} />
            <span>{tr("我有权在平台上提供这个模型的推理服务，并遵守它的许可证", "I have the right to offer this model's inference on the platform, under its licence")}{(g?.license || p?.license) && <span className="text-mute">{tr("（文件里写的许可证：", " (licence in the file: ")}{g?.license ?? p?.license}{tr("）", ")")}</span>}</span>
          </label>
        </div>
      )}
    </>
  );
}
