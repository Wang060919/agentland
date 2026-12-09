// Inkwork (格物) 3D mechanical engineering drawing provider for `inkwork-drawing`.
//
// Pipeline (follows mechanical-drawing SKILL.md):
//   1. Parse natural-language prompt + view ("all" | "three-view" | "section" | "exploded") + theme ("paper" | "blueprint").
//   2. Either select a built-in reference assembly (coupling / macbook / model3) when explicitly asked for without
//      custom constraints, OR ask the shared LLM to design a parametric 3D multi-part assembly in raw millimetres (mm)
//      using Inkwork's kit primitives (hollow Turn/tube/cone, spur gears, square threads, coil springs, bolt/planet
//      rings, shafts, housings) symmetric across z = 0 so the section cut reveals internal meshing parts.
//   3. Deterministically compile & validate `data.ts` + `index.tsx` (computing exact 3D bounds, `unit ≈ 9.5 / maxSpan`,
//      low-elevation perspective camera, and exploded bounding framing so parts never fly out of frame).
//   4. Render genuine 3D WebGL engineering line-art sheets (first-angle three-view with hidden lines & title block,
//      45° cross-section with hatching, and numbered exploded assembly) via a warm local Inkwork Vite studio + headless
//      Chromium over CDP, returning PNG + TSX/TS artifacts and a Markdown engineering specification & BOM.

import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { renderInkworkSvgViews } from "./inkwork-svg.mjs";

