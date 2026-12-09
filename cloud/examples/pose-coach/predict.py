"""Pose Coach (练了么) as an AgentLand model package.

The model is the team's own, github.com/leafjava/enterprise-pose-coach:
  · RTMO-s (ONNX) finds 17 body keypoints in each frame
  · an ST-GCN trained on MM-Fit recognises which of 11 exercises is being done, over 48-frame windows
  · the coach's rules (src/live_coach.py) follow each rep's phases, count verified reps and name form mistakes
  · a second ST-GCN classifies the 14 Baduanjin / Wuqinxi movements of a whole sequence
`npm run cloud:pack -- --example pose-coach --source <checkout>` copies its src/ and weights in next to this file.

Input (JSON), one of:
  {"video": "<base64 mp4/mov/webm>", "exercise": "auto"}      decoded here; frames are not kept
  {"frames": ["<base64 jpeg/png>", ...], "fps": 15}
  {"keypoints": [[[x, y] * 17] * T], "fps": 15}             pose already estimated on the device: no image leaves it
  {"task": "classify-baduanjin", "keypoints": ...}           which Baduanjin / Wuqinxi movement a sequence is
`exercise` is "auto" (recognised by the model) or one of squats, lunges, pushups, dumbbell_shoulder_press,
dumbbell_rows, bicep_curls. Reps are counted for those six; `units_used` is the number of verified reps.
"""
import base64
import os
import tempfile

import numpy as np

LIMITS = {"frames": 900, "keypoint_frames": 4000, "video_bytes": 20_000_000}
WINDOW, WINDOW_STEP = 48, 24

EXERCISE_EN = {
    "squats": "Squats", "lunges": "Lunges", "pushups": "Push-ups", "dumbbell_shoulder_press": "Dumbbell shoulder press",
    "dumbbell_rows": "Dumbbell rows", "situps": "Sit-ups", "tricep_extensions": "Tricep extensions", "bicep_curls": "Bicep curls",
    "lateral_shoulder_raises": "Lateral raises", "jumping_jacks": "Jumping jacks", "other": "Other movement",
}
CUE_EN = {
    "squat_knees_out": "Push your knees out, in line with your toes.", "squat_depth": "Go a little deeper before you stand up.",
    "squat_chest_up": "Keep your chest up; do not let your back round.", "lunge_stride": "Take a longer stride.",
    "lunge_torso": "Keep your torso upright, chest over hips.", "lunge_stack": "Keep the front knee steady over the toes.",
    "pushup_line": "Keep your body in one straight line.", "pushup_elbows": "Tuck your elbows closer to your body.",
    "pushup_depth": "Lower your chest a little further.", "press_lockout": "Press all the way up and lock your arms.",
    "press_ribs": "Brace your core; do not lean back.", "press_path": "Press straight up over your head.",
    "row_elbows": "Pull with your elbows close to your ribs.", "row_pull": "Pull a little further back.",
    "row_torso": "Keep your torso still while you row.", "curl_elbows": "Pin your elbows to your sides.",
    "curl_finish": "Squeeze at the top to finish each curl.", "no_person": "Step into the middle of the frame, whole body visible.",
    "generic_situps": "Keep a steady rhythm on the way up and down.",
    "generic_tricep_extensions": "Keep your elbows steady and avoid swinging your upper arms.",
    "generic_lateral_shoulder_raises": "Raise both arms at a steady pace to the same height.",
    "generic_jumping_jacks": "Keep a steady rhythm and land softly.",
    "generic_other": "Stand steady in the centre of the frame while the movement is recognised.",
    "good_rep": "That one was solid; keep this rhythm.",
}
BADUANJIN = [
    ("双手托天理三焦", "Holding the hands high to regulate the triple burner"), ("左右开弓似射雕", "Drawing the bow on both sides"),
    ("调理脾胃须单举", "Raising one arm for the spleen and stomach"), ("五劳七伤往后瞧", "Looking back to ease fatigue"),
    ("摇头摆尾去心火", "Swaying the head and hips"), ("双手攀足固肾腰", "Reaching down to the feet"),
    ("攒拳怒目增气力", "Punching with an intent gaze"), ("背后七颠百病消", "Bouncing on the toes"),
    ("虎戏", "Tiger frolic"), ("鹿戏", "Deer frolic"), ("熊戏", "Bear frolic"), ("猿戏", "Monkey frolic"), ("鸟戏", "Bird frolic"),
    ("收势", "Closing form"), ("无法识别/其他", "Not recognised / other"),
]


