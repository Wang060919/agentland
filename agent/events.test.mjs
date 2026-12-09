import assert from "node:assert/strict";
import { test } from "node:test";
import { eventToTask } from "./events.mjs";
import { createAgentService, listen } from "./service.mjs";

test("a motion event becomes a pose-recognition task, in the language asked for", () => {
  const zh = eventToTask({ type: "motion", exercise: "深蹲", reps: 12 });
  assert.equal(zh.ok, true);
  assert.match(zh.task, /姿态识别/);
  assert.match(zh.task, /12/);
  const en = eventToTask({ type: "exercise", lang: "en" });
  assert.match(en.task, /pose recognition/);
  assert.match(en.task, /squats/);
  assert.doesNotMatch(en.task, /about/);
});

test("POST /events queues the pose-recognition task and refuses anything else", async () => {
  const seen = [];
  const agent = { runTask: async task => { seen.push(task); return { status: "done" }; } };
  const key = "camera-key-0123456789abcdef";
  const svc = createAgentService(agent, { env: { AGENT_DEVICE_KEY: key } });
  const headers = { "content-type": "application/json", authorization: `Bearer ${key}` };
  const server = await listen(svc.handler, 0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const ok = await fetch(`${base}/events`, { method: "POST", headers, body: JSON.stringify({ type: "motion", exercise: "深蹲", reps: 8 }) });
    assert.equal(ok.status, 202);
    const body = await ok.json();
    assert.match(body.task, /姿态识别/);
    assert.match(body.task, /8/);
    await svc.idle();
    assert.deepEqual(seen, [body.task]);
    const no = await fetch(`${base}/events`, { method: "POST", headers, body: JSON.stringify({ type: "payment" }) });
    assert.equal(no.status, 400);
  } finally {
    svc.stop();
    server.close();
  }
});

test("anything that is not a physical event is refused, and wild numbers are dropped", () => {
  assert.equal(eventToTask({ type: "payment" }).ok, false);
  assert.equal(eventToTask(null).error, "unknown_event");
  const task = eventToTask({ type: "motion", exercise: "x".repeat(80), reps: 9999 });
  assert.equal(task.ok, true);
  assert.ok(task.task.length < 120);
  assert.doesNotMatch(task.task, /9999/);
});
