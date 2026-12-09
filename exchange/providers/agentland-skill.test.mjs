// External HTTP skill providers as the exchange calls them: POST /api/skills/{skillId}/invoke with
// { inputs }. A backend that could not do the job answers 4xx / 5xx and the provider throws, so the gateway refunds.
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";
import { createProviders } from "./index.mjs";

let server, base;
const calls = []; // what the stand-in backend received
before(async () => {
  server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}");
    calls.push({ method: req.method, url: req.url, body });
    res.setHeader("content-type", "application/json");
    if (!body.inputs?.mood) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ detail: { error: "missing_input", message: "缺少必填输入：mood（今日心情） / Missing required input: mood" } }));
    }
    res.end(JSON.stringify({ skill: "custom-daily-mood-poem", name: "心情诗记", text: `## 治愈短诗\n${body.inputs.mood}`, artifacts: [] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(resolve => server.close(resolve)));

const listing = { id: "mood-poem", providerConfig: { skillId: "custom-daily-mood-poem" } };
const skill = () => createProviders({ AGENTLAND_API_URL: base })["agentland-skill"];

test("表单字段放在 payload 里，按技能名调后端 / the form fields under payload go to POST /api/skills/{skillId}/invoke as inputs", async () => {
  const out = await skill()({ payload: { mood: "开心", note: "跑完 5 公里" } }, { listing });
  assert.deepEqual(calls.at(-1), { method: "POST", url: "/api/skills/custom-daily-mood-poem/invoke", body: { inputs: { mood: "开心", note: "跑完 5 公里" } } });
  assert.equal(out.unitsUsed, 1);
  assert.equal(out.result.text, "## 治愈短诗\n开心");
});

test("不包 payload 时整份输入就是表单 / an input without payload is the form itself", async () => {
  await skill()({ mood: "平静" }, { listing });
  assert.deepEqual(calls.at(-1).body, { inputs: { mood: "平静" } });
});

test("后端做不了时带着原因抛错，网关据此退款 / a backend refusal throws with its reason, so the gateway refunds", async () => {
  await assert.rejects(skill()({ payload: {} }, { listing }), /HTTP 400: 缺少必填输入：mood/);
});

test("未配置技能的记录不调后端 / a record listing with no skill never reaches the backend", async () => {
  const count = calls.length;
  await assert.rejects(skill()({ payload: {} }, { listing: { id: "unconfigured-skill" } }), /has no runnable skill/);
  assert.equal(calls.length, count);
});