const CHROME_CANDIDATES = [
  process.env.GEWU_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

const INKWORK_REPO_CANDIDATES = (env = {}) => {
  if ("INKWORK_ROOT" in env) return [env.INKWORK_ROOT].filter(Boolean);
  return [
    process.env.INKWORK_ROOT,
    path.join(homedir(), "Desktop", "gewu-机械制图"),
    path.join(homedir(), "inkwork-mechanical-drawing"),
    path.join(homedir(), "Desktop", "inkwork-mechanical-drawing"),
  ].filter(Boolean);
};

const SKIP_COPY = new Set(["node_modules", "dist", ".git", ".DS_Store", "tsconfig.app.tsbuildinfo"]);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Extract `{ prompt, view, theme }` from any caller shape (`{ prompt }`, `{ part, view }`, `{ payload: {...} }`). */
export function normalizeInkworkInput(raw) {
  const inner = raw && typeof raw === "object" && !Array.isArray(raw) && raw.payload && typeof raw.payload === "object"
    ? { ...raw, ...raw.payload }
    : (typeof raw === "string" ? { prompt: raw } : (raw ?? {}));

  const prompt = String(
    inner.prompt ?? inner.part ?? inner.machine ?? inner.idea ?? inner.task ?? inner.query ?? inner.description ?? "",
  ).trim();

  const rawView = String(inner.view ?? "all").trim().toLowerCase();
  const view = ["three-view", "3view", "drawing", "三视图"].includes(rawView) ? "three-view"
    : ["section", "cutaway", "剖视", "剖视图", "剖面", "剖面图"].includes(rawView) ? "section"
    : ["exploded", "explode", "爆炸", "爆炸图", "拆解", "装配"].includes(rawView) ? "exploded"
    : "all";

  const rawTheme = String(inner.theme ?? "").trim().toLowerCase();
  const theme = rawTheme === "paper" || /纸面|白底/.test(prompt) ? "paper"
    : rawTheme === "blueprint" || /蓝图/.test(prompt) ? "blueprint"
    : "blueprint";

  return { prompt, view, theme };
}

const BUILTIN_MATCHERS = [
  {
    id: "coupling",
    re: /^(画|做|生成|来)?(一[台个套张幅])?(弹性)?(柱销)?联轴器(的)?(机械图|工程图|三视图|剖视图|剖面图|爆炸图|装配图)?$/i,
    enRe: /^(draw|make|generate)?\s*(a\s+)?(flexible\s+|pin\s+)?coupling(\s+(drawing|blueprint|exploded\s+view|section))?$/i,
    meta: {
      name: "弹性柱销联轴器",
      en: "Pin Coupling",
      drawingNo: "GW-CP-00",
      scale: "1 : 2",
      principle: "两个半联轴器分别装在主动轴和从动轴上，用一圈带橡胶弹性套的柱销相连传递转矩；弹性套缓冲吸振并补偿微量轴线偏移。",
      parts: [
        { index: 1, name: "主动轴", en: "Input Shaft", role: "输入转矩", material: "45 钢" },
        { index: 2, name: "从动轴", en: "Output Shaft", role: "输出转矩", material: "45 钢" },
        { index: 3, name: "平键", en: "Keys", role: "周向定位", material: "45 钢（A 型键）" },
        { index: 4, name: "主动半联轴器", en: "Driving Half", role: "带柱销主动盘", material: "HT200 灰铸铁" },
        { index: 5, name: "从动半联轴器", en: "Driven Half", role: "受载从动盘", material: "HT200 灰铸铁" },
        { index: 6, name: "柱销", en: "Pins", role: "剪切传力 · 6 根", material: "45 钢" },
        { index: 7, name: "弹性套", en: "Rubber Sleeves", role: "缓冲吸振", material: "耐油橡胶" },
      ],
    },
    spec: {
      name: "弹性柱销联轴器",
      en: "Pin Coupling",
      drawingNo: "GW-CP-00",
      scale: "1 : 2",
      spinAxis: "x",
      principle: "两个半联轴器分别装在主动轴和从动轴上，用一圈带橡胶弹性套的柱销相连传递转矩；弹性套缓冲吸振并补偿微量轴线偏移。",
      parts: [
        { id: "driving-half", name: "主动半联轴器", en: "Driving Half", role: "带柱销主动盘", material: "HT200 灰铸铁", explode: [0, 0, 0], stage: [1, 1], primitives: [{ kind: "tube", axis: "x", h0: -48, h1: -6, rOuter: 86, rInner: 24 }] },
        { id: "input-shaft", name: "主动轴", en: "Input Shaft", role: "输入转矩", material: "45 钢", explode: [-130, 0, 0], stage: [0.3, 0.7], spin: true, primitives: [{ kind: "cyl", axis: "x", c: [-75, 0, 0], r: 22, len: 135 }] },
        { id: "key-in", name: "平键", en: "Keys", role: "周向定位", material: "45 钢（A 型键）", explode: [-90, 48, 0], stage: [0.1, 0.4], primitives: [{ kind: "box", c: [-28, 22, 0], s: [34, 8, 8] }] },
        { id: "driven-half", name: "从动半联轴器", en: "Driven Half", role: "受载从动盘", material: "HT200 灰铸铁", explode: [110, 0, 0], stage: [0.5, 0.9], primitives: [{ kind: "tube", axis: "x", h0: 6, h1: 48, rOuter: 86, rInner: 24 }] },
        { id: "pins", name: "柱销", en: "Pins", role: "剪切传力 · 6 根", material: "45 钢", explode: [55, 0, 0], stage: [0.2, 0.55], primitives: [{ kind: "ring_cyl", axis: "x", c: [0, 0, 0], ringR: 58, count: 6, partR: 7, len: 74 }] },
        { id: "sleeves", name: "弹性套", en: "Rubber Sleeves", role: "缓冲吸振", material: "耐油橡胶", explode: [28, 0, 0], stage: [0.35, 0.7], primitives: [{ kind: "ring_cyl", axis: "x", c: [18, 0, 0], ringR: 58, count: 6, partR: 11, len: 32 }] },
        { id: "output-shaft", name: "从动轴", en: "Output Shaft", role: "输出转矩", material: "45 钢", explode: [185, 0, 0], stage: [0.15, 0.5], spin: true, primitives: [{ kind: "cyl", axis: "x", c: [75, 0, 0], r: 22, len: 135 }] },
      ],
    },
  },
  {
    id: "macbook",
    re: /^(画|做|生成|来)?(一[台个套张幅])?(macbook(\s*pro)?|笔记本电脑)(的)?(机械图|工程图|三视图|剖视图|爆炸图|拆解图)?$/i,
    enRe: /^(draw|make|generate)?\s*(a\s+)?(macbook(\s+pro)?|laptop)(\s+(drawing|blueprint|exploded\s+view|section))?$/i,
    meta: {
      name: "MacBook Pro 14\" 分层装配体",
      en: "MacBook Pro 14\" Unibody Stack",
      drawingNo: "GW-MB-00",
      scale: "1 : 2",
      principle: "CNC 一体成型铝合金机身内按热区与电池区分层排布主板、双离心散热风扇、热管、扬声器与六芯电池组，背光键盘与视网膜屏幕转轴闭合。",
      parts: [
        { index: 1, name: "一体成型下壳", en: "Unibody Enclosure", role: "承力结构主腔", material: "6000 系再生铝合金" },
        { index: 2, name: "六芯锂电池组", en: "Battery Cells", role: "储能供电", material: "锂离子软包电芯" },
        { index: 3, name: "主逻辑板与 SoC", en: "Logic Board", role: "计算核心", material: "高密度多层 PCB" },
        { index: 4, name: "双离心散热模组", en: "Dual Blowers & Heatpipe", role: "导热排风", material: "纯铜热管 + 液晶聚合物叶轮" },
        { index: 5, name: "显示屏总成", en: "Display Assembly", role: "Mini-LED 显示与转轴", material: "铝合金上盖 + 光学叠层" },
        { index: 6, name: "铝合金底盖", en: "Bottom Case", role: "底部封闭与进出风槽", material: "阳极氧化铝合金" },
      ],
    },
    spec: {
      name: "MacBook Pro 14\" 分层装配体",
      en: "MacBook Pro 14\" Unibody Stack",
      drawingNo: "GW-MB-00",
      scale: "1 : 2",
      spinAxis: "y",
      principle: "CNC 一体成型铝合金机身内按热区与电池区分层排布主板、双离心散热风扇、热管、扬声器与六芯电池组，背光键盘与视网膜屏幕转轴闭合。",
      parts: [
        { id: "unibody", name: "一体成型下壳", en: "Unibody Enclosure", role: "承力结构主腔", material: "6000 系再生铝合金", explode: [0, 0, 0], stage: [1, 1], primitives: [{ kind: "box", c: [0, 0, 0], s: [312, 12, 220] }] },
        { id: "battery", name: "六芯锂电池组", en: "Battery Cells", role: "储能供电", material: "锂离子软包电芯", explode: [0, -45, 35], stage: [0.45, 0.85], primitives: [{ kind: "box", c: [0, -2, 52], s: [215, 7, 78] }] },
        { id: "logic-board", name: "主逻辑板与 SoC", en: "Logic Board", role: "计算核心", material: "高密度多层 PCB", explode: [0, -55, -20], stage: [0.35, 0.75], primitives: [{ kind: "box", c: [0, 1, -46], s: [200, 6, 68] }] },
        { id: "cooling", name: "双离心散热模组", en: "Dual Blowers & Heatpipe", role: "导热排风", material: "纯铜热管 + LCP", explode: [0, -85, -35], stage: [0.25, 0.65], primitives: [{ kind: "tube", axis: "y", h0: -3, h1: 5, rOuter: 26, rInner: 10, p: [-72, 0, -52] }, { kind: "tube", axis: "y", h0: -3, h1: 5, rOuter: 26, rInner: 10, p: [72, 0, -52] }, { kind: "rod", a: [-72, 2, -52], b: [72, 2, -52], r: 4 }] },
        { id: "display", name: "显示屏总成", en: "Display Assembly", role: "Mini-LED 显示与转轴", material: "铝合金上盖 + 光学叠层", explode: [0, 130, -30], stage: [0.1, 0.5], primitives: [{ kind: "box", c: [0, 11, 0], s: [312, 5, 220] }] },
        { id: "bottom-case", name: "铝合金底盖", en: "Bottom Case", role: "底部封闭与进出风槽", material: "阳极氧化铝合金", explode: [0, -145, 0], stage: [0.05, 0.35], primitives: [{ kind: "box", c: [0, -9, 0], s: [310, 4, 218] }] },
      ],
    },
  },
];

function matchBuiltin(prompt) {
  const clean = prompt.replace(/[。！!？?，,\s]+/g, " ").trim();
  for (const b of BUILTIN_MATCHERS) {
    if (b.re.test(clean.replace(/\s+/g, "")) || b.enRe.test(clean)) return b;
  }
  return null;
}

const SYSTEM_PROMPT = `你是 Inkwork（格物）3D 机械制图引擎的总工程师。用户给出一句中文或英文机械制图需求，你要设计一台结构真实、可沿 z=0 剖视看到内部配合零件、可按装配逆序爆炸拆解的 3D 机械装配体 JSON。

### 铁律（严格遵守）
1. **统一毫米单位（mm）**：所有尺寸和坐标一律用毫米（mm），整台机器总跨度建议在 120 mm ～ 800 mm 之间。绝对不要做任何缩放换算。
2. **坐标系与 z=0 剖视面**：
   - +x 朝右/朝前，+y 朝上，**左右对称面必须放在 z = 0**！
   - 渲染器剖视固定沿 z = 0 切掉 z > 0 的前半部分并画 45° 剖面线。因此：**外壳/机匣/缸体必须用空心件（tube / cone / 带内孔的 turn）且关于 z=0 对称包住内部零件**，切勿用实心圆柱把内部填死！
3. **零件分级与拆解（6～9 个零件）**：
   - 每个零件必须有真实机械功能、工程材料（如 HT250 灰铸铁、45 钢调质、20CrMnTi 渗碳齿轮钢、锡青铜 ZCuSn10P1、304 不锈钢、丁腈橡胶 NBR 等）和带具体尺寸/原理的中文说明。
   - 至少 1 个基座/壳体零件保持不动：\`explode: [0, 0, 0], stage: [1, 1]\`。
   - 其余零件沿其主轴线方向拆出（如轴向沿 x 拆 \`[-160,0,0]\` / \`[160,0,0]\`，或立式结构沿 y 拆 \`[0,140,0]\` / \`[0,-110,0]\`），\`stage: [a, b]\`（0≤a<b≤1）按“先拆外部端盖紧固件、再拆传动件、最后拆核心内件”安排。
4. **可用 3D 几何积木（每个零件含 1～5 个 primitives）**：
   - \`{"kind":"tube","axis":"y"|"x"|"z","h0":-60,"h1":60,"rOuter":55,"rInner":44}\`：空心圆筒/机壳/套筒/轴承圈（h0<h1 为沿 axis 轴向起止坐标，中心在原点偏移用 \`p:[x,y,z]\`）。
   - \`{"kind":"cone","axis":"y"|"x","h0":0,"h1":80,"r0":65,"r1":42,"thickness":10,"p":[0,0,0]}\`：空心锥壳/底座/喇叭口。
   - \`{"kind":"cyl","axis":"y"|"x"|"z","c":[x,y,z],"r":18,"r2":18,"len":120}\`：实心轴/销/活塞杆（r 为端半径，r2 可选锥度）。
   - \`{"kind":"box","c":[x,y,z],"s":[dx,dy,dz]}\`：底板/法兰块/平键/支座/阀体方腔（s 各边厚度不少于 6mm）。
   - \`{"kind":"gear","axis":"x"|"y"|"z","c":[x,y,z],"teeth":24,"pitchR":36,"addendum":3.5,"bore":12,"thickness":18}\`：真实渐开线直齿轮（带中心孔 bore）。
   - \`{"kind":"thread","axis":"y"|"x","c":[x,y,z],"rInner":14,"rOuter":18,"pitch":8,"len":110}\`：真实矩形螺纹丝杠（配一根同轴心实心芯轴 cyl 效果最佳）。
   - \`{"kind":"spring","axis":"y"|"x","c":[x,y,z],"radius":24,"wire":3.5,"len":70,"turns":6}\`：真实螺旋弹簧。
   - \`{"kind":"hoop","axis":"y"|"x"|"z","c":[x,y,z],"R":40,"r":4}\`：密封圈/O形圈/手轮外环。
   - \`{"kind":"ring_cyl","axis":"x"|"y","c":[x,y,z],"ringR":42,"count":6,"partR":5,"len":36}\`：沿圆周均布的一圈螺栓/柱销/行星轮轴/叶片轴。
   - \`{"kind":"ring_sphere","axis":"x"|"y","c":[x,y,z],"ringR":34,"count":10,"ballR":6.5}\`：沿圆周均布的一圈轴承钢球。
   - \`{"kind":"rod","a":[x1,y1,z1],"b":[x2,y2,z2],"r":6}\`：连接两点的圆杆/手柄/连杆。

只输出合法 JSON 对象，格式如下：
{
  "name": "中文机器名（如：螺旋千斤顶）",
  "en": "English Name (e.g. Screw Jack)",
  "subtitle": "装配体 · 全剖视 · 原理关键词",
  "summary": "N 种零件 · 一句话核心机械原理",
  "drawingNo": "GW-XX-01",
  "scale": "1 : 2",
  "spinAxis": "y",
  "principle": "2~3 句话讲清机械结构、传力路径与剖视看点",
  "parts": [
    {
      "id": "base",
      "name": "零件中文名",
      "en": "Part Name",
      "role": "4~8字功能",
      "material": "材料牌号",
      "description": "具体结构与设计原因（含尺寸配合说明）",
      "explode": [0, 0, 0],
      "stage": [1, 1],
      "spin": false,
      "primitives": [ ... ]
    }
  ]
}`;

const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const vec3 = (v, fallback = [0, 0, 0]) => (Array.isArray(v) && v.length >= 3
  ? [num(v[0], fallback[0]), num(v[1], fallback[1]), num(v[2], fallback[2])]
  : [...fallback]);
const axisOf = (v, fallback = "y") => (["x", "-x", "y", "-y", "z", "-z"].includes(String(v)) ? String(v).replace("-", "") : fallback);
const cleanId = (raw, idx) => {
  const s = String(raw ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24);
  return s && /^[a-z]/.test(s) ? s : `part-${idx}`;
};

/** Expand axis-local extent `[alongMin, alongMax]` and radial `r` around `center` into world `[min, max]`. */
function expandBounds(box, center, axis, a0, a1, radial) {
  const [cx, cy, cz] = center;
  const lo = Math.min(a0, a1), hi = Math.max(a0, a1), R = Math.abs(radial);
  const mins = axis === "x" ? [cx + lo, cy - R, cz - R] : axis === "z" ? [cx - R, cy - R, cz + lo] : [cx - R, cy + lo, cz - R];
  const maxs = axis === "x" ? [cx + hi, cy + R, cz + R] : axis === "z" ? [cx + R, cy + R, cz + hi] : [cx + R, cy + hi, cz + R];
  for (let i = 0; i < 3; i++) {
    box[0][i] = Math.min(box[0][i], mins[i]);
    box[1][i] = Math.max(box[1][i], maxs[i]);
  }
}

/**
 * Validate and compile an LLM JSON assembly spec into deterministic Inkwork `data.ts` + `index.tsx` source files,
 * computing exact 3D bounds, unit scaling, callout anchors and camera framing.
 */
export function compileAssemblySpec(rawSpec, machineId) {
  const name = String(rawSpec?.name || "机械装配体").slice(0, 40);
  const en = String(rawSpec?.en || "Mechanical Assembly").slice(0, 60);
  const spinAxis = axisOf(rawSpec?.spinAxis, "y");
  const drawingNo = /^GW-[A-Z0-9-]{2,12}$/i.test(String(rawSpec?.drawingNo ?? ""))
    ? String(rawSpec.drawingNo).toUpperCase()
    : `GW-${machineId.slice(-4).toUpperCase()}-01`;
  const scale = String(rawSpec?.scale || "1 : 2").slice(0, 12);
  const principle = String(rawSpec?.principle || rawSpec?.summary || `${name}（${en}）三维工程装配、z=0 剖视与爆炸拆解图。`).slice(0, 500);

  const rawParts = Array.isArray(rawSpec?.parts) && rawSpec.parts.length >= 2 ? rawSpec.parts.slice(0, 14) : null;
  if (!rawParts) throw new Error("模型未能生成有效的零件列表 / LLM did not return valid assembly parts");

  const usedIds = new Set();
  const bounds = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
  const parts = [];

  for (let i = 0; i < rawParts.length; i++) {
    const rp = rawParts[i] ?? {};
    let id = cleanId(rp.id, i + 1);
    while (usedIds.has(id)) id = `${id}-${i + 1}`;
    usedIds.add(id);

    const pBox = [[Infinity, Infinity, Infinity], [-Infinity, -Infinity, -Infinity]];
    const prims = [];
    const list = Array.isArray(rp.primitives) ? rp.primitives.slice(0, 8) : [];

    for (let k = 0; k < list.length; k++) {
      const p = list[k] ?? {};
      const kind = String(p.kind ?? "").toLowerCase();
      const ax = axisOf(p.axis, spinAxis);
      const key = `${machineId}-${id}-${k}`;

      if (kind === "tube") {
        const pos = vec3(p.p ?? p.c, [0, 0, 0]);
        const h0 = num(p.h0, -40), h1 = num(p.h1, 40);
        const rOuter = Math.max(6, Math.abs(num(p.rOuter ?? p.r, 40)));
        const rInner = Math.max(2, Math.min(rOuter - 3, Math.abs(num(p.rInner, rOuter * 0.75))));
        expandBounds(pBox, pos, ax, h0, h1, rOuter);
        prims.push({ kind: "tube", key, ax, pos, h0: Math.min(h0, h1), h1: Math.max(h0, h1 === h0 ? h0 + 20 : h1), rOuter, t: rOuter - rInner });
      } else if (kind === "cone") {
        const pos = vec3(p.p ?? p.c, [0, 0, 0]);
        const h0 = num(p.h0, 0), h1 = num(p.h1, 60);
        const r0 = Math.max(8, Math.abs(num(p.r0, 55))), r1 = Math.max(6, Math.abs(num(p.r1, 35)));
        const t = Math.max(3, Math.min(Math.min(r0, r1) - 2, Math.abs(num(p.thickness ?? p.t, 8))));
        expandBounds(pBox, pos, ax, h0, h1, Math.max(r0, r1));
        prims.push({ kind: "cone", key, ax, pos, h0, h1: h1 === h0 ? h0 + 30 : h1, r0, r1, t });
      } else if (kind === "cyl") {
        const c = vec3(p.c ?? p.p, [0, 0, 0]);
        const r = Math.max(2, Math.abs(num(p.r, 14)));
        const r2 = Math.max(2, Math.abs(num(p.r2, r)));
        const len = Math.max(4, Math.abs(num(p.len ?? p.h, 60)));
        expandBounds(pBox, c, ax, -len / 2, len / 2, Math.max(r, r2));
        prims.push({ kind: "cyl", ax, c, r, r2, len });
      } else if (kind === "box") {
        const c = vec3(p.c ?? p.p, [0, 0, 0]);
        const s = vec3(p.s, [40, 20, 40]).map(v => Math.max(4, Math.abs(v)));
        for (let d = 0; d < 3; d++) {
          pBox[0][d] = Math.min(pBox[0][d], c[d] - s[d] / 2);
          pBox[1][d] = Math.max(pBox[1][d], c[d] + s[d] / 2);
        }
        prims.push({ kind: "box", c, s });
      } else if (kind === "gear") {
        const c = vec3(p.c ?? p.p, [0, 0, 0]);
        const teeth = Math.max(8, Math.min(72, Math.round(num(p.teeth, 20))));
        const pitchR = Math.max(10, Math.abs(num(p.pitchR ?? p.r, 30)));
        const addendum = Math.max(1.5, Math.min(pitchR * 0.25, Math.abs(num(p.addendum, Math.max(2.5, pitchR / teeth * 2.2)))));
        const bore = Math.max(3, Math.min(pitchR - addendum * 2 - 2, Math.abs(num(p.bore, pitchR * 0.32))));
        const thickness = Math.max(5, Math.abs(num(p.thickness ?? p.len, 14)));
        expandBounds(pBox, c, ax, -thickness / 2, thickness / 2, pitchR + addendum);
        prims.push({ kind: "gear", key, ax, c, teeth, pitchR, addendum, bore, thickness });
      } else if (kind === "thread") {
        const c = vec3(p.c ?? p.p, [0, 0, 0]);
        const rInner = Math.max(4, Math.abs(num(p.rInner, 14)));
        const rOuter = Math.max(rInner + 2, Math.abs(num(p.rOuter, rInner + 4)));
        const len = Math.max(16, Math.abs(num(p.len, 90)));
        const pitch = Math.max(4, Math.min(len / 2.5, Math.abs(num(p.pitch, 8))));
        expandBounds(pBox, c, ax, -len / 2, len / 2, rOuter);
        prims.push({ kind: "thread", key, ax, c, rInner, rOuter, pitch, len });
      } else if (kind === "spring") {
        const c = vec3(p.c ?? p.p, [0, 0, 0]);
        const radius = Math.max(6, Math.abs(num(p.radius ?? p.R, 22)));
        const wire = Math.max(1.5, Math.min(radius * 0.35, Math.abs(num(p.wire ?? p.r, 3))));
        const len = Math.max(12, Math.abs(num(p.len, 60)));
        const turns = Math.max(3, Math.min(16, Math.round(num(p.turns, 6))));
        expandBounds(pBox, c, ax, -len / 2, len / 2, radius + wire);
        prims.push({ kind: "spring", key, ax, c, radius, wire, len, turns });
      } else if (kind === "hoop") {
        const c = vec3(p.c ?? p.p, [0, 0, 0]);
        const R = Math.max(6, Math.abs(num(p.R ?? p.radius, 32)));
        const r = Math.max(1.5, Math.min(R * 0.4, Math.abs(num(p.r ?? p.tube, 3.5))));
        expandBounds(pBox, c, ax, -r, r, R + r);
        prims.push({ kind: "hoop", key, ax, c, R, r });
      } else if (kind === "ring_cyl") {
        const c = vec3(p.c ?? p.p, [0, 0, 0]);
        const ringR = Math.max(8, Math.abs(num(p.ringR ?? p.R, 36)));
        const count = Math.max(3, Math.min(24, Math.round(num(p.count, 6))));
        const partR = Math.max(2, Math.abs(num(p.partR ?? p.r, 4.5)));
        const len = Math.max(4, Math.abs(num(p.len, 28)));
        expandBounds(pBox, c, ax, -len / 2, len / 2, ringR + partR);
        prims.push({ kind: "ring_cyl", ax, c, ringR, count, partR, len });
      } else if (kind === "ring_sphere") {
        const c = vec3(p.c ?? p.p, [0, 0, 0]);
        const ringR = Math.max(8, Math.abs(num(p.ringR ?? p.R, 30)));
        const count = Math.max(4, Math.min(24, Math.round(num(p.count, 8))));
        const ballR = Math.max(2, Math.abs(num(p.ballR ?? p.r, 5.5)));
        expandBounds(pBox, c, ax, -ballR, ballR, ringR + ballR);
        prims.push({ kind: "ring_sphere", ax, c, ringR, count, ballR });
      } else if (kind === "rod") {
        const a = vec3(p.a, [-30, 0, 0]), b = vec3(p.b, [30, 0, 0]);
        const r = Math.max(2, Math.abs(num(p.r, 5)));
        if (Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) >= 2) {
          for (let d = 0; d < 3; d++) {
            pBox[0][d] = Math.min(pBox[0][d], a[d] - r, b[d] - r);
            pBox[1][d] = Math.max(pBox[1][d], a[d] + r, b[d] + r);
          }
          prims.push({ kind: "rod", a, b, r });
        }
      }
    }

    if (!prims.length) continue;

    for (let d = 0; d < 3; d++) {
      bounds[0][d] = Math.min(bounds[0][d], pBox[0][d]);
      bounds[1][d] = Math.max(bounds[1][d], pBox[1][d]);
    }

    const callout = [
      +((pBox[0][0] + pBox[1][0]) * 0.5 + (pBox[1][0] - pBox[0][0]) * 0.28).toFixed(1),
      +((pBox[0][1] + pBox[1][1]) * 0.5 + (pBox[1][1] - pBox[0][1]) * 0.25).toFixed(1),
      +Math.max(4, pBox[1][2] * 0.55).toFixed(1),
    ];

    const explode = vec3(rp.explode, [0, 0, 0]);
    const st0 = Math.max(0, Math.min(0.95, num(rp.stage?.[0], i === 0 ? 1 : (i - 1) / rawParts.length)));
    const st1 = rp.stage?.[0] === 1 && rp.stage?.[1] === 1 ? 1 : Math.max(st0 + 0.12, Math.min(1, num(rp.stage?.[1], st0 + 0.32)));

    parts.push({
      id,
      index: parts.length + 1,
      name: String(rp.name || `零件 ${parts.length + 1}`).slice(0, 24),
      en: String(rp.en || `Part ${parts.length + 1}`).slice(0, 36),
      role: String(rp.role || "结构配合").slice(0, 18),
      material: String(rp.material || "45 钢").slice(0, 24),
      description: String(rp.description || `${rp.name || "该零件"}参与整体传力与定位配合。`).slice(0, 200),
      explode: explode.map(v => +v.toFixed(1)),
      stage: explode.every(v => Math.abs(v) < 0.5) ? [1, 1] : [+st0.toFixed(2), +st1.toFixed(2)],
      spin: Boolean(rp.spin),
      callout,
      prims,
    });
  }

  if (parts.length < 2) throw new Error("生成的有效三维零件不足 2 个 / Generated fewer than 2 valid 3D parts");
  // Ensure at least one stationary base part and exploded offsets for the rest if the LLM forgot explode vectors
  if (parts.every(p => p.explode.every(v => Math.abs(v) < 1))) {
    const span = Math.max(80, bounds[1][1] - bounds[0][1], bounds[1][0] - bounds[0][0]);
    parts.forEach((p, idx) => {
      if (idx === 0) { p.explode = [0, 0, 0]; p.stage = [1, 1]; }
      else {
        const delta = Math.round((idx / parts.length) * span * 1.35);
        p.explode = spinAxis === "x" ? [delta, 0, 0] : [0, delta, 0];
        p.stage = [+(Math.max(0, (parts.length - 1 - idx) / parts.length)).toFixed(2), +(Math.min(1, (parts.length - idx + 0.4) / parts.length)).toFixed(2)];
      }
    });
  }

  const spanX = Math.max(20, bounds[1][0] - bounds[0][0]);
  const spanY = Math.max(20, bounds[1][1] - bounds[0][1]);
  const spanZ = Math.max(20, bounds[1][2] - bounds[0][2]);
  const maxSpan = Math.max(spanX, spanY, spanZ);
  // SKILL.md §6: unit ≈ 9.5 / maxSpan so the whole assembly sits at ~9.5 world units in the studio
  const unit = +(9.5 / maxSpan).toFixed(5);

  const cx = +((bounds[0][0] + bounds[1][0]) / 2).toFixed(1);
  const cy = +((bounds[0][1] + bounds[1][1]) / 2).toFixed(1);
  const cz = +((bounds[0][2] + bounds[1][2]) / 2).toFixed(1);

  // Exploded bounding box for camera.exploded framing so exploded parts never clip out of screen
  const expBox = [[...bounds[0]], [...bounds[1]]];
  for (const p of parts) {
    for (let d = 0; d < 3; d++) {
      expBox[0][d] = Math.min(expBox[0][d], bounds[0][d] + p.explode[d]);
      expBox[1][d] = Math.max(expBox[1][d], bounds[1][d] + p.explode[d]);
    }
  }
  const expSpan = Math.max(maxSpan, expBox[1][0] - expBox[0][0], expBox[1][1] - expBox[0][1], expBox[1][2] - expBox[0][2]);
  const expTarget = [
    +((expBox[0][0] + expBox[1][0]) / 2).toFixed(1),
    +((expBox[0][1] + expBox[1][1]) / 2).toFixed(1),
    +((expBox[0][2] + expBox[1][2]) / 2).toFixed(1),
  ];
  const expScale = +Math.max(1.35, Math.min(2.8, (expSpan / maxSpan) * 1.12)).toFixed(2);

  const subtitle = String(rawSpec?.subtitle || "装配体 · 全剖视 · 爆炸拆解").slice(0, 40);
  const summary = String(rawSpec?.summary || `${parts.length} 种零件 · 可剖视、可拆解、带第一角工程三视图`).slice(0, 80);

  const centreLine = spinAxis === "x"
    ? [[+(bounds[0][0] - maxSpan * 0.08).toFixed(1), cy, 0], [+(bounds[1][0] + maxSpan * 0.08).toFixed(1), cy, 0], +(Math.max(spanY, spanZ) * 0.45).toFixed(1)]
    : [[cx, +(bounds[0][1] - maxSpan * 0.08).toFixed(1), 0], [cx, +(bounds[1][1] + maxSpan * 0.08).toFixed(1), 0], +(Math.max(spanX, spanZ) * 0.45).toFixed(1)];

  const allIds = parts.map(p => p.id);
  const neighbours = Object.fromEntries(parts.map((p, idx) => [p.id, idx === 0 ? allIds : [p.id]]));
  const guides = parts.filter(p => p.explode.some(v => Math.abs(v) >= 1)).map(p => ({ stage: p.id, origin: [cx, cy, cz] }));

  const steps = [
    {
      title: "装配体",
      en: "Assembly",
      body: principle,
      state: { explode: 0, section: false, running: true, select: parts[Math.min(1, parts.length - 1)].id, focus: null },
    },
    {
      title: "z=0 全剖视",
      en: "Full Section",
      body: `沿 z=0 对称面剖开外层壳体，展示内部 ${parts.slice(1, 4).map(p => p.name).join("、")} 的同轴配合与传力关系。`,
      state: { explode: 0, section: true, running: false, select: parts[Math.min(1, parts.length - 1)].id, focus: null },
    },
    {
      title: "爆炸拆解",
      en: "Exploded Disassembly",
      body: `按装配逆序依次拆出 ${parts.filter(p => p.stage[0] < 1).map(p => p.name).join(" → ")}。`,
      state: { explode: 1, section: false, running: false, select: null, focus: null },
    },
  ];

  const camera = {
    target: [cx, cy, cz],
    // SKILL.md §6: offset length ~2.1× maxSpan, keep elevation moderate so side profiles stay crisp
    offset: [+(maxSpan * 1.15).toFixed(1), +(maxSpan * 0.82).toFixed(1), +(maxSpan * 1.78).toFixed(1)],
    orthoDistance: +(maxSpan * 3.8).toFixed(1),
    exploded: { target: expTarget, scale: expScale },
  };

  const partsDataCode = parts.map(({ callout: _c, prims: _p, spin: _s, ...pd }) => pd);
  const imp = (what, mod) => ["import", what, "from", `'${mod}';`].join(" ");

  const dataTs = `${imp("type { CameraDef, GuideDef, PartDef, StepDef, Vec3 }", "../types")}

/**
 * ${name} · ${en}
 * ${principle.replace(/\*\//g, "")}
 * 单位：毫米（mm），左右对称面 z = 0。
 */

export const PARTS: PartDef[] = ${JSON.stringify(partsDataCode, null, 2)};

export const NEIGHBOURS: Record<string, string[]> = ${JSON.stringify(neighbours, null, 2)};

export const GUIDES: GuideDef[] = ${JSON.stringify(guides, null, 2)};

export const CENTRE_LINES: Array<[Vec3, Vec3, number?]> = [
  ${JSON.stringify(centreLine)},
];

export const STEPS: StepDef[] = ${JSON.stringify(steps, null, 2)};

export const CAMERA: CameraDef = ${JSON.stringify(camera, null, 2)};
`;

  const camel = machineId.replace(/[^a-zA-Z0-9]/g, "_");
  const pascal = camel.charAt(0).toUpperCase() + camel.slice(1);

  const renderPrim = pr => {
    const j = v => JSON.stringify(v);
    switch (pr.kind) {
      case "tube":
        return `<Turn k=${j(pr.key)} profile={tube(${pr.rOuter}, ${pr.h0}, ${pr.h1}, ${pr.t})} p={${j(pr.pos)}} axis=${j(pr.ax)} />`;
      case "cone":
        return `<Turn k=${j(pr.key)} profile={cone(${pr.r0}, ${pr.r1}, ${pr.h0}, ${pr.h1}, ${pr.t})} p={${j(pr.pos)}} axis=${j(pr.ax)} />`;
      case "cyl":
        return `<Cyl c={${j(pr.c)}} r={${pr.r}} r2={${pr.r2}} len={${pr.len}} axis=${j(pr.ax)} />`;
      case "box":
        return `<Box c={${j(pr.c)}} s={${j(pr.s)}} />`;
      case "hoop":
        return `<Hoop k=${j(pr.key)} c={${j(pr.c)}} R={${pr.R}} r={${pr.r}} axis=${j(pr.ax)} />`;
      case "rod":
        return `<Rod a={${j(pr.a)}} b={${j(pr.b)}} r={${pr.r}} />`;
      case "gear": {
        // gearShape lies in XY and extrudes along +Z from 0..thickness; centre and orient onto `ax`
        const rot = pr.ax === "x" ? "[0, Math.PI / 2, 0]" : pr.ax === "y" ? "[-Math.PI / 2, 0, 0]" : "[0, 0, 0]";
        const off = pr.ax === "x" ? [-pr.thickness / 2, 0, 0] : pr.ax === "y" ? [0, -pr.thickness / 2, 0] : [0, 0, -pr.thickness / 2];
        const pos = [+(pr.c[0] + off[0]).toFixed(2), +(pr.c[1] + off[1]).toFixed(2), +(pr.c[2] + off[2]).toFixed(2)];
        return `<M clip geo={extrude(${j(pr.key)}, () => gearShape(${pr.teeth}, ${pr.pitchR}, ${pr.addendum}, ${pr.bore}), ${pr.thickness})} p={${j(pos)}} r={${rot}} />`;
      }
      case "thread": {
        // squareThread runs along local +Y from 0..len
        const off = pr.ax === "x" ? [pr.len / 2, 0, 0] : [0, -pr.len / 2, 0];
        const pos = pr.ax === "x"
          ? [+(pr.c[0] - pr.len / 2).toFixed(2), pr.c[1], pr.c[2]]
          : [pr.c[0], +(pr.c[1] - pr.len / 2).toFixed(2), pr.c[2]];
        return `<M clip geo={squareThread(${j(pr.key)}, ${pr.rInner}, ${pr.rOuter}, ${pr.pitch}, ${pr.len})} p={${j(pos)}} r={TO[${j(pr.ax)}]} />`;
      }
      case "spring": {
        const pos = pr.ax === "x"
          ? [+(pr.c[0] - pr.len / 2).toFixed(2), pr.c[1], pr.c[2]]
          : [pr.c[0], +(pr.c[1] - pr.len / 2).toFixed(2), pr.c[2]];
        return `<M clip geo={coil(${j(pr.key)}, ${pr.radius}, ${pr.wire}, ${pr.len}, ${pr.turns})} p={${j(pos)}} r={TO[${j(pr.ax)}]} />`;
      }
      case "ring_cyl": {
        const items = Array.from({ length: pr.count }, (_, idx) => {
          const a = (idx / pr.count) * Math.PI * 2;
          const pos = pr.ax === "x"
            ? [pr.c[0], +(pr.c[1] + Math.sin(a) * pr.ringR).toFixed(2), +(pr.c[2] + Math.cos(a) * pr.ringR).toFixed(2)]
            : [+(pr.c[0] + Math.cos(a) * pr.ringR).toFixed(2), pr.c[1], +(pr.c[2] + Math.sin(a) * pr.ringR).toFixed(2)];
          return `<Cyl c={${j(pos)}} r={${pr.partR}} len={${pr.len}} axis=${j(pr.ax)} seg={20} />`;
        });
        return items.join("\n        ");
      }
      case "ring_sphere": {
        const items = Array.from({ length: pr.count }, (_, idx) => {
          const a = (idx / pr.count) * Math.PI * 2;
          const pos = pr.ax === "x"
            ? [pr.c[0], +(pr.c[1] + Math.sin(a) * pr.ringR).toFixed(2), +(pr.c[2] + Math.cos(a) * pr.ringR).toFixed(2)]
            : [+(pr.c[0] + Math.cos(a) * pr.ringR).toFixed(2), pr.c[1], +(pr.c[2] + Math.sin(a) * pr.ringR).toFixed(2)];
          return `<M clip geo={sphere(${pr.ballR})} p={${j(pos)}} />`;
        });
        return items.join("\n        ");
      }
      default:
        return "";
    }
  };

  const partsJsx = parts.map(p => {
    const inner = p.prims.map(renderPrim).filter(Boolean).join("\n        ");
    const body = p.spin ? `<Spin>\n        ${inner}\n      </Spin>` : inner;
    return `      <Part id=${JSON.stringify(p.id)}>
        ${body}
        <Callout id=${JSON.stringify(p.id)} p={${JSON.stringify(p.callout)}} />
      </Part>`;
  }).join("\n");

  const indexTsx = `${imp("{ useRef, type ReactNode }", "react")}
${imp("{ useFrame }", "@react-three/fiber")}
${imp("* as THREE", "three")}
${imp("{ M, Part }", "../../scene/Part")}
${imp("{ Callout }", "../../scene/Overlay")}
${imp("{ coil, extrude, gearShape, sphere, squareThread }", "../../scene/geometry")}
${imp("{ useStudio }", "../../state")}
${imp("type { MachineDef }", "../types")}
${imp("{ Box, Cyl, Hoop, Rod, TO, Turn, cone, level, tube }", "../kit")}
${imp("{ CAMERA, CENTRE_LINES, GUIDES, NEIGHBOURS, PARTS, STEPS }", "./data")}

export const ${camel}Motion = { angle: 0 };

export function ${pascal}Driver() {
  useFrame((_, dt) => {
    if (useStudio.getState().running) ${camel}Motion.angle += Math.min(dt, 0.05) * 1.1;
  }, -1);
  return null;
}

function Spin({ children }: { children: ReactNode }) {
  const ref = useRef<THREE.Group>(null);
  useFrame(() => {
    if (ref.current) ref.current.rotation.${spinAxis} = ${camel}Motion.angle;
  });
  return <group ref={ref}>{children}</group>;
}

export function ${pascal}() {
  return (
    <group>
${partsJsx}
    </group>
  );
}

export const ${camel}: MachineDef = level({
  id: ${JSON.stringify(machineId)},
  unit: ${unit},
  bounds: ${JSON.stringify([[+bounds[0][0].toFixed(1), +bounds[0][1].toFixed(1), +bounds[0][2].toFixed(1)], [+bounds[1][0].toFixed(1), +bounds[1][1].toFixed(1), +bounds[1][2].toFixed(1)]])},
  name: ${JSON.stringify(name)},
  en: ${JSON.stringify(en)},
  subtitle: ${JSON.stringify(subtitle)},
  summary: ${JSON.stringify(summary)},
  drawingNo: ${JSON.stringify(drawingNo)},
  scale: ${JSON.stringify(scale)},
  parts: PARTS,
  boltSets: {},
  neighbours: NEIGHBOURS,
  guides: GUIDES,
  centreLines: CENTRE_LINES,
  steps: STEPS,
  camera: CAMERA,
  Model: ${pascal},
  Driver: ${pascal}Driver,
});
`;

  return {
    machineId,
    camel,
    name,
    en,
    subtitle,
    summary,
    drawingNo,
    scale,
    principle,
    spinAxis,
    bounds,
    unit,
    parts: parts.map(({ index, id, name: n, en: e, role, material, description, explode, stage }) => ({
      index, id, name: n, en: e, role, material, description, explode, stage,
    })),
    geometryParts: parts,
    dataTs,
    indexTsx,
  };
}

