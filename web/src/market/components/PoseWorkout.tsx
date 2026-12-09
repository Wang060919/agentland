// Live AI Pose Studio HUD + multi-mode workout console for RTMPose / Pose Coach listings:
//   1. Live camera coach (default) — 16:9 mirrored stage, 3-2-1 stand-back countdown, real-time 17-keypoint glowing
//      skeleton & joint-angle overlay from the local RTMO-s stream (127.0.0.1:8792), phase indicator, giant rep
//      scoreboard, optional Web Speech voice counting/coaching, and multi-exercise session accumulation (switch freely
//      between squats, push-ups, lunges, rows and curls within one session without paying per set!).
//   2. Upload workout video — MP4 / MOV / WebM inline preview.
//   3. Practice demo — animated 17-keypoint skeleton canvas + live session simulation when no webcam is attached.
import { useEffect, useMemo, useRef, useState } from "react";
import { IS_LOCAL } from "../../shell/lib/config";
import { getLang, tr } from "../../shell/lib/i18n";
import { Button, Notice, Seal, inputCls } from "../../shell/components/ui";
import { fileToBase64, fmtBytes } from "../lib/cloud";

export type PoseMode = "camera" | "video" | "sample";
export type PoseExercise = "squats" | "pushups" | "lunges" | "dumbbell_rows" | "bicep_curls" | "classify-baduanjin";

export type BreakdownItem = { exercise: string; label: string; labelEn: string; reps: number };

export type PoseForm = {
  mode: PoseMode;
  exercise: PoseExercise;
  sampleReps: number;
  /** Active or completed live pose session ID */
  sessionId: string | null;
  sessionActive: boolean;
  elapsedSeconds: number;
  totalReps: number;
  caloriesKcal: number;
  breakdown: BreakdownItem[];
  capturedFrames: string[];
  capturedFps: number;
};

export const freshPose = (): PoseForm => ({
  mode: "camera",
  exercise: "squats",
  sampleReps: 15,
  sessionId: null,
  sessionActive: false,
  elapsedSeconds: 0,
  totalReps: 0,
  caloriesKcal: 0,
  breakdown: [],
  capturedFrames: [],
  capturedFps: 5,
});

// IS_LOCAL identifies the ledger mode. Check the page host before defaulting to loopback.
const LOCAL_PAGE = typeof location !== "undefined" && ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
const POSE_LIVE_URL = (import.meta.env.VITE_POSE_LIVE_URL as string | undefined)?.trim() || (IS_LOCAL && LOCAL_PAGE ? "http://127.0.0.1:8792" : "");
const STREAM_INTERVAL_MS = 230;
const MAX_VIDEO_BYTES = 20_000_000;

const EXERCISES: { id: PoseExercise; zh: string; en: string; tip: string; tipEn: string }[] = [
  { id: "squats", zh: "深蹲", en: "Squats", tip: "全身入镜，脚尖与膝盖保持同向，蹲至大腿接近水平后站起。", tipEn: "Keep your whole body in frame, knees tracking your toes, and squat down before standing tall." },
  { id: "pushups", zh: "俯卧撑", en: "Push-ups", tip: "侧面入镜效果最好，肩、髋、踝保持一条直线。", tipEn: "A side angle works best; keep shoulders, hips and ankles in one straight line." },
  { id: "lunges", zh: "弓步蹲", en: "Lunges", tip: "前后腿都要拍到，上身保持挺直，下蹲后再回到站立。", tipEn: "Keep both legs in view and your torso upright as you step down and return." },
  { id: "dumbbell_rows", zh: "哑铃划船", en: "Dumbbell rows", tip: "躯干稳定不晃动，手肘贴近肋部向后拉起。", tipEn: "Keep your torso steady and pull your elbows back close to your ribs." },
  { id: "bicep_curls", zh: "二头弯举", en: "Bicep curls", tip: "固定上臂与手肘位置，完整屈肘再平稳放下。", tipEn: "Pin your elbows to your sides, curl all the way up, and lower smoothly." },
  { id: "classify-baduanjin", zh: "八段锦识别", en: "Baduanjin form", tip: "识别整段动作属于八段锦或五禽戏的哪一式。", tipEn: "Identifies which Baduanjin or Wuqinxi movement was performed." },
];

const PHASE_TEXT: Record<string, { zh: string; en: string }> = {
  ready: { zh: "准备就绪", en: "READY" },
  lowering: { zh: "⬇ 下放中", en: "⬇ LOWERING" },
  bottom: { zh: "✓ 底部到位", en: "✓ BOTTOM" },
  rising: { zh: "⬆ 发力起身", en: "⬆ RISING" },
  top: { zh: "✓ 顶峰收缩", en: "✓ TOP" },
  pulling: { zh: "⬆ 向后拉起", en: "⬆ PULLING" },
  curling: { zh: "⬆ 弯举上抬", en: "⬆ CURLING" },
};

const EDGES: [number, number][] = [
  [5, 6], [5, 7], [7, 9], [6, 8], [8, 10],
  [5, 11], [6, 12], [11, 12],
  [11, 13], [13, 15], [12, 14], [14, 16],
];

function fmtClock(sec: number) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

/** Synthesize crisp WebAudio feedback tones (zero external audio files). */
function playTone(kind: "tick" | "go" | "rep") {
  try {
    const Ctx = window.AudioContext || (window as any).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const notes = kind === "rep" ? [[660, 0, 0.09], [990, 0.09, 0.16]] : kind === "go" ? [[880, 0, 0.22]] : [[520, 0, 0.08]];
    for (const [freq, start, dur] of notes) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = "sine";
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.001, ctx.currentTime + start);
      g.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + start + dur);
      o.connect(g);
      g.connect(ctx.destination);
      o.start(ctx.currentTime + start);
      o.stop(ctx.currentTime + start + dur + 0.02);
    }
    setTimeout(() => ctx.close().catch(() => {}), 500);
  } catch { /* muted context */ }
}

