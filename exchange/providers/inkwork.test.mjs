import assert from "node:assert/strict";
import { test } from "node:test";
import { compileAssemblySpec, createInkworkProvider, normalizeInkworkInput } from "./inkwork.mjs";
import { createProviders } from "./index.mjs";
import { createLLM } from "../../agent/llm.mjs";

test("normalizeInkworkInput 兼容 prompt / part / payload 多入口格式", () => {
  assert.deepEqual(normalizeInkworkInput({ prompt: "画一台螺旋千斤顶", view: "three-view", theme: "paper" }), {
    prompt: "画一台螺旋千斤顶",
    view: "three-view",
    theme: "paper",
  });
  assert.deepEqual(normalizeInkworkInput({ part: "行星齿轮减速器", view: "剖视图" }), {
    prompt: "行星齿轮减速器",
    view: "section",
    theme: "blueprint",
  });
  assert.deepEqual(normalizeInkworkInput({ payload: { prompt: "涡轮增压器", view: "exploded" } }), {
    prompt: "涡轮增压器",
    view: "exploded",
    theme: "blueprint",
  });
});

test("compileAssemblySpec 按毫米铁律生成合法 data.ts 与 index.tsx 并计算相机与拆解包围盒", () => {
  const compiled = compileAssemblySpec({
    name: "螺旋千斤顶",
    en: "Screw Jack",
    drawingNo: "GW-SJ-01",
    scale: "1 : 2",
    spinAxis: "y",
    principle: "旋转手柄带动螺杆在螺母内旋转升降，承载重物。",
    parts: [
      {
        id: "body",
        name: "底座壳体",
        en: "Cast Base",
        role: "支承机身",
        material: "HT200 灰铸铁",
        description: "中空锥台铸铁底座。",
        explode: [0, 0, 0],
        stage: [1, 1],
        primitives: [{ kind: "cone", axis: "y", h0: 0, h1: 110, r0: 68, r1: 42, thickness: 10 }],
      },
      {
        id: "nut",
        name: "梯形螺母",
        en: "Bronze Nut",
        role: "耐磨螺纹副",
        material: "ZCuSn10P1 锡青铜",
        description: "压入底座顶孔，内有矩形螺纹。",
        explode: [0, 85, 0],
        stage: [0.55, 0.9],
        primitives: [{ kind: "tube", axis: "y", h0: 85, h1: 125, rOuter: 34, rInner: 18 }],
      },
      {
        id: "screw",
        name: "起重丝杠",
        en: "Lead Screw",
        role: "螺旋传动升降",
        material: "45 钢调质",
        description: "带自锁矩形螺纹的主承力螺杆。",
        explode: [0, 175, 0],
        stage: [0.15, 0.55],
        spin: true,
        primitives: [
          { kind: "cyl", axis: "y", c: [0, 130, 0], r: 15, len: 140 },
          { kind: "thread", axis: "y", c: [0, 125, 0], rInner: 15, rOuter: 18.5, pitch: 8, len: 110 },
        ],
      },
    ],
  }, "gen-jack-01");

  assert.equal(compiled.parts.length, 3);
  assert.ok(compiled.unit > 0 && compiled.unit < 1);
  assert.match(compiled.dataTs, /export const PARTS: PartDef\[\]/);
  assert.match(compiled.indexTsx, /squareThread/);
  assert.match(compiled.indexTsx, /export const gen_jack_01: MachineDef = level/);
});

test("createInkworkProvider 空提示词直接抛错以便网关拒单退款，正常提示词返回图纸与源码 artifacts", async () => {
  const installed = [];
  const fakePng = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
  const provider = createInkworkProvider({
    llm: {
      async json() {
        return {
          name: "行星齿轮减速器",
          en: "Planetary Gearbox",
          drawingNo: "GW-PG-01",
          scale: "1 : 2",
          spinAxis: "x",
          principle: "太阳轮输入，带动三颗行星轮在内齿圈内公转并由行星架输出减速大扭矩。",
          parts: [
            {
              id: "ring-housing",
              name: "内齿圈机壳",
              en: "Ring Housing",
              role: "固定外圈",
              material: "HT250 灰铸铁",
              explode: [0, 0, 0],
              stage: [1, 1],
              primitives: [{ kind: "tube", axis: "x", h0: -35, h1: 35, rOuter: 75, rInner: 62 }],
            },
            {
              id: "sun-gear",
              name: "太阳轮",
              en: "Sun Gear",
              role: "高速输入",
              material: "20CrMnTi",
              explode: [-120, 0, 0],
              stage: [0.2, 0.6],
              spin: true,
              primitives: [{ kind: "gear", axis: "x", c: [0, 0, 0], teeth: 18, pitchR: 22, addendum: 2.5, bore: 8, thickness: 24 }],
            },
          ],
        };
      },
    },
    inkworkRenderer: {
      async ensureRunning() { return "http://127.0.0.1:59999"; },
      installMachine(c) { installed.push(c); },
      async captureViews({ machineId }) {
        return [{ name: `${machineId}-three-view.png`, label: "第一角工程三视图", base64: fakePng }];
      },
    },
  });

  await assert.rejects(provider({ payload: {} }, { orderId: "1" }), /提示词|Missing mechanical drawing prompt/);

  const out = await provider({ prompt: "画一台行星齿轮减速器的三视图", view: "three-view" }, { orderId: "42" });
  assert.equal(out.unitsUsed, 1);
  assert.equal(installed.length, 1);
  assert.equal(out.result.name, "行星齿轮减速器");
  assert.equal(out.result.artifacts.length, 3); // 1 PNG + data.ts + index.tsx
  assert.match(out.result.text, /零件明细表（BOM）/);
});