/** Format the engineering specification + BOM table in bilingual-friendly Markdown. */
export function formatEngineeringReport(meta, view, theme) {
  const viewText = view === "three-view" ? "第一角工程三视图"
    : view === "section" ? "z = 0 全剖视图"
    : view === "exploded" ? "分层爆炸拆解轴测图"
    : "第一角工程三视图 + z = 0 全剖视图 + 分层爆炸拆解图（全套）";
  const rows = meta.parts.map(p => `| ${p.index} | **${p.name}** (${p.en}) | ${p.role} | ${p.material} |`).join("\n");
  return [
    `## ${meta.name}（${meta.en}）`,
    `> **图号** \`${meta.drawingNo}\` · **比例** \`${meta.scale}\` · **图幅** ${viewText} · **配色** ${theme === "blueprint" ? "工程蓝图" : "白底墨线"}`,
    "",
    "### 结构与传动原理",
    meta.principle,
    "",
    "### 零件明细表（BOM）",
    "| 序号 | 零件名称 | 功能定位 | 工程材料 |",
    "| :---: | :--- | :--- | :--- |",
    rows,
  ].join("\n");
}

/** Manage the local Inkwork Vite studio + headless Chromium renderer, with built-in CAD SVG fallback. */
function createInkworkStudio({ stateDir, env = {} }) {
  const studioDir = path.join(stateDir, "studio");
  const registered = []; // [{ machineId, camel }]
  const compiledCache = new Map();
  let viteProc = null;
  let baseUrl = null;
  let bootPromise = null;

  function findSourceRepo() {
    for (const candidate of INKWORK_REPO_CANDIDATES(env)) {
      if (candidate && existsSync(path.join(candidate, "src/scene/ink.ts")) && existsSync(path.join(candidate, "package.json"))) {
        return candidate;
      }
    }
    return null;
  }

  function findNodeModules() {
    for (const candidate of INKWORK_REPO_CANDIDATES(env)) {
      const nm = candidate && path.join(candidate, "node_modules");
      if (nm && existsSync(path.join(nm, "vite/bin/vite.js")) && existsSync(path.join(nm, "three"))) return nm;
    }
    return null;
  }

  const hasExternalStudio = () => Boolean(findSourceRepo() && findNodeModules() && CHROME_CANDIDATES.find(p => existsSync(p)));
  const mode = () => (hasExternalStudio() ? "webgl-studio" : "builtin-cad");

  function syncIndexRegistry() {
    const imp = (what, mod) => ["import", what, "from", `'${mod}';`].join(" ");
    const imports = [
      imp("{ useStudio }", "../state"),
      imp("{ coupling }", "./coupling"),
      imp("{ macbook }", "./macbook"),
      imp("{ model3 }", "./model3"),
      ...registered.map(r => imp(`{ ${r.camel} }`, `./${r.machineId}`)),
      imp("type { MachineDef }", "./types"),
    ].join("\n");

    const customList = registered.map(r => r.camel).join(", ");
    const body = `${imports}

export const GROUPS: Array<{ name: string; machines: MachineDef[] }> = [
  { name: '生成装配体', machines: [${customList}] },
  { name: '基础机构', machines: [coupling] },
  { name: '日常器物', machines: [macbook] },
  { name: '大型装备', machines: [model3] },
];

export const MACHINES: MachineDef[] = GROUPS.flatMap((g) => g.machines);
const ALL: MachineDef[] = [...MACHINES];
export const allMachines = () => ALL;
if (typeof window !== 'undefined') {
  (window as unknown as { gewu: unknown }).gewu = { assemblies: () => ALL.map((m) => ({ id: m.id, parent: m.parent ?? null })) };
}
export const hasMachine = (id: string) => ALL.some((m) => m.id === id);
export function machineById(id: string): MachineDef { return ALL.find((m) => m.id === id) ?? MACHINES[0]; }
export function lineage(machine: MachineDef): MachineDef[] {
  const chain = [machine];
  while (chain[0].parent) chain.unshift(machineById(chain[0].parent));
  return chain;
}
export function currentMachine(): MachineDef { return machineById(useStudio.getState().machineId); }
export function useMachine(): MachineDef { return machineById(useStudio((s) => s.machineId)); }
`;
    writeFileSync(path.join(studioDir, "src/machines/index.ts"), body);
  }

  async function ensureRunning() {
    if (!hasExternalStudio()) return "builtin://inkwork-cad";
    if (baseUrl && viteProc && viteProc.exitCode === null) return baseUrl;
    if (bootPromise) return bootPromise;
    bootPromise = (async () => {
      const srcRepo = findSourceRepo();
      const nodeMods = findNodeModules();
      if (!srcRepo || !nodeMods) {
        throw new Error("本机未找到 Inkwork（格物）3D 引擎目录或依赖（需 ~/Desktop/gewu-机械制图 或 INKWORK_ROOT）");
      }
      if (!existsSync(path.join(studioDir, "src/scene/ink.ts"))) {
        mkdirSync(studioDir, { recursive: true });
        for (const entry of readdirSync(srcRepo)) {
          if (SKIP_COPY.has(entry)) continue;
          cpSync(path.join(srcRepo, entry), path.join(studioDir, entry), { recursive: true });
        }
      }
      const studioNm = path.join(studioDir, "node_modules");
      if (!existsSync(studioNm)) symlinkSync(nodeMods, studioNm, "dir");

      const port = await freePort();
      const viteBin = path.join(studioNm, "vite/bin/vite.js");
      viteProc = spawn(process.execPath, [viteBin, "--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
        cwd: studioDir,
        stdio: ["ignore", "ignore", "pipe"],
      });
      viteProc.unref?.();

      const url = `http://127.0.0.1:${port}`;
      let up = false;
      for (let i = 0; i < 40; i++) {
        try {
          const r = await fetch(url, { signal: AbortSignal.timeout(1000) });
          if (r.ok) { up = true; break; }
        } catch {}
        await sleep(200);
      }
      if (!up) {
        try { viteProc.kill("SIGKILL"); } catch {}
        viteProc = null;
        throw new Error("Inkwork 渲染服务启动超时 / Inkwork Vite studio failed to start");
      }
      baseUrl = url;
      return url;
    })().finally(() => { bootPromise = null; });
    return bootPromise;
  }

  function installMachine(compiled) {
    if (compiled?.machineId) {
      compiledCache.delete(compiled.machineId);
      compiledCache.set(compiled.machineId, compiled);
      while (compiledCache.size > 32) {
        const oldest = compiledCache.keys().next().value;
        compiledCache.delete(oldest);
      }
    }
    if (!hasExternalStudio() || !existsSync(path.join(studioDir, "src/machines"))) return;
    const dir = path.join(studioDir, "src/machines", compiled.machineId);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "data.ts"), compiled.dataTs);
    writeFileSync(path.join(dir, "index.tsx"), compiled.indexTsx);
    const existing = registered.findIndex(r => r.machineId === compiled.machineId);
    if (existing >= 0) registered.splice(existing, 1);
    registered.push({ machineId: compiled.machineId, camel: compiled.camel });
    while (registered.length > 16) {
      const old = registered.shift();
      if (old) rmSync(path.join(studioDir, "src/machines", old.machineId), { recursive: true, force: true });
    }
    syncIndexRegistry();
  }

  async function captureViews({ machineId, view, theme }) {
    const compiled = compiledCache.get(machineId);
    if (!hasExternalStudio()) {
      return renderInkworkSvgViews({ compiled, view, theme });
    }
    try {
      return await captureWebglViews({ machineId, view, theme });
    } catch (err) {
      if (compiled) return renderInkworkSvgViews({ compiled, view, theme });
      throw err;
    }
  }

  async function captureWebglViews({ machineId, view, theme }) {
    const chrome = CHROME_CANDIDATES.find(p => existsSync(p));
    if (!chrome) throw new Error("未检测到 Chromium / Chrome 浏览器，无法执行 WebGL 工程制图渲染");
    const url = await ensureRunning();
    const debugPort = await freePort();
    const profileDir = mkdtempSync(path.join(tmpdir(), "inkwork-cdp-"));

    const proc = spawn(chrome, [
      "--headless=new",
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${debugPort}`,
      "--use-gl=angle",
      "--enable-webgl",
      "--ignore-gpu-blocklist",
      "--hide-scrollbars",
      "--window-size=1440,900",
      "about:blank",
    ], { stdio: "ignore" });

    let ws = null;
    try {
      let target = null;
      for (let i = 0; i < 45 && !target; i++) {
        try {
          const list = await (await fetch(`http://127.0.0.1:${debugPort}/json`, { signal: AbortSignal.timeout(800) })).json();
          target = list.find(t => t.type === "page");
        } catch {}
        if (!target) await sleep(180);
      }
      if (!target?.webSocketDebuggerUrl) throw new Error("无法连接无头浏览器渲染通道 / CDP connection failed");

      ws = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((resolve, reject) => {
        ws.addEventListener("open", resolve, { once: true });
        ws.addEventListener("error", reject, { once: true });
      });

      let seq = 0;
      const pending = new Map();
      const pageErrors = [];
      ws.addEventListener("message", ev => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
        if (msg.method === "Runtime.exceptionThrown") {
          pageErrors.push(msg.params?.exceptionDetails?.exception?.description ?? msg.params?.exceptionDetails?.text ?? "runtime error");
        }
      });

      const send = (method, params = {}) => new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout on ${method}`)); }, 20_000);
        pending.set(id, res => { clearTimeout(timer); resolve(res); });
        ws.send(JSON.stringify({ id, method, params }));
      });
      const evaluate = async expression => (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result?.result?.value;

      await send("Runtime.enable");
      await send("Page.enable");
      await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1.5, mobile: false });
      await send("Page.navigate", { url: `${url}/?n=${encodeURIComponent(machineId)}#${encodeURIComponent(machineId)}` });

      // Wait for Inkwork canvas & modules to mount
      let ready = false;
      for (let i = 0; i < 40; i++) {
        const ok = await evaluate(`Boolean(document.querySelector('.stage canvas') && window.gewu?.assemblies?.().some(a => a.id === ${JSON.stringify(machineId)}))`);
        if (ok) { ready = true; break; }
        await sleep(250);
      }
      if (!ready) {
        throw new Error(`Inkwork 场景加载失败${pageErrors.length ? `：${pageErrors[0].split("\n")[0]}` : ""}`);
      }

      await evaluate(`(async () => {
        try { localStorage.setItem('gewu-catalogue-seen', '1'); } catch {}
        const { useTheme } = await import('/src/theme.ts');
        useTheme.getState().set(${JSON.stringify(theme)});
        await document.fonts?.ready;
      })()`);
      await sleep(500);

      const wanted = view === "all" ? ["three-view", "section", "exploded"] : [view];
      const shots = [];

      for (const mode of wanted) {
        if (mode === "three-view") {
          await evaluate(`(async () => {
            const { useStudio, motion } = await import('/src/state.ts');
            const { SECTION_PLANE } = await import('/src/scene/Part.tsx');
            motion.explodeRate = 100;
            motion.explode = 0;
            SECTION_PLANE.constant = 100;
            useStudio.getState().set({
              machineId: ${JSON.stringify(machineId)},
              view: 'drawing',
              explode: 0,
              section: false,
              running: false,
              hiddenLines: true,
              projection: true,
              selected: null,
              hovered: null,
              focus: null,
              viewNonce: useStudio.getState().viewNonce + 1,
            });
          })()`);
          await sleep(1100);
          const png = (await send("Page.captureScreenshot", { format: "png" })).result?.data;
          if (png) shots.push({ name: `${machineId}-three-view.png`, label: "第一角工程三视图", base64: png });
        } else if (mode === "section") {
          await evaluate(`(async () => {
            const { useStudio, motion } = await import('/src/state.ts');
            const { SECTION_PLANE } = await import('/src/scene/Part.tsx');
            motion.explodeRate = 100;
            motion.explode = 0;
            useStudio.getState().set({
              machineId: ${JSON.stringify(machineId)},
              view: 'perspective',
              explode: 0,
              section: true,
              sectionDepth: 0.5,
              running: false,
              labels: true,
              selected: null,
              hovered: null,
              focus: null,
              viewNonce: useStudio.getState().viewNonce + 1,
            });
            SECTION_PLANE.constant = 0;
          })()`);
          await sleep(1300);
          await evaluate(`(async () => {
            const { SECTION_PLANE } = await import('/src/scene/Part.tsx');
            SECTION_PLANE.constant = 0;
          })()`);
          await sleep(250);
          const png = (await send("Page.captureScreenshot", { format: "png" })).result?.data;
          if (png) shots.push({ name: `${machineId}-section.png`, label: "z=0 剖视图", base64: png });
        } else if (mode === "exploded") {
          await evaluate(`(async () => {
            const { useStudio, motion } = await import('/src/state.ts');
            const { SECTION_PLANE } = await import('/src/scene/Part.tsx');
            motion.explodeRate = 100;
            motion.explode = 1;
            SECTION_PLANE.constant = 100;
            useStudio.getState().set({
              machineId: ${JSON.stringify(machineId)},
              view: 'perspective',
              explode: 1,
              section: false,
              running: false,
              labels: true,
              selected: null,
              hovered: null,
              focus: null,
              viewNonce: useStudio.getState().viewNonce + 1,
            });
          })()`);
          await sleep(1300);
          const png = (await send("Page.captureScreenshot", { format: "png" })).result?.data;
          if (png) shots.push({ name: `${machineId}-exploded.png`, label: "分层爆炸拆解图", base64: png });
        }
      }
      return shots;
    } finally {
      try { ws?.close(); } catch {}
      try { proc.kill("SIGKILL"); } catch {}
      try { rmSync(profileDir, { recursive: true, force: true }); } catch {}
    }
  }

  function close() {
    if (viteProc && viteProc.exitCode === null) {
      try { viteProc.kill("SIGTERM"); } catch {}
    }
    viteProc = null;
    baseUrl = null;
  }

  process.once("exit", close);
  return { mode, ensureRunning, installMachine, captureViews, close };
}

