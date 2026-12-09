// Define your personal agent: give it a name, take or upload a photo, and turn the photo into
// its look (image model → green screen → chroma key). Ported from the AgentLand pet pipeline.
import { useEffect, useRef, useState } from "react";
import { tr } from "../../shell/lib/i18n";
import { avatarSrc, chromaKey, saveProfile, shrinkPhoto, stylize, useProfile } from "../lib/profile";
import { Button, Field, Notice, inputCls } from "../../shell/components/ui";

type Stage = "idle" | "camera" | "photo" | "stylize" | "key" | "done";

/** @param compact  on a card in the chat: only the look, in one column. `onSaved` runs once a new look is saved. */
export function AgentProfileCard({ compact = false, onSaved }: { compact?: boolean; onSaved?: () => void } = {}) {
  const profile = useProfile();
  const [name, setName] = useState(profile.name);
  useEffect(() => setName(profile.name), [profile.name]);

  const [stage, setStage] = useState<Stage>("idle");
  const [photo, setPhoto] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: "ok" | "error" | "info"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const file = useRef<HTMLInputElement>(null);

  const stopCamera = () => { stream.current?.getTracks().forEach(t => t.stop()); stream.current = null; };
  useEffect(() => stopCamera, []);

  async function openCamera() {
    setNote(null);
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 1280 } }, audio: false });
      setStage("camera");
      requestAnimationFrame(() => { if (video.current && stream.current) { video.current.srcObject = stream.current; video.current.play().catch(() => {}); } });
    } catch {
      setNote({ tone: "error", text: tr("打不开摄像头，可以改用「上传照片」。", "The camera could not be opened. Use “Upload a photo” instead.") });
    }
  }
  function snap() {
    const v = video.current;
    if (!v || !v.videoWidth) return;
    const c = document.createElement("canvas");
    c.width = v.videoWidth; c.height = v.videoHeight;
    const ctx = c.getContext("2d")!;
    ctx.translate(c.width, 0); ctx.scale(-1, 1); // the preview is mirrored; keep the photo the same way round
    ctx.drawImage(v, 0, 0);
    stopCamera();
    shrinkPhoto(c.toDataURL("image/jpeg", 0.92)).then(p => { setPhoto(p); setResult(null); setStage("photo"); });
  }
  function onFile(f?: File) {
    if (!f) return;
    if (!/^image\//.test(f.type)) return setNote({ tone: "error", text: tr("请选择图片文件。", "Please choose an image file.") });
    const reader = new FileReader();
    reader.onload = () => shrinkPhoto(String(reader.result)).then(p => { stopCamera(); setPhoto(p); setResult(null); setStage("photo"); setNote(null); })
      .catch(() => setNote({ tone: "error", text: tr("这张图读不出来，换一张试试。", "That image could not be read. Try another one.") }));
    reader.readAsDataURL(f);
  }

  async function generate() {
    if (!photo) return;
    setNote(null); setResult(null);
    try {
      setStage("stylize");
      const { image } = await stylize(photo);
      setStage("key");
      setResult(await chromaKey(image));
      setStage("done");
    } catch (e: any) {
      setStage("photo");
      setNote({ tone: "error", text: e.code === "no_key"
        ? tr("Agent 服务没有配置图像模型密钥（GEMINI_API_KEY）。", "The agent service has no image-model key (GEMINI_API_KEY).")
        : tr(`生成失败：${e.message}`, `Generation failed: ${e.message}`) });
    }
  }

  async function save(withAvatar: boolean) {
    setSaving(true); setNote(null);
    try {
      await saveProfile({ name, ...(withAvatar && result ? { avatar: result } : {}) });
      if (withAvatar) { setStage("idle"); setPhoto(null); setResult(null); onSaved?.(); }
      setNote({ tone: "ok", text: withAvatar ? tr("新形象已启用，对话框和办公室里都会换上。", "New look saved. It now shows in the chat and in the office.") : tr("名字已保存。", "Name saved.") });
    } catch (e: any) { setNote({ tone: "error", text: e.message }); }
    finally { setSaving(false); }
  }
  async function reset() {
    setSaving(true);
    try { await saveProfile({ avatar: null }); setNote({ tone: "ok", text: tr("已恢复默认形象。", "Back to the default look.") }); }
    catch (e: any) { setNote({ tone: "error", text: e.message }); }
    finally { setSaving(false); }
  }

  const working = stage === "stylize" || stage === "key";
  const steps: [Stage[], string][] = [
    [["photo", "stylize", "key", "done"], tr("① 照片", "① Photo")],
    [["key", "done"], tr("② 萌化成角色", "② Turn into a character")],
    [["done"], tr("③ 抠掉背景", "③ Cut out")],
  ];

  return (
      <div className={compact ? "space-y-4" : "grid gap-6 @[560px]:grid-cols-[200px_minmax(0,1fr)]"}>
        <div className="flex flex-col items-center gap-2">
          <div className="grid size-[184px] place-items-center rounded-lg bg-rule [background-image:repeating-conic-gradient(#0000000a_0_25%,transparent_0_50%)] [background-size:16px_16px]">
            <img src={result ?? avatarSrc(profile)} alt={profile.name} className={`max-h-[168px] max-w-[168px] object-contain ${result || profile.avatar ? "" : "[image-rendering:pixelated]"}`} />
          </div>
          <span className="text-[12px] text-mute">{result ? tr("新形象预览", "Preview of the new look") : profile.avatar ? tr("当前形象（照片生成）", "Current look (from a photo)") : tr("当前形象（默认）", "Current look (default)")}</span>
          {!compact && profile.avatar && !result && <button type="button" onClick={reset} disabled={saving} className="text-[12px] text-mute underline underline-offset-2 hover:text-ink">{tr("恢复默认形象", "Use the default look")}</button>}
        </div>

        <div className="space-y-4">
          {!compact && <div className="flex items-end gap-3">
            <div className="flex-1"><Field label={tr("名字", "Name")}><input className={inputCls} maxLength={24} value={name} onChange={e => setName(e.target.value)} /></Field></div>
            <Button tone="ghost" onClick={() => save(false)} disabled={saving || !name.trim() || name.trim() === profile.name}>{tr("保存名字", "Save name")}</Button>
          </div>}

          <div className="flex flex-wrap gap-2">
            <Button tone="ink" onClick={openCamera} disabled={working}>{tr("📷 拍照", "📷 Take a photo")}</Button>
            <Button tone="ghost" onClick={() => file.current?.click()} disabled={working}>{tr("上传照片", "Upload a photo")}</Button>
            <input ref={file} type="file" accept="image/*" capture="user" className="hidden" onChange={e => { onFile(e.target.files?.[0]); e.target.value = ""; }} />
          </div>

          {stage === "camera" && (
            <div className="space-y-2">
              <video ref={video} playsInline muted className="aspect-[4/3] w-full max-w-[420px] rounded-lg bg-ink object-cover [transform:scaleX(-1)]" />
              <div className="flex gap-2">
                <Button tone="seal" onClick={snap}>{tr("拍下", "Snap")}</Button>
                <Button tone="ghost" onClick={() => { stopCamera(); setStage(photo ? "photo" : "idle"); }}>{tr("取消", "Cancel")}</Button>
              </div>
            </div>
          )}

          {photo && stage !== "camera" && (
            <div className="space-y-3">
              <div className="flex items-start gap-4">
                <img src={photo} alt={tr("原照片", "Original photo")} className="h-28 rounded-md object-cover" />
                <ol className="space-y-1 text-[12.5px]">
                  {steps.map(([on, label]) => <li key={label} className={on.includes(stage) ? "text-ink" : "text-mute"}>{label}{(stage === "stylize" && label === steps[1][1]) || (stage === "key" && label === steps[2][1]) ? tr(" · 进行中…", " · working…") : ""}</li>)}
                </ol>
              </div>
              <div className="flex flex-wrap gap-2">
                {stage !== "done" && <Button tone="seal" onClick={generate} busy={working} disabled={working}>{working ? tr("生成中，约 10–30 秒…", "Generating, about 10–30 s…") : tr("生成形象", "Generate the look")}</Button>}
                {stage === "done" && <>
                  <Button tone="seal" onClick={() => save(true)} busy={saving} disabled={saving || !name.trim()}>{tr("用这个形象", "Use this look")}</Button>
                  <Button tone="ghost" onClick={generate} disabled={saving}>{tr("重新生成", "Generate again")}</Button>
                </>}
              </div>
              <p className="text-[11.5px] text-mute">{tr("照片只发给图像模型做一次风格化，不写入公共台账；每次生成约 ¥0.30。", "The photo is sent once to the image model to stylize it and never written to the public ledger; each generation costs about ¥0.30.")}</p>
            </div>
          )}

          {note && <Notice tone={note.tone}>{note.text}</Notice>}
        </div>
      </div>
  );
}
