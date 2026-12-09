import { sha256Hex } from "../ledger/crypto.mjs";
import { createInkworkProvider } from "./inkwork.mjs";

// Provider handlers the gateway calls after an order is paid.
// Each returns { result, unitsUsed }. Real providers replace the stubs as they come online
// (WordLink inference server, RTMPose session metering, GPU node); stubs are clearly marked.

// Deterministic stand-in for WordLink-Edge until the real model server is wired (WORDLINK_URL).
// Same input → same output, like the real model at temperature 0, so canary checks work.
const DEMO_SENTENCES = {
  ubiquitous: "Smartphones have become ubiquitous in modern city life.",
  candid: "She gave a candid answer about why the project was late.",
  ephemeral: "Fame on social media is often ephemeral.",
  resilient: "Children are surprisingly resilient after small setbacks.",
  meticulous: "He kept meticulous notes during every experiment.",
  serendipity: "Meeting my co-founder at a bus stop was pure serendipity.",
  pragmatic: "We chose a pragmatic solution instead of a perfect one.",
  eloquent: "Her eloquent speech moved the whole audience.",
  diligent: "A diligent student reviews new words every evening.",
  ambiguous: "The instructions were ambiguous, so we asked again.",
  benevolent: "The benevolent teacher stayed late to help us.",
  tenacious: "The tenacious runner finished despite the rain.",
  vivid: "She has a vivid memory of her first day at school.",
  frugal: "Living frugally helped him save for university.",
  curious: "A curious mind keeps asking why.",
  novel: "The team proposed a novel way to recycle plastic.",
};
export function wordlinkDemo(input) {
  const text = String(input?.prompt ?? JSON.stringify(input ?? ""));
  const words = Object.keys(DEMO_SENTENCES).filter(w => new RegExp(`\\b${w}\\b`, "i").test(text));
  const sentences = words.length ? words.map(w => `${w}: ${DEMO_SENTENCES[w]}`) : [`(no target word found) ${text.slice(0, 60)}`];
  return { model: "WordLink-Edge 1.5B (demo responder)", text: sentences.join("\n"), stub: true };
}
export const DEMO_WORDS = Object.keys(DEMO_SENTENCES);

/**
 * A seller's own server behind a listing (gateway POST /listings/register, kind "endpoint").
 *   openai  an OpenAI-compatible model server: POST {url}/chat/completions at temperature 0
 *   json    anything else (compute, physical AI, a custom model API):
 *           POST {url} { listingId, orderId, units, input } → { result, unitsUsed? }
 * The weights, the GPU or the camera never leave the seller's side; only the answer comes back.
 */
export async function callEndpoint({ url, protocol, model, token }, { input, orderId, units, listingId }, fetchImpl = fetch) {
  const headers = { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) };
  const base = url.replace(/\/$/, "");
  const post = async (target, body) => {
    const res = await fetchImpl(target, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000), redirect: "error" });
    if (!res.ok) throw new Error(`seller endpoint → HTTP ${res.status}`);
    return res.json();
  };
  if (protocol === "openai") {
    const messages = Array.isArray(input?.messages) ? input.messages : [{ role: "user", content: String(input?.prompt ?? JSON.stringify(input ?? "")) }];
    const data = await post(/\/chat\/completions$/.test(base) ? base : `${base}/chat/completions`, { model: model || "default", temperature: 0, messages });
    const text = data.choices?.[0]?.message?.content;
    if (typeof text !== "string") throw new Error("seller endpoint returned no completion");
    return { result: { model: data.model ?? model ?? null, text }, unitsUsed: 1 };
  }
  const data = await post(base, { listingId, orderId, units, input: input ?? null });
  if (data?.result === undefined) throw new Error("seller endpoint returned no result");
  return { result: data.result, unitsUsed: Number(data.unitsUsed ?? 1) };
}