function speakCoach(text: string, en: boolean) {
  try {
    if (!("speechSynthesis" in window) || !text) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = en ? "en-US" : "zh-CN";
    u.rate = 1.12;
    window.speechSynthesis.speak(u);
  } catch { /* speech unavailable */ }
}

/** Generate realistic COCO-17 [x, y] trajectories that satisfy live_coach.py's joint-angle phase transitions. */
export function poseSampleKeypoints(exercise: PoseExercise, reps = 10, framesPerRep = 30): number[][][] {
  const n = exercise === "classify-baduanjin" ? 2 : Math.max(1, Math.min(200, Math.round(reps)));
  const frames: number[][][] = [];
  const r1 = (v: number) => Math.round(v * 10) / 10;

  for (let r = 0; r < n; r++) {
    for (let i = 0; i < framesPerRep; i++) {
      const s = (1 - Math.cos((2 * Math.PI * i) / framesPerRep)) / 2;
      let k: [number, number][];

      if (exercise === "pushups") {
        const elbowAngle = 172 - 94 * s;
        const half = ((180 - elbowAngle) * Math.PI) / 360;
        const wristL: [number, number] = [210, 360], wristR: [number, number] = [226, 360];
        const arm = 52;
        const drop = 2 * arm * (1 - Math.cos(half));
        const shY = 256 + drop;
        const elbX = 210 - arm * Math.sin(half), elbY = 360 - arm * Math.cos(half);
        const hipY = shY + 38, ankY = hipY + 38;
        k = [
          [165, shY - 12], [162, shY - 16], [168, shY - 16], [172, shY - 12], [176, shY - 12],
          [206, shY], [222, shY],
          [elbX, elbY], [elbX + 16, elbY],
          wristL, wristR,
          [320, hipY], [332, hipY],
          [420, (hipY + ankY) / 2], [430, (hipY + ankY) / 2],
          [520, ankY], [530, ankY],
        ];
      } else if (exercise === "bicep_curls" || exercise === "dumbbell_rows") {
        const elbowAngle = 172 - 100 * s;
        const rad = (elbowAngle * Math.PI) / 180;
        const shL: [number, number] = [286, 210], shR: [number, number] = [354, 210];
        const elbL: [number, number] = [282, 282], elbR: [number, number] = [358, 282];
        const fore = 66;
        const wL: [number, number] = [elbL[0] - fore * Math.sin(rad) * 0.25, elbL[1] - fore * Math.cos(rad)];
        const wR: [number, number] = [elbR[0] + fore * Math.sin(rad) * 0.25, elbR[1] - fore * Math.cos(rad)];
        k = [
          [320, 150], [312, 144], [328, 144], [304, 150], [336, 150],
          shL, shR, elbL, elbR, wL, wR,
          [296, 336], [344, 336],
          [294, 428], [346, 428],
          [294, 520], [346, 520],
        ];
      } else if (exercise === "lunges") {
        const angle = 174 - 82 * s;
        const bend = ((180 - angle) * Math.PI) / 180;
        const frontAnkle: [number, number] = [250, 500], backAnkle: [number, number] = [400, 500];
        const shank = 95, thigh = 95;
        const fKnee: [number, number] = [frontAnkle[0] + 6, frontAnkle[1] - shank * Math.cos(bend / 2)];
        const fHip: [number, number] = [fKnee[0] + thigh * Math.sin(bend / 2), fKnee[1] - thigh * Math.cos(bend / 2)];
        const bHip: [number, number] = [fHip[0] + 44, fHip[1]];
        const bKnee: [number, number] = [(bHip[0] + backAnkle[0]) / 2, fKnee[1] + 24 * s];
        const midX = (fHip[0] + bHip[0]) / 2, hipY = fHip[1];
        k = [
          [midX, hipY - 190], [midX - 6, hipY - 196], [midX + 6, hipY - 196], [midX - 12, hipY - 190], [midX + 12, hipY - 190],
          [midX - 20, hipY - 148], [midX + 20, hipY - 148],
          [midX - 28, hipY - 92], [midX + 28, hipY - 92],
          [midX - 24, hipY - 44], [midX + 24, hipY - 44],
          fHip, bHip, fKnee, bKnee, frontAnkle, backAnkle,
        ];
      } else if (exercise === "classify-baduanjin") {
        const lift = s;
        k = [
          [320, 155], [313, 149], [327, 149], [305, 155], [335, 155],
          [286, 205], [354, 205],
          [270 - 10 * lift, 265 - 105 * lift], [370 + 10 * lift, 265 - 105 * lift],
          [285 + 15 * lift, 320 - 215 * lift], [355 - 15 * lift, 320 - 215 * lift],
          [296, 335], [344, 335],
          [294, 425], [346, 425],
          [292, 515], [348, 515],
        ];
      } else {
        const angle = 175 - 85 * s;
        const bend = ((180 - angle) * Math.PI) / 180;
        const leg = (dx: number) => {
          const ankle: [number, number] = [320 + dx, 500], shank = 100, thigh = 100;
          const knee: [number, number] = [ankle[0] + shank * Math.sin(bend / 2), ankle[1] - shank * Math.cos(bend / 2)];
          const hip: [number, number] = [knee[0] - thigh * Math.sin(bend / 2), knee[1] - thigh * Math.cos(bend / 2)];
          return { ankle, knee, hip };
        };
        const L = leg(-26), R = leg(26);
        const y = (L.hip[1] + R.hip[1]) / 2;
        k = [
          [320, y - 195], [314, y - 201], [326, y - 201], [306, y - 195], [334, y - 195],
          [290, y - 152], [350, y - 152],
          [278, y - 98], [362, y - 98],
          [284, y - 52 - 36 * s], [356, y - 52 - 36 * s],
          L.hip, R.hip, L.knee, R.knee, L.ankle, R.ankle,
        ];
      }
      frames.push(k.map(([px, py]) => [r1(px), r1(py)]));
    }
  }
  return frames;
}