async function askLLMJson(env, { system, user }) {
  if (env.llm?.json) return env.llm.json({ system, user, timeoutMs: 45_000, maxTokens: 4096 });
  const key = env.LLM_API_KEY;
  if (!key) throw new Error("未配置大模型密钥（LLM_API_KEY），无法根据提示词生成自定义三维机械装配体");
  const base = String(env.LLM_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const model = env.LLM_MODEL || "deepseek-flash";
  const isDeepSeek = /deepseek/i.test(url) || /deepseek/i.test(model);
  const post = withThinking => fetch(url, {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      max_tokens: 4096,
      response_format: { type: "json_object" },
      ...(withThinking ? { thinking: { type: "disabled" } } : {}),
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
    }),
  });
  let res = await post(isDeepSeek);
  if (res.status === 400 && isDeepSeek) res = await post(false);
  if (!res.ok) throw new Error(`大模型调用失败（HTTP ${res.status}）`);
  const data = await res.json();
  const text = data.choices?.[0]?.message?.content ?? "";
  const cleaned = String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
  try {
    return JSON.parse(cleaned);
  } catch (err) {
    const first = cleaned.indexOf("{");
    const last = cleaned.lastIndexOf("}");
    if (first >= 0 && last > first) return JSON.parse(cleaned.slice(first, last + 1));
    throw err;
  }
}

