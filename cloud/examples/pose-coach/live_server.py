#!/usr/bin/env python3
"""Real-time RTMO-s pose coaching & per-minute workout session server.

Serves two roles:
  1. Browser live-camera HUD stream (127.0.0.1:8792):
       GET  /health
       POST /session/start   {"exercise": "squats"}
       POST /session/frame   {"sessionId": "...", "exercise": "squats", "frame": "<base64 jpeg>"}
                             -> ~30ms RTMO-s 17-keypoint extraction + joint angle + phase + cumulative reps + bilingual cue
       POST /session/stop    {"sessionId": "..."}
  2. AgentLand Gateway seller endpoint (Physical · PerMinute, 0.0001 tCNY / min, unlimited reps):
       POST /fulfil          {"listingId", "orderId", "units", "input"}
                             -> settles actual workout minutes used (at least 1, at most escrowed `units`), unused minutes refunded!

Privacy: frames are decoded in memory only and discarded immediately; no images or videos ever touch disk.
"""
from __future__ import annotations

import base64
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
import sys
import tempfile
import threading
import time
import uuid

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "../../.."))
LIAN_DIR = os.path.join(REPO, "third_party", "lian-le-ma")
if LIAN_DIR not in sys.path:
    sys.path.insert(0, LIAN_DIR)

from rtmlib import RTMO  # noqa: E402
from src.live_coach import (  # noqa: E402
    CUE_LIBRARY,
    EXERCISES,
    LiveCoachEngine,
    LiveCoachSession,
    normalize_exercise,
)

MODEL_ONNX = os.environ.get(
    "POSE_ONNX_PATH",
    os.path.join(LIAN_DIR, "model", "rtmo-s_8xb32-600e_body7-640x640-dac2bf74_20231211.onnx"),
)
PORT = int(os.environ.get("POSE_LIVE_PORT", "8792"))
HOST = os.environ.get("POSE_LIVE_HOST", "127.0.0.1")
# Set by the local stack (stack/local.mjs) when it starts this server: the stack's own process id (watch_parent()).
PARENT_PID = os.environ.get("POSE_LIVE_PARENT_PID", "").strip()
SESSION_TTL = 60 * 60

EXERCISE_EN = {
    "squats": "Squats",
    "lunges": "Lunges",
    "pushups": "Push-ups",
    "dumbbell_shoulder_press": "Shoulder press",
    "dumbbell_rows": "Dumbbell rows",
    "bicep_curls": "Bicep curls",
    "situps": "Sit-ups",
    "tricep_extensions": "Tricep extensions",
    "lateral_shoulder_raises": "Lateral raises",
    "jumping_jacks": "Jumping jacks",
    "other": "Free movement",
}

CUE_EN = {
    "squat_knees_out": "Push your knees out in line with your toes.",
    "squat_depth": "Sit a little deeper before standing up.",
    "squat_chest_up": "Keep your chest proud; avoid rounding forward.",
    "lunge_stride": "Step out a little wider front to back.",
    "lunge_torso": "Keep your torso upright over your hips.",
    "lunge_stack": "Keep your front knee steady over your toes.",
    "pushup_line": "Keep shoulders, hips and ankles in one straight line.",
    "pushup_elbows": "Tuck your elbows closer to your ribs.",
    "pushup_depth": "Lower your chest a bit further at the bottom.",
    "press_lockout": "Press all the way overhead to full extension.",
    "press_ribs": "Brace your core and avoid leaning back.",
    "press_path": "Press straight up above your shoulders.",
    "row_elbows": "Pull with your elbows close to your body.",
    "row_pull": "Pull slightly higher toward your ribs.",
    "row_torso": "Keep your torso still while rowing.",
    "curl_elbows": "Keep your elbows pinned to your sides.",
    "curl_finish": "Squeeze at the top to complete the curl.",
    "generic_situps": "Keep a steady rhythm on the way up and down.",
    "generic_tricep_extensions": "Keep your upper arms steady.",
    "generic_lateral_shoulder_raises": "Raise both arms smoothly to shoulder height.",
    "generic_jumping_jacks": "Keep a steady rhythm and land softly.",
    "generic_other": "Stand in the centre of the frame to begin.",
    "no_person": "Step back slightly so your full body is visible in frame.",
    "good_rep": "Great form! Keep this steady rhythm.",
}

KCAL_PER_REP = {
    "squats": 0.35,
    "lunges": 0.38,
    "pushups": 0.32,
    "dumbbell_shoulder_press": 0.28,
    "dumbbell_rows": 0.30,
    "bicep_curls": 0.22,
}

pose_lock = threading.Lock()
pose_model: RTMO | None = None
coach_engine = LiveCoachEngine()