/** Animated preview of the generated COCO-17 skeleton sequence. */
function SkeletonPreview({ exercise, reps }: { exercise: PoseExercise; reps: number }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const seq = useMemo(() => poseSampleKeypoints(exercise, Math.min(reps, 25), 30), [exercise, reps]);

  useEffect(() => {
    let raf = 0;
    const started = performance.now();
    const draw = (now: number) => {
      const c = canvasRef.current, ctx = c?.getContext("2d");
      if (c && ctx && seq.length > 0) {
        const idx = Math.floor((Math.max(0, now - started) / 1000) * 20) % seq.length;
        const pts = seq[idx];
        const done = Math.min(reps, Math.floor(idx / 30) + 1);
        ctx.fillStyle = "#161410";
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.strokeStyle = "rgba(250,246,239,0.14)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(24, 212);
        ctx.lineTo(c.width - 24, 212);
        ctx.stroke();

        const sx = (x: number) => (x / 640) * c.width;
        const sy = (y: number) => (y / 560) * c.height;

        ctx.strokeStyle = "#4fb98f";
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(sx(pts[0][0]), sy(pts[0][1]), 11, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = "#5ad2a0";
        ctx.lineWidth = 3.5;
        ctx.lineCap = "round";
        for (const [a, b] of EDGES) {
          ctx.beginPath();
          ctx.moveTo(sx(pts[a][0]), sy(pts[a][1]));
          ctx.lineTo(sx(pts[b][0]), sy(pts[b][1]));
          ctx.stroke();
        }
        ctx.fillStyle = "#faf6ef";
        for (let j = 5; j < 17; j++) {
          ctx.beginPath();
          ctx.arc(sx(pts[j][0]), sy(pts[j][1]), 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
        if (exercise !== "classify-baduanjin") {
          ctx.fillStyle = "rgba(250,246,239,0.9)";
          ctx.font = "bold 13px ui-monospace, SFMono-Regular, Menlo, monospace";
          ctx.fillText(`#${done} / ${reps}`, 14, 24);
        }
      }
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [seq, exercise, reps]);

  return <canvas ref={canvasRef} width={420} height={236} aria-label={tr("模拟动作骨骼预览", "Simulated pose skeleton preview")} className="mx-auto block h-52 w-full rounded-lg border border-line bg-[#161410] object-contain" />;
}

/** Build the JSON payload sent to the gateway / cloud when settling the workout. */
export async function poseWorkoutInput(form: PoseForm, videoFile: File | null, opts: { perMinute?: boolean } = {}): Promise<Record<string, unknown>> {
  const baduanjin = form.exercise === "classify-baduanjin";
  const head = baduanjin ? { task: "classify-baduanjin" } : { exercise: form.exercise };

  if (form.mode === "camera") {
    if (opts.perMinute && form.sessionId) {
      return { ...head, sessionId: form.sessionId, elapsedSeconds: Math.max(1, form.elapsedSeconds) };
    }
    if (form.capturedFrames.length >= 4) {
      return { ...head, frames: form.capturedFrames, fps: form.capturedFps, elapsedSeconds: Math.max(1, form.elapsedSeconds) };
    }
    throw new Error(tr("请先通过摄像头采集训练画面，或切换到「上传视频」「模拟体验」。", "Capture your workout with the camera first, or switch to Upload video or Practice demo."));
  }

  if (form.mode === "video") {
    if (!videoFile) {
      throw new Error(tr("请先选择一个运动视频文件（MP4 / MOV / WebM），或切换到「实时跟练」「模拟体验」", "Choose a workout video file (MP4 / MOV / WebM) first, or switch to Live camera or Practice demo"));
    }
    if (videoFile.size > MAX_VIDEO_BYTES) {
      throw new Error(tr("视频文件不能超过 20 MB，请换一段更短的视频", "The video file must be 20 MB or smaller; pick a shorter clip"));
    }
    return { ...head, video: await fileToBase64(videoFile) };
  }

  const reps = Math.max(1, Math.min(200, Math.round(form.sampleReps || 15)));
  return { ...head, keypoints: poseSampleKeypoints(form.exercise, reps, 30), fps: 15 };
}

type LiveOverlay = {
  personDetected: boolean;
  keypoints: number[][] | null;
  frameSize: [number, number];
  joint: { index: number; angle: number } | null;
  phase: string;
  exerciseReps: number;
  statusColor: string;
  cue: { code: string; zh: string; en: string };
  ms: number;
};

/** Draw mirrored COCO-17 skeleton, corner framing guides, and joint angle badge over the mirrored webcam video. */
function drawHudOverlay(canvas: HTMLCanvasElement, video: HTMLVideoElement, overlay: LiveOverlay | null) {
  const rect = video.getBoundingClientRect();
  const w = Math.max(320, Math.round(rect.width)), h = Math.max(200, Math.round(rect.height));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, w, h);

  const vw = video.videoWidth || overlay?.frameSize?.[0] || 640;
  const vh = video.videoHeight || overlay?.frameSize?.[1] || 480;
  // object-contain letterbox mapping
  const scale = Math.min(w / vw, h / vh);
  const dw = vw * scale, dh = vh * scale;
  const ox = (w - dw) / 2, oy = (h - dh) / 2;

  // Framing corner brackets when person is not yet in frame
  if (!overlay?.personDetected || !overlay.keypoints) {
    ctx.strokeStyle = "rgba(250, 246, 239, 0.42)";
    ctx.lineWidth = 2.5;
    const padX = ox + dw * 0.16, padY = oy + dh * 0.1, bw = dw * 0.68, bh = dh * 0.8, L = 22;
    for (const [cx, cy, dx, dy] of [
      [padX, padY, 1, 1], [padX + bw, padY, -1, 1],
      [padX, padY + bh, 1, -1], [padX + bw, padY + bh, -1, -1],
    ]) {
      ctx.beginPath();
      ctx.moveTo(cx + dx * L, cy);
      ctx.lineTo(cx, cy);
      ctx.lineTo(cx, cy + dy * L);
      ctx.stroke();
    }
    return;
  }

  const fw = overlay.frameSize[0] || vw, fh = overlay.frameSize[1] || vh;
  // Video is CSS-mirrored (-scale-x-100), so mirror X in canvas space to align 1:1 with the person's body!
  const mx = (x: number) => ox + dw * (1 - x / fw);
  const my = (y: number) => oy + dh * (y / fh);
  const pts = overlay.keypoints;
  const good = overlay.statusColor === "good";
  const mainColor = good ? "#4fb98f" : "#f59e0b";

  ctx.save();
  ctx.shadowColor = mainColor;
  ctx.shadowBlur = 10;
  ctx.strokeStyle = mainColor;
  ctx.lineWidth = 3.5;
  ctx.lineCap = "round";

  // Head circle
  if (pts[0]) {
    ctx.beginPath();
    ctx.arc(mx(pts[0][0]), my(pts[0][1]), Math.max(10, dw * 0.026), 0, Math.PI * 2);
    ctx.stroke();
  }

  for (const [a, b] of EDGES) {
    if (!pts[a] || !pts[b]) continue;
    ctx.beginPath();
    ctx.moveTo(mx(pts[a][0]), my(pts[a][1]));
    ctx.lineTo(mx(pts[b][0]), my(pts[b][1]));
    ctx.stroke();
  }
  ctx.restore();

  // Crisp joint dots
  for (let j = 5; j < Math.min(17, pts.length); j++) {
    if (!pts[j]) continue;
    ctx.beginPath();
    ctx.arc(mx(pts[j][0]), my(pts[j][1]), 4.5, 0, Math.PI * 2);
    ctx.fillStyle = "#faf6ef";
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "#161410";
    ctx.stroke();
  }

  // Primary joint angle pill (knee° or elbow°)
  if (overlay.joint && pts[overlay.joint.index]) {
    const jp = pts[overlay.joint.index];
    const jx = mx(jp[0]) + 12, jy = my(jp[1]) - 8;
    const text = `${overlay.joint.angle}°`;
    ctx.font = "bold 12px ui-monospace, SFMono-Regular, Menlo, monospace";
    const tw = ctx.measureText(text).width + 12;
    ctx.fillStyle = "rgba(22, 20, 16, 0.85)";
    ctx.beginPath();
    ctx.roundRect(jx, jy - 15, tw, 22, 6);
    ctx.fill();
    ctx.strokeStyle = mainColor;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.fillStyle = "#faf6ef";
    ctx.fillText(text, jx + 6, jy);
  }
}

export function PoseWorkout({
  form,
  onForm,
  videoFile,
  onVideoFile,
  perMinute = false,
}: {
  form: PoseForm;
  onForm: (patch: Partial<PoseForm>) => void;
  videoFile: File | null;
  onVideoFile: (file: File | null) => void;
  perMinute?: boolean;
}) {
  const en = getLang() === "en";
  const filePicker = useRef<HTMLInputElement>(null);
  const videoPreviewUrl = useMemo(() => (videoFile ? URL.createObjectURL(videoFile) : null), [videoFile]);
  useEffect(() => () => { if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl); }, [videoPreviewUrl]);

  const camVideoRef = useRef<HTMLVideoElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const grabCanvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const loopTimerRef = useRef<number | null>(null);
  const clockTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const framesBufRef = useRef<string[]>(form.capturedFrames);
  const exerciseRef = useRef<PoseExercise>(form.exercise);
  exerciseRef.current = form.exercise;
  const sessionIdRef = useRef<string | null>(form.sessionId);
  sessionIdRef.current = form.sessionId;
  const voiceOnRef = useRef(true);
  const lastCueSpokenAtRef = useRef(0);

  const [camLive, setCamLive] = useState(false);
  const [training, setTraining] = useState(false);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [voiceOn, setVoiceOn] = useState(true);
  voiceOnRef.current = voiceOn;
  const [repBump, setRepBump] = useState(false);
  const [overlay, setOverlay] = useState<LiveOverlay | null>(null);
  const [camError, setCamError] = useState<string | null>(null);
  const [liveClock, setLiveClock] = useState(form.elapsedSeconds);

  const stopLoops = () => {
    if (loopTimerRef.current !== null) { window.clearInterval(loopTimerRef.current); loopTimerRef.current = null; }
    if (clockTimerRef.current !== null) { window.clearInterval(clockTimerRef.current); clockTimerRef.current = null; }
  };

  const closeCamera = () => {
    stopLoops();
    if (streamRef.current) { streamRef.current.getTracks().forEach(t => t.stop()); streamRef.current = null; }
    setCountdown(null);
    setTraining(false);
    setCamLive(false);
    onForm({ sessionActive: false });
  };

  useEffect(() => () => closeCamera(), []);

  async function ensureLiveSession(ex: PoseExercise): Promise<string | null> {
    if (!POSE_LIVE_URL) return null;
    if (sessionIdRef.current) return sessionIdRef.current;
    try {
      const res = await fetch(`${POSE_LIVE_URL}/session/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ exercise: ex }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      sessionIdRef.current = data.sessionId;
      onForm({ sessionId: data.sessionId });
      return data.sessionId;
    } catch {
      return null;
    }
  }

  function beginStreamingLoop() {
    stopLoops();
    setTraining(true);
    const baseElapsed = form.elapsedSeconds;
    const tStart = performance.now();
    onForm({ sessionActive: true });

    clockTimerRef.current = window.setInterval(() => {
      const sec = Math.round((baseElapsed + (performance.now() - tStart) / 1000) * 10) / 10;
      setLiveClock(sec);
    }, 250);

    loopTimerRef.current = window.setInterval(async () => {
      if (inFlightRef.current) return;
      const v = camVideoRef.current, grab = grabCanvasRef.current;
      if (!v || !grab || v.readyState < 2) return;
      const vw = v.videoWidth || 640, vh = v.videoHeight || 480;
      const scale = Math.min(1, 480 / Math.max(vw, vh));
      grab.width = Math.max(64, Math.round(vw * scale));
      grab.height = Math.max(64, Math.round(vh * scale));
      const gctx = grab.getContext("2d");
      if (!gctx) return;
      gctx.drawImage(v, 0, 0, grab.width, grab.height);
      const b64 = grab.toDataURL("image/jpeg", 0.72).replace(/^data:[^,]*,/, "");

      // Keep rolling buffer (up to 300 frames) for cloud-package listings too
      if (framesBufRef.current.length < 300) framesBufRef.current.push(b64);
      const capture = {
        elapsedSeconds: Math.round((baseElapsed + (performance.now() - tStart) / 1000) * 10) / 10,
        capturedFrames: [...framesBufRef.current],
        capturedFps: Math.round(1000 / STREAM_INTERVAL_MS),
      };
      if (!POSE_LIVE_URL) {
        onForm(capture);
        return;
      }

      inFlightRef.current = true;
      try {
        const ex = exerciseRef.current === "classify-baduanjin" ? "squats" : exerciseRef.current;
        const sid = await ensureLiveSession(ex);
        if (!sid) {
          onForm(capture);
          return;
        }
        const res = await fetch(`${POSE_LIVE_URL}/session/frame`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: sid, exercise: ex, frame: b64 }),
        });
        if (res.ok) {
          const data = await res.json();
          const nextOverlay: LiveOverlay = {
            personDetected: !!data.personDetected,
            keypoints: data.keypoints ?? null,
            frameSize: data.frameSize ?? [grab.width, grab.height],
            joint: data.joint ?? null,
            phase: data.phase ?? "ready",
            exerciseReps: Number(data.exerciseReps ?? 0),
            statusColor: data.statusColor ?? "good",
            cue: data.cue ?? { code: "good_rep", zh: "", en: "" },
            ms: Number(data.ms ?? 0),
          };
          setOverlay(nextOverlay);
          if (overlayCanvasRef.current && camVideoRef.current) {
            drawHudOverlay(overlayCanvasRef.current, camVideoRef.current, nextOverlay);
          }
          if (data.repJustCounted) {
            playTone("rep");
            setRepBump(true);
            setTimeout(() => setRepBump(false), 260);
            if (voiceOnRef.current) speakCoach(String(data.exerciseReps), getLang() === "en");
          } else if (voiceOnRef.current && data.statusColor !== "good" && data.personDetected && Date.now() - lastCueSpokenAtRef.current > 6500) {
            lastCueSpokenAtRef.current = Date.now();
            speakCoach(getLang() === "en" ? nextOverlay.cue.en : nextOverlay.cue.zh, getLang() === "en");
          }
          onForm({
            ...capture,
            sessionId: data.sessionId ?? sid,
            elapsedSeconds: Math.max(data.elapsedSeconds ?? 1, capture.elapsedSeconds),
            totalReps: Number(data.totalReps ?? 0),
            caloriesKcal: Number(data.caloriesKcal ?? 0),
            breakdown: Array.isArray(data.breakdown) ? data.breakdown : [],
          });
        } else {
          onForm(capture);
        }
      } catch {
        // Offline fallback: still keep captured frames for cloud batch inference
        onForm(capture);
      } finally {
        inFlightRef.current = false;
      }
    }, STREAM_INTERVAL_MS);
  }

  function startWithCountdown(skipCountdown = false) {
    if (skipCountdown) {
      playTone("go");
      beginStreamingLoop();
      return;
    }
    setCountdown(3);
    playTone("tick");
    let left = 3;
    const iv = window.setInterval(() => {
      left -= 1;
      if (left > 0) {
        setCountdown(left);
        playTone("tick");
      } else {
        window.clearInterval(iv);
        setCountdown(null);
        playTone("go");
        beginStreamingLoop();
      }
    }, 850);
  }

  function pauseTraining() {
    stopLoops();
    setTraining(false);
    onForm({ sessionActive: false, elapsedSeconds: Math.max(1, liveClock), capturedFrames: [...framesBufRef.current] });
  }

  function resetWorkout() {
    stopLoops();
    framesBufRef.current = [];
    sessionIdRef.current = null;
    setTraining(false);
    setOverlay(null);
    setLiveClock(0);
    if (overlayCanvasRef.current) {
      const ctx = overlayCanvasRef.current.getContext("2d");
      ctx?.clearRect(0, 0, overlayCanvasRef.current.width, overlayCanvasRef.current.height);
    }
    onForm({
      sessionId: null,
      sessionActive: false,
      elapsedSeconds: 0,
      totalReps: 0,
      caloriesKcal: 0,
      breakdown: [],
      capturedFrames: [],
    });
  }

  async function openCameraAndStart() {
    setCamError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamError(tr("当前浏览器环境不支持摄像头，已为你保留右侧「上传视频」和「模拟体验」模式", "Camera access is not available in this browser; use Upload video or Practice demo instead"));
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 960 }, height: { ideal: 540 }, facingMode: "user" },
        audio: false,
      });
      streamRef.current = stream;
      setCamLive(true);
      await ensureLiveSession(form.exercise === "classify-baduanjin" ? "squats" : form.exercise);
      requestAnimationFrame(() => {
        if (camVideoRef.current) {
          camVideoRef.current.srcObject = stream;
          camVideoRef.current.play().catch(() => {});
        }
        startWithCountdown(false);
      });
    } catch {
      setCamError(tr("未能获取摄像头权限（或设备未连接摄像头），可点右上角切换到「模拟体验」或「上传视频」", "Camera permission denied or no webcam found; switch to Practice demo or Upload video at the top right"));
    }
  }

  const currentEx = EXERCISES.find(e => e.id === form.exercise) ?? EXERCISES[0];
  const phaseInfo = PHASE_TEXT[overlay?.phase ?? "ready"] ?? PHASE_TEXT.ready;
  const billedMins = Math.max(1, Math.ceil((liveClock || form.elapsedSeconds || 1) / 60));

  const modeBtn = (id: PoseMode, label: string) => (
    <button
      key={id}
      type="button"
      role="tab"
      aria-selected={form.mode === id}
      onClick={() => { if (id !== "camera" && training) pauseTraining(); onForm({ mode: id }); }}
      className={`rounded-md px-2.5 py-1 text-[12px] font-semibold transition-colors ${form.mode === id ? "bg-ink text-card" : "text-ink-2 hover:bg-paper"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-3">
      {/* Top header: exercise pills + compact mode switcher */}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12.5px] font-semibold text-ink-2">
            {perMinute
              ? tr("选择当前动作（训练中可随时切换，不额外收费）", "Choose exercise (switch anytime mid-workout at no extra cost)")
              : tr("选择训练动作", "Choose exercise")}
          </span>
          <div role="tablist" className="inline-flex rounded-lg border border-line bg-card p-0.5">
            {modeBtn("camera", POSE_LIVE_URL ? tr("实时跟练", "Live camera") : tr("摄像头录制", "Camera capture"))}
            {modeBtn("video", tr("上传视频", "Upload video"))}
            {modeBtn("sample", tr("模拟体验", "Practice demo"))}
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {EXERCISES.map(ex => {
            const countInSession = form.breakdown.find(b => b.exercise === ex.id)?.reps ?? 0;
            return (
              <button
                key={ex.id}
                type="button"
                aria-pressed={form.exercise === ex.id}
                onClick={() => onForm({ exercise: ex.id })}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12.5px] transition-colors ${form.exercise === ex.id ? "border-ink bg-ink font-semibold text-card" : "border-line bg-paper text-ink-2 hover:border-ink"}`}
              >
                <span>{en ? ex.en : ex.zh}</span>
                {countInSession > 0 && (
                  <span className={`num rounded-full px-1.5 text-[11px] ${form.exercise === ex.id ? "bg-card/20 text-card" : "bg-ok/15 font-semibold text-ok"}`}>
                    ×{countInSession}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        <p className="text-[11.5px] leading-snug text-mute">{en ? currentEx.tipEn : currentEx.tip}</p>
      </div>

      {/* Mode 1: Real-time AI Camera HUD */}
      {form.mode === "camera" && (
        <div className="space-y-2.5">
          <div className={`relative overflow-hidden rounded-xl border-2 border-ink bg-[#161410] text-cream shadow-sm transition-all ${expanded ? "h-[430px]" : "aspect-video min-h-[250px] max-h-[340px] w-full"}`}>
            <video
              ref={camVideoRef}
              playsInline
              muted
              className={`size-full object-contain -scale-x-100 ${camLive ? "block" : "hidden"}`}
            />
            <canvas
              ref={overlayCanvasRef}
              className={`pointer-events-none absolute inset-0 size-full ${camLive ? "block" : "hidden"}`}
            />
            <canvas ref={grabCanvasRef} className="hidden" />

            {/* Pre-camera launch stage */}
            {!camLive && (
              <div className="flex size-full flex-col items-center justify-center gap-3 px-5 text-center">
                <div className="rounded-full border border-cream/20 bg-cream/10 px-3 py-0.5 text-[11px] font-semibold tracking-wide text-[#5ad2a0]">
                  {!POSE_LIVE_URL ? tr("云端批量分析", "Cloud batch analysis") : perMinute
                    ? tr("RTMO-s 实时私教 · 按分钟畅练，深蹲做几百个都不加钱", "RTMO-s Live Coach · Unlimited reps, billed only by minutes used")
                    : tr("RTMO-s 实时骨骼追踪 · 17 身体关键点 + 动作纠错", "RTMO-s Live Skeleton · 17 keypoints + real-time form cues")}
                </div>
                <div className="max-w-md text-[15px] font-bold leading-snug">
                  {POSE_LIVE_URL
                    ? tr("开启摄像头，画面实时绘出骨骼角度并自动报数", "Turn on your camera for live skeleton angles & automatic rep counting")
                    : tr("录制训练动作，提交后查看分析结果", "Capture your workout and submit it for analysis")}
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button tone="seal" onClick={openCameraAndStart}>{POSE_LIVE_URL ? tr("开启摄像头开始跟练", "Start live camera workout") : tr("开启摄像头录制", "Start camera capture")}</Button>
                  <button
                    type="button"
                    onClick={() => onForm({ mode: "sample" })}
                    className="rounded-md border border-cream/25 bg-cream/10 px-3 py-1.5 text-[12.5px] font-semibold text-cream hover:bg-cream/20"
                  >
                    {tr("无摄像头？用模拟体验", "No camera? Try practice demo")}
                  </button>
                </div>
              </div>
            )}

            {/* 3-2-1 stand-back countdown overlay */}
            {camLive && countdown !== null && (
              <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#161410]/70 backdrop-blur-[2px]">
                <div className="num text-[72px] font-black leading-none text-[#5ad2a0]">{countdown}</div>
                <div className="mt-2 text-[13.5px] font-semibold">{tr("请退后一步站到画面中央，全身入镜", "Step back into the centre so your full body is visible")}</div>
                <button type="button" onClick={() => startWithCountdown(true)} className="mt-3 text-[12px] text-cream/75 underline underline-offset-2 hover:text-cream">
                  {tr("已站好，立即开始", "Ready now, skip countdown")}
                </button>
              </div>
            )}

            {/* Live HUD Top Bar */}
            {camLive && (
              <div className="absolute inset-x-2.5 top-2.5 flex flex-wrap items-start justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-[#161410]/85 px-2.5 py-1 text-[12px] font-semibold backdrop-blur-sm">
                    <span className={`size-2 rounded-full ${training ? "animate-pulse bg-[#4fb98f]" : "bg-amber-400"}`} />
                    {en ? currentEx.en : currentEx.zh}
                  </span>
                  {POSE_LIVE_URL && <span className={`rounded-full px-2.5 py-1 text-[11.5px] font-bold backdrop-blur-sm ${overlay?.phase === "bottom" || overlay?.phase === "top" ? "bg-[#4fb98f] text-[#161410]" : "bg-[#161410]/80 text-cream"}`}>
                    {en ? phaseInfo.en : phaseInfo.zh}
                  </span>}
                  <span className="num rounded-full bg-[#161410]/80 px-2.5 py-1 text-[12px] font-semibold text-cream/90 backdrop-blur-sm">
                    ⏱ {fmtClock(liveClock)}
                  </span>
                </div>

                {/* Giant Rep Counter + Utility Controls */}
                <div className="flex items-start gap-2">
                  <div className="flex gap-1">
                    {POSE_LIVE_URL && <button
                      type="button"
                      onClick={() => setVoiceOn(v => !v)}
                      title={tr("真人语音报数与动作纠错", "Voice rep counting & form coaching")}
                      className={`rounded-lg px-2 py-1 text-[11.5px] font-semibold backdrop-blur-sm ${voiceOn ? "bg-[#4fb98f]/25 text-[#5ad2a0]" : "bg-[#161410]/75 text-cream/60"}`}
                    >
                      {voiceOn ? tr("语音开", "Voice on") : tr("静音", "Muted")}
                    </button>}
                    <button
                      type="button"
                      onClick={() => setExpanded(x => !x)}
                      className="rounded-lg bg-[#161410]/75 px-2 py-1 text-[11.5px] font-semibold text-cream/85 backdrop-blur-sm hover:bg-[#161410]"
                    >
                      {expanded ? tr("收起", "Compact") : tr("大屏", "Expand")}
                    </button>
                  </div>
                  {POSE_LIVE_URL && <div className={`min-w-[78px] rounded-xl border border-cream/15 bg-[#161410]/85 px-3 py-1.5 text-right backdrop-blur-sm transition-transform ${repBump ? "scale-110 border-[#5ad2a0]" : ""}`}>
                    <div className="num text-[30px] font-black leading-none text-[#5ad2a0]">{overlay?.exerciseReps ?? 0}</div>
                    <div className="mt-0.5 text-[10.5px] text-cream/65">{tr("当前动作次数", "Current reps")}</div>
                  </div>}
                </div>
              </div>
            )}

            {/* Live HUD Bottom Coaching Cue Bar */}
            {POSE_LIVE_URL && camLive && countdown === null && (
              <div className="absolute inset-x-2.5 bottom-2.5 flex items-center justify-between gap-2 rounded-lg bg-[#161410]/85 px-3 py-1.5 text-[12.5px] backdrop-blur-sm">
                <span className={`font-medium ${overlay && !overlay.personDetected ? "text-amber-300" : overlay?.statusColor === "good" ? "text-[#5ad2a0]" : "text-amber-300"}`}>
                  {overlay
                    ? (en ? overlay.cue.en : overlay.cue.zh)
                    : tr("正在连接 RTMO-s 姿态引擎…", "Connecting to RTMO-s pose engine…")}
                </span>
                {overlay && (
                  <span className="num shrink-0 text-[11px] text-cream/55">
                    {tr(`延迟 ${overlay.ms} ms`, `${overlay.ms} ms`)}
                  </span>
                )}
              </div>
            )}
          </div>

          {camError && <Notice tone="error">{camError}</Notice>}
          {!POSE_LIVE_URL && <Notice>{tr(
            "实时动作反馈需要本地姿态服务（localhost 或通过 VITE_POSE_LIVE_URL 配置）。远程模式会先在浏览器中采集画面，提交后进行云端批量分析。",
            "Live feedback requires a local pose service (localhost or an endpoint set in VITE_POSE_LIVE_URL). Remote camera mode captures frames in your browser and sends them for cloud batch analysis on submission.",
          )}</Notice>}

          {/* Session Controls & Accumulated Workout Ledger */}
          {(camLive || form.elapsedSeconds > 0) && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-paper px-3 py-2 text-[12px]">
              <div className="flex flex-wrap items-center gap-2">
                {camLive && (
                  training ? (
                    <Button tone="ghost" onClick={pauseTraining}>{tr("暂停跟练", "Pause")}</Button>
                  ) : (
                    <Button tone="seal" onClick={() => startWithCountdown(true)}>{tr("继续跟练", "Resume")}</Button>
                  )
                )}
                {camLive && <Button tone="ghost" onClick={closeCamera}>{tr("收起镜头", "Close camera")}</Button>}
                {!camLive && form.elapsedSeconds > 0 && <Button tone="ghost" onClick={openCameraAndStart}>{tr("重新开镜接着练", "Reopen camera")}</Button>}
                {form.elapsedSeconds > 0 && !training && <button type="button" onClick={resetWorkout} className="text-mute underline underline-offset-2 hover:text-seal-deep">{tr("清空重练", "Reset")}</button>}
              </div>
              <div className="flex flex-wrap items-center gap-2 text-ink-2">
                <Seal tone="ok">
                  {POSE_LIVE_URL ? tr(
                    `已练 ${fmtClock(liveClock || form.elapsedSeconds)} · 累计 ${form.totalReps} 次 · 约 ${form.caloriesKcal} kcal`,
                    `${fmtClock(liveClock || form.elapsedSeconds)} trained · ${form.totalReps} reps · ~${form.caloriesKcal} kcal`,
                  ) : tr(`已录制 ${fmtClock(liveClock || form.elapsedSeconds)}`, `${fmtClock(liveClock || form.elapsedSeconds)} captured`)}
                </Seal>
                {perMinute && (
                  <span className="num text-[11.5px] text-mute">
                    {tr(`当前仅计 ${billedMins} 分钟`, `Bills ${billedMins} min so far`)}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Mode 2: Upload Workout Video */}
      {form.mode === "video" && (
        <div className="space-y-2.5 rounded-lg border border-line bg-paper p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
            <div className="flex flex-wrap items-center gap-2">
              <Button tone="ghost" onClick={() => filePicker.current?.click()}>{videoFile ? tr("更换视频文件", "Choose another video") : tr("选择运动视频", "Choose workout video")}</Button>
              {videoFile ? (
                <span className="num text-ink-2">
                  {videoFile.name} · {fmtBytes(videoFile.size)}
                  <button type="button" className="ml-2 text-mute hover:text-seal-deep" onClick={() => onVideoFile(null)}>{tr("移除", "Remove")}</button>
                </span>
              ) : (
                <span className="text-mute">{tr("支持 MP4 / MOV / WebM，最大 20 MB", "MP4, MOV or WebM, up to 20 MB")}</span>
              )}
            </div>
          </div>
          <input
            ref={filePicker}
            id="pose-video-file"
            type="file"
            accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm"
            className="hidden"
            onChange={e => { onVideoFile(e.target.files?.[0] ?? null); e.target.value = ""; }}
          />
          {videoPreviewUrl && (
            <video src={videoPreviewUrl} controls playsInline className="max-h-56 w-full rounded-lg bg-[#161410] object-contain" />
          )}
        </div>
      )}

      {/* Mode 3: Practice Demo (Simulated Trajectory) */}
      {form.mode === "sample" && (
        <div className="space-y-2.5 rounded-lg border border-line bg-paper p-3">
          <SkeletonPreview exercise={form.exercise} reps={form.sampleReps} />
          {form.exercise !== "classify-baduanjin" && (
            <div className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
              <span className="font-semibold text-ink-2">{tr("本组模拟动作次数（不加收动作费）", "Simulated reps in this session")}</span>
              <div className="flex items-center gap-1.5">
                {[10, 20, 35, 50].map(n => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => onForm({ sampleReps: n })}
                    className={`num rounded border px-2 py-0.5 text-[12px] ${form.sampleReps === n ? "border-ink bg-ink font-semibold text-card" : "border-line bg-card text-ink-2"}`}
                  >
                    {n}
                  </button>
                ))}
                <input
                  id="pose-sample-reps"
                  type="number"
                  min={1}
                  max={200}
                  value={form.sampleReps}
                  onChange={e => onForm({ sampleReps: Math.max(1, Math.min(200, Number(e.target.value) || 1)) })}
                  className={`${inputCls} num !w-16 text-right`}
                />
              </div>
            </div>
          )}
          <p className="text-[11.5px] leading-snug text-mute">
            {tr(
              "无需开启摄像头：把完整的 17 关键点动作序列交给 RTMO-s / LiveCoach 引擎核定动作次数与姿势评分，并按训练时长（或超微额包）结算。",
              "No camera required: sends a full 17-keypoint movement trajectory to the LiveCoach engine to score form and count reps, settled by workout duration.",
            )}
          </p>
        </div>
      )}
    </div>
  );
}