test("内置 3D CAD 引擎：无 INKWORK_ROOT 与 Chromium 时，内置联轴器与 LLM 装配体均可直接交付高清三视图+剖视+爆炸图 SVG", async () => {
  const provider = createInkworkProvider({
    INKWORK_ROOT: "/nonexistent/inkwork-studio",
    llm: {
      async json() {
        return {
          name: "螺旋千斤顶 <A&B>",
          en: "Screw Jack \"Heavy\"",
          drawingNo: "GW-SJ-09",
          scale: "1 : 2",
          spinAxis: "y",
          principle: "丝杠在青铜螺母内旋转升降并承载重物。",
          parts: [
            {
              id: "base",
              name: "铸铁底座 <Base>",
              en: "Cast Base",
              role: "支承机身",
              material: "HT200 灰铸铁",
              explode: [0, 0, 0],
              stage: [1, 1],
              primitives: [{ kind: "cone", axis: "y", h0: 0, h1: 110, r0: 68, r1: 42, thickness: 10 }],
            },
            {
              id: "nut",
              name: "梯形螺母",
              en: "Bronze Nut",
              role: "耐磨螺纹副",
              material: "ZCuSn10P1",
              explode: [0, 85, 0],
              stage: [0.5, 0.9],
              primitives: [{ kind: "tube", axis: "y", h0: 85, h1: 125, rOuter: 34, rInner: 18 }],
            },
            {
              id: "screw",
              name: "起重丝杠",
              en: "Lead Screw",
              role: "螺旋升降",
              material: "45 钢",
              explode: [0, 175, 0],
              stage: [0.15, 0.5],
              spin: true,
              primitives: [
                { kind: "cyl", axis: "y", c: [0, 130, 0], r: 15, len: 140 },
                { kind: "thread", axis: "y", c: [0, 125, 0], rInner: 15, rOuter: 18.5, pitch: 8, len: 110 },
                { kind: "rod", a: [-70, 190, 0], b: [70, 190, 0], r: 5 },
              ],
            },
          ],
        };
      },
    },
  });

  // 1. Built-in coupling assembly on paper theme
  const builtInOut = await provider({ prompt: "弹性柱销联轴器", view: "all", theme: "paper" }, { orderId: "101" });
  assert.equal(builtInOut.unitsUsed, 1);
  const builtInSvgs = builtInOut.result.artifacts.filter(a => a.mime === "image/svg+xml");
  assert.equal(builtInSvgs.length, 3);
  for (const s of builtInSvgs) {
    const svgText = Buffer.from(s.base64, "base64").toString("utf8");
    assert.match(svgText, /^<svg\b/);
    assert.match(svgText, /<\/svg>\s*$/);
    assert.doesNotMatch(svgText, /\bNaN\b/);
    assert.match(svgText, /GW-CP-00/);
  }
  assert.equal(builtInOut.result.artifacts.filter(a => a.name.endsWith(".ts") || a.name.endsWith(".tsx")).length, 2);

  // 2. LLM-designed assembly on blueprint theme with XML special characters
  const customOut = await provider({ prompt: "画一台螺旋千斤顶", view: "all", theme: "blueprint" }, { orderId: "102" });
  const customSvgs = customOut.result.artifacts.filter(a => a.mime === "image/svg+xml");
  assert.equal(customSvgs.length, 3);
  const sectionSvg = Buffer.from(customSvgs[1].base64, "base64").toString("utf8");
  assert.match(sectionSvg, /<pattern id="hatch-0"/);
  assert.match(sectionSvg, /GW-SJ-09/);
  assert.match(sectionSvg, /&lt;A&amp;B&gt;/);
  assert.match(sectionSvg, /&lt;Base&gt;/);
  assert.doesNotMatch(sectionSvg, /\bNaN\b/);
});

test("createProviders 内置 wordlink-license 处理函数并交付带 SHA-256 指纹的 JSON 授权凭证", async () => {
  const providers = createProviders({});
  const out = await providers["wordlink-license"]({}, {
    orderId: "88",
    listing: { id: "wordlink-weights-license", fingerprint: "0xabc123" },
  });
  assert.equal(out.unitsUsed, 1);
  assert.equal(out.result.fingerprint, "0xabc123");
  assert.equal(out.result.artifacts.length, 1);
  assert.equal(out.result.artifacts[0].mime, "application/json");
  const parsed = JSON.parse(out.result.artifacts[0].text);
  assert.equal(parsed.licenseId, "WL-LIC-88");
  assert.equal(parsed.fingerprint, "0xabc123");
});

test("createLLM 对 DeepSeek 结构化 JSON 请求禁用长思考并支持 400 回退", async () => {
  const prevFetch = globalThis.fetch;
  const bodies = [];
  try {
    globalThis.fetch = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: "{\"ok\":true}" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const llm = createLLM({ LLM_API_KEY: "test-key", LLM_BASE_URL: "https://api.deepseek.com", LLM_MODEL: "deepseek-flash" });
    const parsed = await llm.json({ system: "sys", user: "usr", maxTokens: 2048 });
    assert.deepEqual(parsed, { ok: true });
    assert.deepEqual(bodies[0].thinking, { type: "disabled" });
    assert.equal(bodies[0].max_tokens, 2048);

    // HTTP 400 fallback strips `thinking` and retries cleanly
    let attempt = 0;
    globalThis.fetch = async (_url, init) => {
      attempt += 1;
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (attempt === 1) return new Response("unsupported param: thinking", { status: 400 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "```json\n{\"ok\":2}\n```" } }] }), { status: 200 });
    };
    const retried = await llm.json({ system: "sys", user: "usr" });
    assert.deepEqual(retried, { ok: 2 });
    assert.equal(attempt, 2);
    assert.equal("thinking" in bodies[1], true);
    assert.equal("thinking" in bodies[2], false);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