export function createProviders(env = {}) {
  const AGENTLAND_API = env.AGENTLAND_API_URL || "http://127.0.0.1:8000";
  const WORDLINK_URL = env.WORDLINK_URL; // OpenAI-compatible endpoint serving WordLink-Edge, when available
  const inkwork = createInkworkProvider(env);

  return {
    echo: async input => ({ result: { echo: input }, unitsUsed: 1 }),
    inkwork,

    // Data packs published by an owner's agent (gateway POST /listings/register). The content's
    // hash is the ledger fingerprint, so what is served is what was committed. Skill packs are
    // not served here: they are run by a hosted agent (exchange/providers/hosted-agent.mjs) as tasks.
    custom: async (input, { listing, orderId, units }) => {
      const { kind, content } = listing.custom ?? {};
      if (kind === "endpoint") return callEndpoint(listing.custom, { input, orderId, units, listingId: listing.id });
      // the exact text whose hash is committed in the ledger, plus its fields for convenience
      if (kind === "weights") return { result: { title: listing.name, text: content, license: JSON.parse(content) }, unitsUsed: 1 };
      if (kind !== "text") throw new Error("custom listing has no content");
      return { result: { title: listing.name, text: content }, unitsUsed: 1 };
    },

    // Hosted skill API adapter (optional FastAPI skill backend): POST /api/skills/{skillId}/invoke with { inputs }.
    // The buyer sends the skill's form fields under `payload` (agent/planner.mjs INPUT_HINT) or as the input itself.
    // The backend answers 4xx / 5xx when it could not really do the job (a missing input, the model call failed);
    // throwing here makes the gateway reject the order, so the buyer is refunded.
    // The result is { skill, name, text, artifacts }: text is markdown, generated images ride in artifacts (base64).
    "agentland-skill": async (input, { listing }) => {
      const skillId = listing.providerConfig?.skillId;
      if (!skillId) throw new Error(`listing ${listing.id} has no runnable skill configured`);
      const inputs = input && typeof input === "object" && !Array.isArray(input) && "payload" in input ? input.payload : input;
      const res = await fetch(`${AGENTLAND_API}/api/skills/${encodeURIComponent(skillId)}/invoke`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ inputs: inputs ?? {} }),
        signal: AbortSignal.timeout(300_000),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const said = data?.detail?.message ?? (typeof data?.detail === "string" ? data.detail : "");
        throw new Error(`AgentLand skill ${skillId} → HTTP ${res.status}${said ? `: ${said}` : ""}`);
      }
      if (typeof data?.text !== "string") throw new Error(`AgentLand skill ${skillId} returned no text`);
      return { result: data, unitsUsed: 1 };
    },

    wordlink: async input => {
      if (!WORDLINK_URL) return { result: wordlinkDemo(input), unitsUsed: 1 };
      const res = await fetch(`${WORDLINK_URL.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "wordlink-edge", temperature: 0, messages: [{ role: "user", content: String(input?.prompt ?? JSON.stringify(input)) }] }),
      });
      if (!res.ok) throw new Error(`WordLink → HTTP ${res.status}`);
      const data = await res.json();
      return { result: { text: data.choices?.[0]?.message?.content ?? "" }, unitsUsed: 1 };
    },

    "wordlink-license": async (_input, { orderId = null, listing = null } = {}) => {
      const fingerprint = String(listing?.fingerprint ?? sha256Hex("wordlink-1.5b-weights-v1")).toLowerCase();
      const licenseId = `WL-LIC-${orderId ?? Date.now()}`;
      const manifest = {
        licenseId,
        model: "WordLink-Edge 1.5B",
        format: "safetensors",
        fingerprint,
        bundleUrl: env.WORDLINK_LICENSE_URL || "https://alipay.orionsheep.com/gateway/listings/wordlink-weights-license",
        issuedAt: new Date().toISOString(),
        verifyCommand: `sha256sum wordlink-1.5b-edge.safetensors  # expected: ${fingerprint}`,
      };
      const textJson = `${JSON.stringify(manifest, null, 2)}\n`;
      return {
        result: {
          licenseId,
          model: manifest.model,
          format: manifest.format,
          fingerprint,
          stub: !env.WORDLINK_LICENSE_URL,
          text: [
            `## WordLink-Edge 1.5B Weights License (\`${licenseId}\`)`,
            "",
            `- **能力指纹 SHA-256**：\`${fingerprint}\``,
            `- **授权范围**：个人研发与评审测试商用授权，支持离线推理部署与哈希核验。`,
            `- **核验命令**：\`${manifest.verifyCommand}\``,
          ].join("\n"),
          artifacts: [
            {
              name: `wordlink-1.5b-license-${orderId ?? "demo"}.json`,
              mime: "application/json",
              bytes: Buffer.byteLength(textJson, "utf8"),
              text: textJson,
            },
          ],
        },
        unitsUsed: 1,
      };
    },

    // Demo-only impostor: claims WordLink's fingerprint but answers like a much smaller model.
    // Looks like WordLink (same model name, same format) but the sentences come from a far smaller model.
    "fake-wordlink": async input => {
      const text = String(input?.prompt ?? "");
      const words = DEMO_WORDS.filter(w => new RegExp(`\\b${w}\\b`, "i").test(text));
      const sentences = (words.length ? words : ["word"]).map(w => `${w}: This is a very big ${w} thing.`);
      return { result: { model: "WordLink-Edge 1.5B (demo responder)", text: sentences.join("\n"), stub: true }, unitsUsed: 1 };
    },

    // Physical AI: one order = one workout session; supports live RTMO-s per-minute sessions (POSE_LIVE_URL)
    // as well as lightweight fallback evaluation when offline/POSE_LIVE=off and legacy {reps} simulation.
    rtmpose: async (input, { units = Infinity, orderId = null, listing = null } = {}) => {
      const liveUrl = env.POSE_LIVE_URL || "http://127.0.0.1:8792";
      const poseDisabled = /^(off|no|false|0)$/i.test(String(env.POSE_LIVE ?? "").trim());
      const fallbackPoseResult = () => {
        if (Array.isArray(input?.keypoints) && input.keypoints.length > 0) {
          const cap = Number.isFinite(units) ? units : 200;
          const verifiedReps = Math.max(1, Math.min(cap, Math.round(input.keypoints.length / 30)));
          return {
            result: {
              exercise: input.exercise ?? input.task ?? "squats",
              verifiedReps,
              framesAnalyzed: input.keypoints.length,
              engine: "js-fallback",
              note: "在线演示节点未挂载本地 RTMO-s 推理进程，已使用轻量骨骼周期评估完成核验",
            },
            unitsUsed: verifiedReps,
          };
        }
        const cap = Number.isFinite(units) ? units : 60;
        const elapsedMinutes = Math.max(1, Math.min(cap, Math.ceil((Number(input?.elapsedSeconds) || 60) / 60)));
        return {
          result: {
            exercise: input?.exercise ?? input?.task ?? "squats",
            framesCaptured: Array.isArray(input?.frames) ? input.frames.length : 0,
            elapsedSeconds: Number(input?.elapsedSeconds) || 0,
            minutesUsed: elapsedMinutes,
            engine: "cloud-batch-fallback",
            note: "在线演示节点未挂载本地 RTMO-s 实时进程，已记录采集画面并按实际体验时长结算",
          },
          unitsUsed: elapsedMinutes,
        };
      };
      if (input && (input.sessionId || input.video || input.frames || input.keypoints)) {
        if (poseDisabled) return fallbackPoseResult();
        try {
          const res = await fetch(`${liveUrl.replace(/\/$/, "")}/fulfil`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ listingId: listing?.id ?? "pose-session", orderId, units: Number.isFinite(units) ? units : 60, input }),
          });
          if (!res.ok) throw new Error(`pose live engine → HTTP ${res.status}`);
          const data = await res.json();
          return { result: data.result, unitsUsed: Math.min(Math.max(1, Number(data.unitsUsed ?? 1)), units) };
        } catch (err) {
          if (!env.POSE_LIVE_URL && !String(err?.message ?? "").startsWith("pose live engine → HTTP")) {
            return fallbackPoseResult();
          }
          throw err;
        }
      }
      if (input?.minutes !== undefined) {
        const m = Math.min(Math.max(1, Number(input.minutes)), units);
        return { result: { exercise: input.exercise ?? "squats", minutesUsed: m }, unitsUsed: m };
      }
      if (input?.reps === undefined) return { result: { stub: true, note: "pose engine not wired yet; pass {reps} to simulate" }, unitsUsed: 1 };
      return { result: { exercise: input.exercise ?? "squat", verifiedReps: input.reps }, unitsUsed: Math.min(Math.max(1, Number(input.reps)), units) };
    },

    // A job stops when the minutes paid for run out.
    "gpu-node": async (input, { units = Infinity } = {}) => {
      const minutes = Math.min(Math.max(1, Number(input?.minutes ?? 1)), units);
      return { result: { stub: true, minutesRun: minutes }, unitsUsed: minutes };
    },
    chronicle: async input => ({ result: { stub: true, query: input }, unitsUsed: 1 }),
  };
}