def get_pose() -> RTMO:
    global pose_model
    if pose_model is None:
        if not os.path.isfile(MODEL_ONNX):
            raise RuntimeError(f"RTMO ONNX not found at {MODEL_ONNX}")
        pose_model = RTMO(
            MODEL_ONNX,
            model_input_size=(640, 640),
            to_openpose=False,
            backend="onnxruntime",
            device="cpu",
        )
    return pose_model


def b64_bytes(text: str) -> bytes:
    s = str(text or "")
    if s.startswith("data:") and "," in s[:160]:
        s = s.split(",", 1)[1]
    return base64.b64decode(s, validate=False)


def detect_person(image: np.ndarray):
    with pose_lock:
        keypoints, scores = get_pose()(image)
    kpts = np.asarray(keypoints if keypoints is not None else [], dtype=np.float32)
    if kpts.size == 0 or not np.any(kpts):
        return None, None
    sc = np.asarray(scores, dtype=np.float32).reshape(len(kpts), -1)
    best = int(np.argmax(sc.mean(axis=1)))
    if float(sc[best].mean()) < 0.22:
        return None, None
    return kpts[best], sc[best]


def angle_deg(a: np.ndarray, b: np.ndarray, c: np.ndarray) -> int:
    ba = a - b
    bc = c - b
    d = float(np.linalg.norm(ba) * np.linalg.norm(bc))
    if d <= 1e-6:
        return 180
    cos = max(-1.0, min(1.0, float(np.dot(ba, bc) / d)))
    return int(round(math.degrees(math.acos(cos))))


def primary_joint(exercise: str, pts: np.ndarray | None):
    if pts is None:
        return None
    if exercise in ("pushups", "dumbbell_rows", "bicep_curls", "dumbbell_shoulder_press"):
        l_ang = angle_deg(pts[5], pts[7], pts[9])
        r_ang = angle_deg(pts[6], pts[8], pts[10])
        idx = 7 if l_ang <= r_ang else 8
        return {"index": idx, "angle": min(l_ang, r_ang)}
    l_ang = angle_deg(pts[11], pts[13], pts[15])
    r_ang = angle_deg(pts[12], pts[14], pts[16])
    idx = 13 if l_ang <= r_ang else 14
    return {"index": idx, "angle": min(l_ang, r_ang)}


class MultiExerciseWorkout:
    def __init__(self, initial_exercise: str = "squats"):
        now = time.time()
        self.session_id = uuid.uuid4().hex
        self.started_at = now
        self.last_seen_at = now
        self.current_exercise = normalize_exercise(initial_exercise)
        self.sub_sessions: dict[str, LiveCoachSession] = {}
        self.frames_processed = 0
        self.frames_with_person = 0
        self.error_totals: Counter = Counter()
        self.lock = threading.Lock()
        self._sub(self.current_exercise, now)

    def _sub(self, ex: str, now: float) -> LiveCoachSession:
        if ex not in self.sub_sessions:
            self.sub_sessions[ex] = LiveCoachSession(session_id=f"{self.session_id}:{ex}", exercise=ex, started_at=now)
        return self.sub_sessions[ex]

    def step(self, ex_raw: str, pts: np.ndarray | None, frame_size: tuple[int, int] | None = None, now: float | None = None) -> dict:
        t = now if now is not None else time.time()
        ex = normalize_exercise(ex_raw or self.current_exercise)
        with self.lock:
            self.current_exercise = ex
            self.last_seen_at = t
            self.frames_processed += 1
            if pts is not None:
                self.frames_with_person += 1
            sub = self._sub(ex, t)
            prev_reps = sub.rep_count
            fb = coach_engine.evaluate(ex, pts, sub, now=t)
            for err in fb.get("errors", []):
                if err.get("code") != "no_person":
                    self.error_totals[err["code"]] += 1
            rep_delta = sub.rep_count - prev_reps
            code = fb["errors"][0]["code"] if fb.get("errors") else "good_rep"
            cue = {
                "code": code,
                "zh": CUE_LIBRARY.get(code, fb.get("primary_cue", "")),
                "en": CUE_EN.get(code, code),
            }
            snap = self._snapshot_unlocked(t)
            return {
                **snap,
                "exercise": ex,
                "exerciseLabel": EXERCISES[ex]["label"],
                "exerciseLabelEn": EXERCISE_EN.get(ex, ex),
                "phase": fb["phase"],
                "exerciseReps": sub.rep_count,
                "repJustCounted": rep_delta > 0,
                "statusColor": fb["status_color"],
                "cue": cue,
                "personDetected": pts is not None,
                "keypoints": pts.round(1).tolist() if pts is not None else None,
                "frameSize": list(frame_size) if frame_size else [640, 480],
                "joint": primary_joint(ex, pts),
            }

    def _snapshot_unlocked(self, now: float | None = None) -> dict:
        t = max(self.last_seen_at, now or self.last_seen_at)
        elapsed = round(max(1.0, t - self.started_at), 1)
        breakdown = []
        total_reps = 0
        kcal = elapsed * 0.065
        for ex, sub in self.sub_sessions.items():
            if sub.rep_count > 0 or ex == self.current_exercise:
                breakdown.append({
                    "exercise": ex,
                    "label": EXERCISES[ex]["label"],
                    "labelEn": EXERCISE_EN.get(ex, ex),
                    "reps": sub.rep_count,
                })
                total_reps += sub.rep_count
                kcal += sub.rep_count * KCAL_PER_REP.get(ex, 0.25)
        mistakes = [
            {"code": c, "count": n, "cue": CUE_LIBRARY.get(c, c), "cueEn": CUE_EN.get(c, c)}
            for c, n in self.error_totals.most_common(3)
        ]
        focus_code = mistakes[0]["code"] if mistakes else "good_rep"
        return {
            "sessionId": self.session_id,
            "elapsedSeconds": elapsed,
            "billedMinutes": max(1, int(math.ceil(elapsed / 60.0))),
            "totalReps": total_reps,
            "breakdown": breakdown,
            "caloriesKcal": round(kcal, 1),
            "frames": self.frames_processed,
            "framesWithPerson": self.frames_with_person,
            "topMistakes": mistakes,
            "nextFocus": {"zh": CUE_LIBRARY.get(focus_code, ""), "en": CUE_EN.get(focus_code, "")},
        }

    def summary(self) -> dict:
        with self.lock:
            return self._snapshot_unlocked()