def load(model_dir):
    import torch
    from rtmlib import RTMO
    from src.fitness_infer import load_fitness_action_recognizer
    from src.model import ST_GCN

    torch.set_num_threads(int(os.environ.get("OMP_NUM_THREADS", "4")))
    weights = os.path.join(model_dir, "weights")
    recognizer = load_fitness_action_recognizer(os.path.join(weights, "stgcn-mmfit11.pth"), device=torch.device("cpu"), window_size=WINDOW, min_confidence=0.0, num_classes=11)
    baduanjin = ST_GCN(num_classes=15, in_channels=2, t_kernel_size=9, hop_size=1)
    baduanjin.load_state_dict(torch.load(os.path.join(weights, "stgcn-baduanjin15.pth"), map_location="cpu", weights_only=True))
    baduanjin.eval()
    # RTMO is given the local file: rtmlib's Body() would replace it with a download link, and there is no network here
    pose = RTMO(os.path.join(weights, "rtmo-s.onnx"), model_input_size=(640, 640), to_openpose=False, backend="onnxruntime", device="cpu")
    return {"recognizer": recognizer, "baduanjin": baduanjin, "pose": pose}


# ─────────────────────────────── inputs ───────────────────────────────

def _b64(data):
    text = str(data)
    if text.startswith("data:") and "," in text[:200]:
        text = text.split(",", 1)[1]
    return base64.b64decode(text, validate=False)


def _person(state, image):
    """The keypoints (17, 2) and scores of the most confident person in an image, or (None, None)."""
    keypoints, scores = state["pose"](image)
    # with nobody in the frame RTMO still returns one pose, all zeros
    keypoints = np.asarray(keypoints if keypoints is not None else [], dtype=np.float32)
    if keypoints.size == 0 or not np.any(keypoints):
        return None, None
    scores = np.asarray(scores, dtype=np.float32).reshape(len(keypoints), -1)
    best = int(np.argmax(scores.mean(axis=1)))
    return keypoints[best], scores[best]


