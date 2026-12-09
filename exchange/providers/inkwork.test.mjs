import assert from "node:assert/strict";
import { test } from "node:test";
import { compileAssemblySpec, createInkworkProvider, normalizeInkworkInput } from "./inkwork.mjs";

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