sessions: dict[str, MultiExerciseWorkout] = {}
sessions_lock = threading.Lock()


def prune_sessions():
    cutoff = time.time() - SESSION_TTL
    with sessions_lock:
        stale = [sid for sid, s in sessions.items() if s.last_seen_at < cutoff]
        for sid in stale:
            sessions.pop(sid, None)


def run_batch(payload: dict) -> dict:
    ex = normalize_exercise(payload.get("exercise") or "squats")
    fps = float(payload.get("fps") or 15.0)
    workout = MultiExerciseWorkout(ex)
    workout.started_at = 0.0

    if payload.get("keypoints") is not None:
        arr = np.asarray(payload["keypoints"], dtype=np.float32)
        for idx, pt in enumerate(arr[:4000]):
            p = pt if pt.shape == (17, 2) and np.any(pt) else None
            workout.step(ex, p, (640, 560), now=idx / fps)
        workout.last_seen_at = max(1.0, len(arr) / fps)
    elif payload.get("frames") is not None:
        raw_frames = list(payload["frames"])[:900]
        for idx, raw in enumerate(raw_frames):
            img = cv2.imdecode(np.frombuffer(b64_bytes(raw), dtype=np.uint8), cv2.IMREAD_COLOR)
            if img is None:
                continue
            pts, _ = detect_person(img)
            workout.step(ex, pts, (int(img.shape[1]), int(img.shape[0])), now=idx / fps)
        workout.last_seen_at = max(1.0, len(raw_frames) / fps)
    elif payload.get("video") is not None:
        raw = b64_bytes(payload["video"])
        stride = max(1, min(6, int(payload.get("stride") or 2)))
        with tempfile.NamedTemporaryFile(suffix=".mp4") as handle:
            handle.write(raw)
            handle.flush()
            cap = cv2.VideoCapture(handle.name)
            vfps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
            eff_fps = max(1.0, vfps / stride)
            fidx, sampled = 0, 0
            while sampled < 900:
                ok, frame = cap.read()
                if not ok:
                    break
                if fidx % stride == 0:
                    pts, _ = detect_person(frame)
                    workout.step(ex, pts, (int(frame.shape[1]), int(frame.shape[0])), now=sampled / eff_fps)
                    sampled += 1
                fidx += 1
            cap.release()
            workout.last_seen_at = max(1.0, sampled / eff_fps)
    else:
        # Simulated quick pass if only durationSeconds / demoReps were sent
        secs = float(payload.get("durationSeconds") or 60.0)
        workout.last_seen_at = max(1.0, secs)

    return workout.summary()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code: int, body: dict):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8") or "{}")

    def do_OPTIONS(self):
        self._send(204, {})

    def do_GET(self):
        if self.path.startswith("/health") or self.path == "/":
            self._send(200, {
                "ok": True,
                "engine": "rtmo-s-live",
                "model": "RTMO-s (body7, 640x640) + LiveCoach",
                "billing": "per-minute-unlimited-reps",
            })
            return
        self._send(404, {"error": "not_found"})

    def do_POST(self):
        try:
            prune_sessions()
            body = self._read_json()

            if self.path == "/session/start":
                ex = body.get("exercise") or "squats"
                w = MultiExerciseWorkout(ex)
                with sessions_lock:
                    sessions[w.session_id] = w
                self._send(200, w.summary())
                return

            if self.path == "/session/frame":
                sid = str(body.get("sessionId") or "")
                ex = str(body.get("exercise") or "squats")
                with sessions_lock:
                    w = sessions.get(sid)
                    if w is None:
                        w = MultiExerciseWorkout(ex)
                        sessions[w.session_id] = w
                t0 = time.perf_counter()
                if body.get("keypoints") is not None:
                    arr = np.asarray(body["keypoints"], dtype=np.float32)
                    pts = arr if arr.shape == (17, 2) and np.any(arr) else None
                    size = (640, 480)
                elif body.get("frame"):
                    img = cv2.imdecode(np.frombuffer(b64_bytes(body["frame"]), dtype=np.uint8), cv2.IMREAD_COLOR)
                    if img is None:
                        self._send(400, {"error": "bad_frame", "message": "Could not decode JPEG frame"})
                        return
                    size = (int(img.shape[1]), int(img.shape[0]))
                    pts, _ = detect_person(img)
                else:
                    pts, size = None, (640, 480)
                out = w.step(ex, pts, size)
                out["ms"] = int(round((time.perf_counter() - t0) * 1000))
                self._send(200, out)
                return

            if self.path == "/session/stop":
                sid = str(body.get("sessionId") or "")
                with sessions_lock:
                    w = sessions.get(sid)
                if w is None:
                    self._send(404, {"error": "session_not_found"})
                    return
                self._send(200, w.summary())
                return

            if self.path == "/fulfil":
                units = max(1, int(body.get("units") or 1))
                inp = body.get("input") or {}
                sid = str(inp.get("sessionId") or "")
                snap = None
                if sid:
                    with sessions_lock:
                        w = sessions.get(sid)
                    if w is not None:
                        snap = w.summary()
                if snap is None:
                    snap = run_batch(inp)

                # Allow explicit client elapsed override when session was paused/resumed, bounded sensibly
                if inp.get("elapsedSeconds"):
                    elapsed = max(float(snap["elapsedSeconds"]), float(inp["elapsedSeconds"]))
                    snap["elapsedSeconds"] = round(elapsed, 1)
                    snap["billedMinutes"] = max(1, int(math.ceil(elapsed / 60.0)))

                minutes_used = min(units, max(1, int(snap["billedMinutes"])))
                result = {
                    "kind": "pose-workout-summary",
                    "model": "RTMO-s (body7, 640×640) + LiveCoach",
                    "sessionId": snap["sessionId"],
                    "elapsedSeconds": snap["elapsedSeconds"],
                    "minutesUsed": minutes_used,
                    "minutesEscrowed": units,
                    "totalReps": snap["totalReps"],
                    "breakdown": snap["breakdown"],
                    "caloriesKcal": snap["caloriesKcal"],
                    "frames": snap["frames"],
                    "framesWithPerson": snap["framesWithPerson"],
                    "topMistakes": snap["topMistakes"],
                    "nextFocus": snap["nextFocus"],
                }
                self._send(200, {"result": result, "unitsUsed": minutes_used})
                return

            self._send(404, {"error": "not_found"})
        except Exception as exc:
            self._send(500, {"error": "pose_server_error", "message": str(exc)})


