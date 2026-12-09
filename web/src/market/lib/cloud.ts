// The model cloud (cloud/ in the repository): a seller uploads a model file, the platform runs it for them.
// The gateway says where the cloud is (GET /health → cloud.url); the upload goes there directly, streamed, so a
// model of several GB never passes through this page's memory.
import { GATEWAY_URL } from "../../shell/lib/config";
import { tr } from "../../shell/lib/i18n";

export type CloudGguf = { format: "gguf"; architecture: string; name: string | null; sizeLabel: string | null; parameters: number; quantization: string | null; contextLength: number | null; license: string | null; chatTemplate: boolean };
export type CloudPackage = { name: string; nameEn: string; description: string | null; descriptionEn: string | null; task: string; metering: "call" | "verified-rep"; unit: string | null; unitEn: string | null; license: string | null; example: Record<string, unknown> | null; files: number; resources: { memoryMb: number; timeoutSeconds: number } };
export type CloudModel = { id: `0x${string}`; kind: "gguf" | "package"; engine: "llama" | "python"; fileName: string; bytes: number; uploadedAt: number; model?: CloudGguf; package?: CloudPackage; pinned: boolean; trialCallsLeft: number };
export type CloudDeployment = { state: "cold" | "starting" | "ready"; startMs?: number | null; lastError?: string | null; runtime?: string | null };
export type CloudTry = { output: any; unitsUsed: number; counted: number | null; coldStart: boolean; startMs: number | null; ms: number; trialCallsLeft: number };

let cached: Promise<string | null> | null = null;
/** Where this gateway's model cloud is, or null when it has none. */
export function cloudUrl(): Promise<string | null> {
  cached ??= fetch(`${GATEWAY_URL}/health`).then(r => r.json()).then(h => (h.cloud?.url ? String(h.cloud.url).replace(/\/$/, "") : null)).catch(() => { cached = null; return null; });
  return cached;
}

export const fmtBytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

/** Stream a model file to the cloud. Resolves to what the cloud made of it (the same bytes twice give the same model). */
export async function uploadModel(file: File, onProgress: (sent: number) => void): Promise<{ model: CloudModel; deployment: CloudDeployment }> {
  const base = await cloudUrl();
  if (!base) throw new Error(tr("这个网关没有推理云，不能托管模型", "This gateway has no model cloud, so it cannot host models"));
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${base}/models`);
    xhr.setRequestHeader("x-file-name", encodeURIComponent(file.name));
    xhr.upload.onprogress = e => onProgress(e.loaded);
    xhr.onerror = () => reject(new Error(tr(`${file.name} 没有传上去（网络中断）`, `${file.name} did not upload (network error)`)));
    xhr.onload = () => {
      let body: any = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if ((xhr.status === 200 || xhr.status === 201) && body.model) return resolve(body);
      const known: Record<number, string> = {
        413: tr("文件超过推理云的上限", "The file is larger than the model cloud accepts"),
        507: tr("推理云的磁盘空间不够放这个模型，请稍后再试", "The model cloud is short of disk space for this model; try again later"),
        429: tr("推理云正在接收别的上传，稍等再试", "The model cloud is receiving other uploads; try again in a moment"),
        422: tr("这不是推理云能运行的模型：", "This is not a model the cloud can run: "),
      };
      reject(new Error(`${known[xhr.status] ?? tr(`推理云返回 ${xhr.status}：`, `The model cloud returned ${xhr.status}: `)}${xhr.status === 422 || !known[xhr.status] ? body.message ?? body.error ?? "" : ""}`));
    };
    xhr.send(file);
  });
}

/** What the cloud says about a model, or null. */
export async function getCloudModel(id: string): Promise<{ model: CloudModel; deployment: CloudDeployment } | null> {
  const base = await cloudUrl();
  if (!base) return null;
  const res = await fetch(`${base}/models/${id}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(tr(`推理云返回 ${res.status}`, `The model cloud returned ${res.status}`));
  return res.json();
}

/** A free trial call, before the model is listed (a few per model). */
export async function tryCloudModel(id: string, input: unknown): Promise<CloudTry> {
  const base = await cloudUrl();
  if (!base) throw new Error(tr("这个网关没有推理云", "This gateway has no model cloud"));
  const res = await fetch(`${base}/models/${id}/try`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input }) });
  const body = await res.json().catch(() => ({}));
  if (res.status === 429 && body.error === "no_trials_left") throw new Error(tr("这个模型的免费试用次数用完了；上架后可以买一次来测", "The free trials for this model are used up; list it and buy a call to test it further"));
  if (!res.ok) throw new Error(body.message ?? body.error ?? tr(`推理云返回 ${res.status}`, `The model cloud returned ${res.status}`));
  return body;
}

/** A file as the base64 text a model package takes (`<base64 …>` fields in its example). */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(new Error(tr(`读不出 ${file.name}`, `Could not read ${file.name}`)));
    reader.readAsDataURL(file);
  });
}

/** The fields of a package's example input that are files (their value says "<base64 …>"). */
export const fileFields = (example: Record<string, unknown> | null | undefined) => Object.entries(example ?? {}).filter(([, v]) => typeof v === "string" && /^<base64/i.test(v)).map(([k, v]) => ({ key: k, hint: String(v).replace(/^<|>$/g, "") }));
/** The example without its file fields: what is left to type. */
export const plainExample = (example: Record<string, unknown> | null | undefined) => Object.fromEntries(Object.entries(example ?? {}).filter(([, v]) => !(typeof v === "string" && /^<base64/i.test(v))));

/** One line on what a hosted model is: "Qwen2.5 3B Instruct · 3B · Q4_K_M · 32K context". */
export function modelSummary(m: { kind?: string; name?: string | null; sizeLabel?: string | null; quantization?: string | null; contextLength?: number | null; task?: string; architecture?: string }) {
  if (m.kind === "package") return [m.name, m.task && tr(`任务：${m.task}`, `task: ${m.task}`)].filter(Boolean).join(" · ");
  return [m.name ?? m.architecture, m.sizeLabel, m.quantization, m.contextLength && tr(`上下文 ${Math.round(m.contextLength / 1024)}K`, `${Math.round(m.contextLength / 1024)}K context`)].filter(Boolean).join(" · ");
}
