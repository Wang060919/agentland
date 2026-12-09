// A physical terminal (a camera, a board) does not talk in sentences. It posts a small event and
// Dotti turns it into the same kind of one-line task the owner would have typed, then buys on its own.
// This is the third beat of the demo: someone starts moving, and the agent orders pose recognition.

const clip = (value, max) => String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/**
 * @param {object} event
 * @param {"motion"|"exercise"} event.type
 * @param {string} [event.exercise]  what the person is doing; defaults to a squat
 * @param {number} [event.reps]      optional expected count, 1–200
 * @param {"en"|"zh"} [event.lang]
 * @returns {{ok:true, task:string} | {ok:false, error:string}}
 */
export function eventToTask(event) {
  if (!event || typeof event !== "object") return { ok: false, error: "unknown_event" };
  const type = String(event.type ?? "");
  if (type !== "motion" && type !== "exercise") return { ok: false, error: "unknown_event" };
  const en = event.lang === "en";
  const exercise = clip(event.exercise, 40) || (en ? "squats" : "深蹲");
  const reps = Number(event.reps);
  const n = Number.isInteger(reps) && reps > 0 && reps <= 200 ? reps : null;
  const task = en
    ? `Someone on site just started ${exercise}. Buy pose recognition and count the verified reps${n ? `, about ${n} of them` : ""}.`
    : `现场有人开始做${exercise}，请购买姿态识别，按有效次数计数${n ? `，这一次大约 ${n} 个` : ""}。`;
  return { ok: true, task };
}