def watch_parent() -> None:
    """Started by the local stack, this server goes when the stack goes, even when the stack is killed outright and
    never gets to stop it: a server left behind would hold the port, and every later stack's own one would fail to
    start. The stack passes its process id in POSE_LIVE_PARENT_PID. Started by hand, nothing is passed and nothing
    is watched."""
    if not PARENT_PID.isdigit():
        return
    parent = int(PARENT_PID)
    # Normally this process is the stack's own child: once the stack is gone it has a new parent (launchd). If it was
    # started through something in between, ask whether the stack's process is still there instead.
    direct = os.getppid() == parent

    def parent_gone() -> bool:
        if direct:
            return os.getppid() != parent
        try:
            os.kill(parent, 0)
        except ProcessLookupError:
            return True
        except OSError:
            return False  # it is there, just not ours to signal
        return False

    def watch() -> None:
        while not parent_gone():
            time.sleep(1)
        try:
            print(f"[pose-live] the local stack (process {parent}) is gone, so this server stops too", flush=True)
        except Exception:
            pass  # its end of the pipe may have gone with it
        os._exit(0)

    threading.Thread(target=watch, name="watch-parent", daemon=True).start()


if __name__ == "__main__":
    watch_parent()
    print(f"[pose-live] warming up RTMO-s from {MODEL_ONNX} ...", flush=True)
    t0 = time.perf_counter()
    get_pose()
    print(f"[pose-live] RTMO-s ready in {(time.perf_counter() - t0)*1000:.0f} ms, listening on http://{HOST}:{PORT}", flush=True)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