export function createInkworkProvider(env = {}) {
  const stateDir = env.inkworkStateDir || path.join(tmpdir(), "agentland-inkwork");
  const studio = env.inkworkRenderer ?? createInkworkStudio({ stateDir, env });
  let counter = 0;

  return async function inkwork(input, { orderId = null } = {}) {
    const { prompt, view, theme } = normalizeInkworkInput(input);
    if (!prompt) {
      throw new Error("请输入要绘制的机械结构或零件提示词（例如：画一台螺旋千斤顶的三视图和爆炸图） / Missing mechanical drawing prompt");
    }

    const builtin = matchBuiltin(prompt);
    let machineId;
    let meta;
    const codeArtifacts = [];

    if (builtin) {
      await studio.ensureRunning();
      machineId = builtin.id;
      if (studio.mode?.() === "builtin-cad") {
        const compiled = compileAssemblySpec(builtin.spec, builtin.id);
        studio.installMachine(compiled);
        meta = compiled;
        const dataBuf = Buffer.from(compiled.dataTs, "utf8");
        const indexBuf = Buffer.from(compiled.indexTsx, "utf8");
        codeArtifacts.push(
          { name: `${machineId}-data.ts`, mime: "text/typescript", bytes: dataBuf.length, text: compiled.dataTs },
          { name: `${machineId}-index.tsx`, mime: "text/tsx", bytes: indexBuf.length, text: compiled.indexTsx },
        );
      } else {
        meta = builtin.meta;
      }
    } else {
      const rawSpec = await askLLMJson(env, {
        system: SYSTEM_PROMPT,
        user: `机械制图需求：「${prompt}」\n请设计该机械装置的三维零件表与几何积木（毫米单位，z=0 对称可剖视，按逆序爆炸拆解），只返回 JSON。`,
      });
      const tag = String(orderId ?? ++counter).replace(/[^a-zA-Z0-9]/g, "").slice(-8) || String(++counter);
      machineId = `gen-${tag.toLowerCase()}-${Date.now().toString(36).slice(-4)}`;
      await studio.ensureRunning();
      const compiled = compileAssemblySpec(rawSpec, machineId);
      studio.installMachine(compiled);
      meta = compiled;
      const dataBuf = Buffer.from(compiled.dataTs, "utf8");
      const indexBuf = Buffer.from(compiled.indexTsx, "utf8");
      codeArtifacts.push(
        { name: `${machineId}-data.ts`, mime: "text/typescript", bytes: dataBuf.length, text: compiled.dataTs },
        { name: `${machineId}-index.tsx`, mime: "text/tsx", bytes: indexBuf.length, text: compiled.indexTsx },
      );
    }

    const shots = await studio.captureViews({ machineId, view, theme });
    if (!shots.length) throw new Error("Inkwork 渲染未产出图纸 / Inkwork renderer produced no images");

    const imageArtifacts = shots.map(s => {
      const mime = s.mime || "image/png";
      const bytes = Buffer.from(s.base64, "base64").length;
      return { name: s.name, label: s.label, mime, bytes, base64: s.base64 };
    });

    const text = formatEngineeringReport(meta, view, theme);
    return {
      result: {
        skill: "inkwork-drawing",
        machineId,
        name: meta.name,
        nameEn: meta.en,
        drawingNo: meta.drawingNo,
        scale: meta.scale,
        view,
        theme,
        parts: meta.parts,
        text,
        artifacts: [...imageArtifacts, ...codeArtifacts],
      },
      unitsUsed: 1,
    };
  };
}