def _from_images(state, images):
    import cv2

    sequence, size = [], None
    for raw in images[: LIMITS["frames"]]:
        image = cv2.imdecode(np.frombuffer(_b64(raw), dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            raise ValueError("an image frame could not be decoded (send JPEG or PNG)")
        size = (int(image.shape[1]), int(image.shape[0]))
        sequence.append(_person(state, image)[0])
    return sequence, size


def _from_video(state, data, stride):
    import cv2

    raw = _b64(data)
    if len(raw) > LIMITS["video_bytes"]:
        raise ValueError(f"the video is larger than {LIMITS['video_bytes'] // 1_000_000} MB")
    with tempfile.NamedTemporaryFile(suffix=".mp4", dir=os.environ.get("TMPDIR")) as handle:
        handle.write(raw)
        handle.flush()
        capture = cv2.VideoCapture(handle.name)
        if not capture.isOpened():
            raise ValueError("the video could not be opened (send MP4, MOV or WebM)")
        fps = float(capture.get(cv2.CAP_PROP_FPS) or 30.0)
        sequence, size, index = [], None, 0
        while len(sequence) < LIMITS["frames"]:
            ok, frame = capture.read()
            if not ok:
                break
            if index % stride == 0:
                size = (int(frame.shape[1]), int(frame.shape[0]))
                sequence.append(_person(state, frame)[0])
            index += 1
        capture.release()
    if not sequence:
        raise ValueError("the video has no readable frames")
    return sequence, size, fps / stride


def _keypoints(value):
    array = np.asarray(value, dtype=np.float32)
    if array.ndim == 3 and array.shape[1:] == (17, 2):
        pass
    elif array.ndim == 3 and array.shape[0] == 2 and array.shape[2] == 17:  # (2, T, 17), the training layout
        array = array.transpose(1, 2, 0)
    else:
        raise ValueError("keypoints must be T frames of 17 [x, y] points (COCO order)")
    if not 1 <= len(array) <= LIMITS["keypoint_frames"]:
        raise ValueError(f"send between 1 and {LIMITS['keypoint_frames']} frames of keypoints")
    if not np.all(np.isfinite(array)):
        raise ValueError("keypoints must be finite numbers")
    return [frame if np.any(frame) else None for frame in array]


# ─────────────────────────────── the model ───────────────────────────────

def _recognize(state, sequence):
    """Average the 11-class ST-GCN over 48-frame windows. None when the clip is shorter than one window."""
    import torch
    from src.fitness_infer import FITNESS_LABELS, normalize_frame

    frames = [normalize_frame(k).T for k in sequence if k is not None]
    if len(frames) < WINDOW:
        return None
    model = state["recognizer"].model
    windows = [np.stack(frames[s:s + WINDOW], axis=1) for s in range(0, len(frames) - WINDOW + 1, WINDOW_STEP)]
    with torch.no_grad():
        probabilities = torch.softmax(model(torch.tensor(np.stack(windows), dtype=torch.float32)), dim=1).numpy()
    mean = probabilities.mean(axis=0)
    label = int(mean.argmax())
    action = FITNESS_LABELS.get(label, "other")
    return {"action": action, "label": EXERCISE_EN.get(action, action), "confidence": round(float(mean[label]), 4), "windows": len(windows)}


def _coach(sequence, exercise, fps):
    from src.live_coach import CUE_LIBRARY, EXERCISES, SPECIALIZED_EXERCISES, LiveCoachEngine, LiveCoachSession

    engine = LiveCoachEngine()
    session = LiveCoachSession(session_id="request", exercise=exercise, started_at=0.0)
    for index, keypoints in enumerate(sequence):
        engine.evaluate(exercise, keypoints, session, now=index / fps)
    summary = engine.build_summary(session, finished_at=len(sequence) / fps)
    mistakes = [{"code": m["code"], "count": m["count"], "cue": CUE_LIBRARY.get(m["code"], m["code"]), "cueEn": CUE_EN.get(m["code"], m["code"])} for m in summary["top_mistakes"]]
    return {
        "exercise": session.exercise,
        "exerciseLabel": EXERCISES[session.exercise]["label"],
        "exerciseLabelEn": EXERCISE_EN.get(session.exercise, session.exercise),
        "countsReps": session.exercise in SPECIALIZED_EXERCISES,
        "reps": session.rep_count,
        "topMistakes": mistakes,
        "nextFocus": {"zh": mistakes[0]["cue"] if mistakes else CUE_LIBRARY["good_rep"], "en": mistakes[0]["cueEn"] if mistakes else CUE_EN["good_rep"]},
    }


def _classify_baduanjin(state, sequence):
    import torch

    frames = np.stack([k if k is not None else np.zeros((17, 2), np.float32) for k in sequence])
    # resample to the 250 frames the classifier was trained on (src/datapro.py PreProcess)
    source = np.linspace(0.0, 1.0, len(frames))
    target = np.linspace(0.0, 1.0, 250)
    resampled = np.stack([[np.interp(target, source, frames[:, joint, axis]) for joint in range(17)] for axis in range(2)])  # (2, 17, 250)
    tensor = torch.tensor(resampled.transpose(0, 2, 1)[None], dtype=torch.float32)  # (1, 2, 250, 17)
    with torch.no_grad():
        probabilities = torch.softmax(state["baduanjin"](tensor), dim=1)[0].numpy()
    label = int(probabilities.argmax())
    top = np.argsort(-probabilities)[:3]
    return {
        "task": "classify-baduanjin", "label": label, "movement": BADUANJIN[label][0], "movementEn": BADUANJIN[label][1],
        "confidence": round(float(probabilities[label]), 4),
        "top3": [{"label": int(i), "movement": BADUANJIN[i][0], "movementEn": BADUANJIN[i][1], "p": round(float(probabilities[i]), 4)} for i in top],
        "units_used": 1,
    }


def predict(state, payload):
    fps = float(payload.get("fps") or 15.0)
    if not 1.0 <= fps <= 120.0:
        raise ValueError("fps must be between 1 and 120")
    size = None
    if payload.get("keypoints") is not None:
        sequence, source = _keypoints(payload["keypoints"]), "keypoints"
    elif payload.get("frames") is not None:
        sequence, size = _from_images(state, list(payload["frames"]))
        source = "frames"
    elif payload.get("video") is not None:
        stride = max(1, min(6, int(payload.get("stride") or 2)))
        sequence, size, fps = _from_video(state, payload["video"], stride)
        source = "video"
    else:
        raise ValueError("send one of video (base64), frames (base64 images) or keypoints")

    if payload.get("task") == "classify-baduanjin":
        return {**_classify_baduanjin(state, sequence), "frames": len(sequence)}

    seen = sum(1 for k in sequence if k is not None)
    recognized = _recognize(state, sequence)
    wanted = str(payload.get("exercise") or "auto").strip().lower()
    if wanted == "auto":
        exercise = recognized["action"] if recognized and recognized["confidence"] >= 0.35 else "other"
    else:
        from src.live_coach import normalize_exercise

        exercise = normalize_exercise(wanted)
    result = _coach(sequence, exercise, fps)
    out = {
        **result,
        "recognized": recognized,
        "source": source,
        "frames": len(sequence),
        "framesWithPerson": seen,
        "seconds": round(len(sequence) / fps, 1),
        "units_used": result["reps"],
        "model": {"pose": "RTMO-s (body7, 640×640)", "recognizer": "ST-GCN · MM-Fit 11 classes · 48-frame windows", "coach": "enterprise-pose-coach live_coach rules"},
    }
    if size:
        out["frameSize"] = size
    if payload.get("return_keypoints"):
        out["keypoints"] = [k.round(1).tolist() if k is not None else None for k in sequence]
    return out
