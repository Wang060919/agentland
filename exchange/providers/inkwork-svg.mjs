// Built-in pure-Node 3D CAD vector projection & engineering drawing sheet renderer for Inkwork (`inkwork-drawing`).
// Produces self-contained 1440×900 SVG sheets (first-angle three-view, z=0 hatched section, 3D exploded assembly)
// directly from compiled parametric millimeter 3D assemblies (`compileAssemblySpec`).

const escXml = v => String(v ?? "")
  .replace(/&/g, "&amp;")
  .replace(/</g, "&lt;")
  .replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;")
  .replace(/'/g, "&apos;");

const n2 = v => (Number.isFinite(v) ? +v.toFixed(2) : 0);

const THEMES = {
  blueprint: {
    bg: "#0b1c30",
    panelBg: "#0e233b",
    panelAlt: "#112a46",
    gridMinor: "rgba(94, 168, 230, 0.08)",
    gridMajor: "rgba(94, 168, 230, 0.18)",
    border: "#5ea8e6",
    borderSoft: "rgba(94, 168, 230, 0.42)",
    ink: "#f2f8ff",
    inkMid: "#b7d8f7",
    inkMute: "#79a8d6",
    hidden: "#5ea8e6",
    center: "#4fd1ff",
    accent: "#ffd166",
    hatch: "#7cc6fe",
    fills: ["rgba(79, 209, 255, 0.14)", "rgba(94, 168, 230, 0.19)", "rgba(255, 209, 102, 0.14)", "rgba(116, 198, 157, 0.16)"],
    sideDark: 0.72,
    capLight: 1.0,
    badgeBg: "#0b1c30",
    badgeStroke: "#ffd166",
    badgeText: "#ffd166",
  },
  paper: {
    bg: "#faf6ee",
    panelBg: "#fffdf8",
    panelAlt: "#f3ede0",
    gridMinor: "rgba(120, 102, 74, 0.08)",
    gridMajor: "rgba(120, 102, 74, 0.18)",
    border: "#222b38",
    borderSoft: "rgba(34, 43, 56, 0.35)",
    ink: "#161d27",
    inkMid: "#364152",
    inkMute: "#6b7280",
    hidden: "#526072",
    center: "#c84b31",
    accent: "#c84b31",
    hatch: "#2c3849",
    fills: ["rgba(220, 212, 196, 0.48)", "rgba(202, 214, 224, 0.48)", "rgba(229, 204, 186, 0.45)", "rgba(199, 217, 205, 0.45)"],
    sideDark: 0.85,
    capLight: 1.0,
    badgeBg: "#fffdf8",
    badgeStroke: "#c84b31",
    badgeText: "#c84b31",
  },
};

function basisOf(ax) {
  if (ax === "x") return { u: [0, 1, 0], v: [0, 0, 1], w: [1, 0, 0] };
  if (ax === "z") return { u: [1, 0, 0], v: [0, 1, 0], w: [0, 0, 1] };
  return { u: [1, 0, 0], v: [0, 0, 1], w: [0, 1, 0] };
}

function worldPt(origin, basis, ru, rv, lw) {
  return [
    origin[0] + ru * basis.u[0] + rv * basis.v[0] + lw * basis.w[0],
    origin[1] + ru * basis.u[1] + rv * basis.v[1] + lw * basis.w[1],
    origin[2] + ru * basis.u[2] + rv * basis.v[2] + lw * basis.w[2],
  ];
}

function addVec(a, b) {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function shiftPrim(pr, offset) {
  if (!offset || (offset[0] === 0 && offset[1] === 0 && offset[2] === 0)) return pr;
  const move = pt => addVec(pt, offset);
  if (pr.pos) return { ...pr, pos: move(pr.pos) };
  if (pr.c) return { ...pr, c: move(pr.c) };
  if (pr.a && pr.b) return { ...pr, a: move(pr.a), b: move(pr.b) };
  return pr;
}

function gearOutline2D(teeth, pitchR, addendum, bore, stepsScale = 1) {
  const N = Math.max(8, Math.round(teeth));
  const rOut = pitchR + addendum;
  const rRoot = Math.max(bore + 1.5, pitchR - addendum * 1.25);
  const outer = [];
  for (let i = 0; i < N; i++) {
    const a0 = (i / N) * Math.PI * 2;
    const da = (Math.PI * 2) / N;
    const pts = [
      [Math.cos(a0) * rRoot, Math.sin(a0) * rRoot],
      [Math.cos(a0 + da * 0.14) * rRoot, Math.sin(a0 + da * 0.14) * rRoot],
      [Math.cos(a0 + da * 0.25) * rOut, Math.sin(a0 + da * 0.25) * rOut],
      [Math.cos(a0 + da * 0.48) * rOut, Math.sin(a0 + da * 0.48) * rOut],
      [Math.cos(a0 + da * 0.59) * rRoot, Math.sin(a0 + da * 0.59) * rRoot],
    ];
    for (const p of pts) outer.push(p);
  }
  const innerSegs = Math.max(12, Math.round(20 * stepsScale));
  const inner = Array.from({ length: innerSegs }, (_, i) => {
    const a = (i / innerSegs) * Math.PI * 2;
    return [Math.cos(a) * bore, Math.sin(a) * bore];
  });
  return { outer, inner, rOut, rRoot };
}

// ─────────────── SVG Chrome & Title Block ───────────────

function svgHeader(width, height, th) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
<defs>
  <pattern id="grid-minor" width="24" height="24" patternUnits="userSpaceOnUse">
    <path d="M 24 0 L 0 0 0 24" fill="none" stroke="${th.gridMinor}" stroke-width="0.8"/>
  </pattern>
  <pattern id="grid-major" width="120" height="120" patternUnits="userSpaceOnUse">
    <rect width="120" height="120" fill="url(#grid-minor)"/>
    <path d="M 120 0 L 0 0 0 120" fill="none" stroke="${th.gridMajor}" stroke-width="1.1"/>
  </pattern>
  <pattern id="hatch-0" width="9" height="9" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
    <line x1="0" y1="0" x2="0" y2="9" stroke="${th.hatch}" stroke-width="1.35" stroke-opacity="0.82"/>
  </pattern>
  <pattern id="hatch-1" width="9" height="9" patternTransform="rotate(135)" patternUnits="userSpaceOnUse">
    <line x1="0" y1="0" x2="0" y2="9" stroke="${th.hatch}" stroke-width="1.35" stroke-opacity="0.82"/>
  </pattern>
  <pattern id="hatch-2" width="6.5" height="6.5" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
    <line x1="0" y1="0" x2="0" y2="6.5" stroke="${th.hatch}" stroke-width="1.2" stroke-opacity="0.86"/>
  </pattern>
  <pattern id="hatch-3" width="6.5" height="6.5" patternTransform="rotate(135)" patternUnits="userSpaceOnUse">
    <line x1="0" y1="0" x2="0" y2="6.5" stroke="${th.hatch}" stroke-width="1.2" stroke-opacity="0.86"/>
  </pattern>
  <pattern id="hatch-4" width="12" height="12" patternTransform="rotate(45)" patternUnits="userSpaceOnUse">
    <line x1="0" y1="0" x2="0" y2="12" stroke="${th.hatch}" stroke-width="1.6" stroke-opacity="0.72"/>
  </pattern>
  <pattern id="hatch-5" width="12" height="12" patternTransform="rotate(135)" patternUnits="userSpaceOnUse">
    <line x1="0" y1="0" x2="0" y2="12" stroke="${th.hatch}" stroke-width="1.6" stroke-opacity="0.72"/>
  </pattern>
  <marker id="arrow-end" viewBox="0 0 10 8" refX="9" refY="4" markerWidth="7" markerHeight="6" orient="auto-start-reverse">
    <path d="M 0 1 L 10 4 L 0 7 z" fill="${th.center}"/>
  </marker>
</defs>
<rect width="${width}" height="${height}" fill="${th.bg}"/>
<rect x="20" y="20" width="${width - 40}" height="${height - 40}" fill="url(#grid-major)" stroke="${th.border}" stroke-width="2.2"/>
<rect x="28" y="28" width="${width - 56}" height="${height - 56}" fill="none" stroke="${th.borderSoft}" stroke-width="1"/>`;
}

function renderTitleBlock({ x, y, w, h, meta, sheetTitle, viewLabel, th }) {
  const mono = `"JetBrains Mono", "DejaVu Sans Mono", monospace`;
  const sans = `"Noto Sans SC", "PingFang SC", "Microsoft YaHei", "DejaVu Sans", sans-serif`;
  const r1 = Math.round(h * 0.34);
  const r2 = Math.round(h * 0.67);
  const colSym = 92;
  const colMid = Math.round((w - colSym) * 0.56);
  return `<g transform="translate(${x},${y})">
  <rect width="${w}" height="${h}" fill="${th.panelBg}" stroke="${th.border}" stroke-width="1.8"/>
  <line x1="0" y1="${r1}" x2="${w}" y2="${r1}" stroke="${th.border}" stroke-width="1.1"/>
  <line x1="0" y1="${r2}" x2="${w}" y2="${r2}" stroke="${th.border}" stroke-width="1.1"/>
  <line x1="${colMid}" y1="${r1}" x2="${colMid}" y2="${h}" stroke="${th.border}" stroke-width="1.1"/>
  <line x1="${w - colSym}" y1="${r1}" x2="${w - colSym}" y2="${h}" stroke="${th.border}" stroke-width="1.1"/>
  <text x="12" y="21" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="16" font-weight="700">${escXml(meta.name)} · ${escXml(sheetTitle)}</text>
  <text x="12" y="38" fill="${th.inkMute}" font-family=${JSON.stringify(mono)} font-size="11">${escXml(meta.en)} · ${escXml(viewLabel)}</text>
  <text x="12" y="${r1 + 16}" fill="${th.inkMute}" font-family=${JSON.stringify(sans)} font-size="10.5">图号 DWG NO.</text>
  <text x="12" y="${r1 + 33}" fill="${th.accent}" font-family=${JSON.stringify(mono)} font-size="13.5" font-weight="700">${escXml(meta.drawingNo)}</text>
  <text x="${colMid + 10}" y="${r1 + 16}" fill="${th.inkMute}" font-family=${JSON.stringify(sans)} font-size="10.5">比例 SCALE</text>
  <text x="${colMid + 10}" y="${r1 + 33}" fill="${th.ink}" font-family=${JSON.stringify(mono)} font-size="13" font-weight="700">${escXml(meta.scale)} (mm)</text>
  <text x="12" y="${r2 + 16}" fill="${th.inkMute}" font-family=${JSON.stringify(sans)} font-size="10.5">投影标准 / 零件数</text>
  <text x="12" y="${r2 + 33}" fill="${th.inkMid}" font-family=${JSON.stringify(sans)} font-size="12">GB/T 第一角投影 · ${meta.geometryParts.length} 件</text>
  <text x="${colMid + 10}" y="${r2 + 16}" fill="${th.inkMute}" font-family=${JSON.stringify(sans)} font-size="10.5">对称面 / 引擎</text>
  <text x="${colMid + 10}" y="${r2 + 33}" fill="${th.inkMid}" font-family=${JSON.stringify(mono)} font-size="11.5">z = 0 · Inkwork CAD</text>
  <!-- GB/T First-Angle Projection Symbol -->
  <g transform="translate(${w - colSym / 2}, ${(r1 + h) / 2})">
    <line x1="-32" y1="0" x2="32" y2="0" stroke="${th.center}" stroke-width="1" stroke-dasharray="10 3 2 3"/>
    <line x1="-18" y1="-22" x2="-18" y2="22" stroke="${th.center}" stroke-width="1" stroke-dasharray="10 3 2 3"/>
    <polygon points="-32,-12 -6,-7 -6,7 -32,12" fill="none" stroke="${th.ink}" stroke-width="1.4"/>
    <circle cx="16" cy="0" r="12" fill="none" stroke="${th.ink}" stroke-width="1.4"/>
    <circle cx="16" cy="0" r="6.5" fill="none" stroke="${th.ink}" stroke-width="1.4"/>
  </g>
</g>`;
}

// ─────────────── Orthographic Projection (Front / Top / Left + z=0 Section) ───────────────

function primBounds2D(pr, proj) {
  const b = basisOf(pr.ax);
  const pts = [];
  if (pr.kind === "tube") {
    pts.push(worldPt(pr.pos, b, -pr.rOuter, -pr.rOuter, pr.h0), worldPt(pr.pos, b, pr.rOuter, pr.rOuter, pr.h1));
  } else if (pr.kind === "cone") {
    const r = Math.max(pr.r0, pr.r1);
    pts.push(worldPt(pr.pos, b, -r, -r, pr.h0), worldPt(pr.pos, b, r, r, pr.h1));
  } else if (pr.kind === "cyl") {
    const r = Math.max(pr.r, pr.r2);
    pts.push(worldPt(pr.c, b, -r, -r, -pr.len / 2), worldPt(pr.c, b, r, r, pr.len / 2));
  } else if (pr.kind === "box") {
    pts.push([pr.c[0] - pr.s[0] / 2, pr.c[1] - pr.s[1] / 2, pr.c[2] - pr.s[2] / 2]);
    pts.push([pr.c[0] + pr.s[0] / 2, pr.c[1] + pr.s[1] / 2, pr.c[2] + pr.s[2] / 2]);
  } else if (pr.kind === "gear") {
    const r = pr.pitchR + pr.addendum;
    pts.push(worldPt(pr.c, b, -r, -r, -pr.thickness / 2), worldPt(pr.c, b, r, r, pr.thickness / 2));
  } else if (pr.kind === "thread") {
    pts.push(worldPt(pr.c, b, -pr.rOuter, -pr.rOuter, -pr.len / 2), worldPt(pr.c, b, pr.rOuter, pr.rOuter, pr.len / 2));
  } else if (pr.kind === "spring") {
    const r = pr.radius + pr.wire;
    pts.push(worldPt(pr.c, b, -r, -r, -pr.len / 2), worldPt(pr.c, b, r, r, pr.len / 2));
  } else if (pr.kind === "hoop") {
    const r = pr.R + pr.r;
    pts.push(worldPt(pr.c, b, -r, -r, -pr.r), worldPt(pr.c, b, r, r, pr.r));
  } else if (pr.kind === "ring_cyl") {
    const r = pr.ringR + pr.partR;
    pts.push(worldPt(pr.c, b, -r, -r, -pr.len / 2), worldPt(pr.c, b, r, r, pr.len / 2));
  } else if (pr.kind === "ring_sphere") {
    const r = pr.ringR + pr.ballR;
    pts.push(worldPt(pr.c, b, -r, -r, -pr.ballR), worldPt(pr.c, b, r, r, pr.ballR));
  } else if (pr.kind === "rod") {
    pts.push([Math.min(pr.a[0], pr.b[0]) - pr.r, Math.min(pr.a[1], pr.b[1]) - pr.r, Math.min(pr.a[2], pr.b[2]) - pr.r]);
    pts.push([Math.max(pr.a[0], pr.b[0]) + pr.r, Math.max(pr.a[1], pr.b[1]) + pr.r, Math.max(pr.a[2], pr.b[2]) + pr.r]);
  }
  const mapped = pts.map(proj);
  return {
    x: mapped.reduce((s, p) => s + p[0], 0) / Math.max(1, mapped.length),
    y: mapped.reduce((s, p) => s + p[1], 0) / Math.max(1, mapped.length),
  };
}

function partCentroid2D(part, proj, offset = [0, 0, 0]) {
  const prims = part.prims.map(p => shiftPrim(p, offset));
  if (!prims.length) return proj(part.callout ?? [0, 0, 0]);
  let sx = 0, sy = 0;
  for (const pr of prims) {
    const c = primBounds2D(pr, proj);
    sx += c.x;
    sy += c.y;
  }
  return [sx / prims.length, sy / prims.length];
}

function drawOrthoPrim(pr, viewDir, proj, scale, partIdx, th, sectionMode = false) {
  const fill = th.fills[partIdx % th.fills.length];
  const hatch = `url(#hatch-${partIdx % 6})`;
  const solid = `stroke="${th.ink}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"`;
  const med = `stroke="${th.ink}" stroke-width="1.35" stroke-linejoin="round" stroke-linecap="round"`;
  const hidden = `stroke="${th.hidden}" stroke-width="1.25" stroke-dasharray="6 4" fill="none"`;
  const center = `stroke="${th.center}" stroke-width="1" stroke-dasharray="14 4 2 4" fill="none"`;
  const out = [];

  const drawHelixLines = (origin, b, rOut, rIn, len, count, zig) => {
    const half = len / 2;
    const step = len / Math.max(2, count);
    for (let i = 0; i < count; i++) {
      const l0 = -half + i * step;
      const l1 = l0 + step * (zig ? 0.5 : 0.45);
      const l2 = l0 + step;
      const p1 = proj(worldPt(origin, b, -rOut, 0, l0));
      const p2 = proj(worldPt(origin, b, rOut, 0, l1));
      out.push(`<line x1="${n2(p1[0])}" y1="${n2(p1[1])}" x2="${n2(p2[0])}" y2="${n2(p2[1])}" ${med}/>`);
      if (zig) {
        const q1 = proj(worldPt(origin, b, -rOut, 0, l0));
        const q2 = proj(worldPt(origin, b, -rIn, 0, l1));
        const q3 = proj(worldPt(origin, b, -rOut, 0, l2));
        const s1 = proj(worldPt(origin, b, rOut, 0, l0));
        const s2 = proj(worldPt(origin, b, rIn, 0, l1));
        const s3 = proj(worldPt(origin, b, rOut, 0, l2));
        out.push(`<polyline points="${n2(q1[0])},${n2(q1[1])} ${n2(q2[0])},${n2(q2[1])} ${n2(q3[0])},${n2(q3[1])}" fill="none" ${med}/>`);
        out.push(`<polyline points="${n2(s1[0])},${n2(s1[1])} ${n2(s2[0])},${n2(s2[1])} ${n2(s3[0])},${n2(s3[1])}" fill="none" ${med}/>`);
      }
    }
  };

  if (pr.kind === "box") {
    const corners = [
      [pr.c[0] - pr.s[0] / 2, pr.c[1] - pr.s[1] / 2, pr.c[2] - pr.s[2] / 2],
      [pr.c[0] + pr.s[0] / 2, pr.c[1] + pr.s[1] / 2, pr.c[2] + pr.s[2] / 2],
    ].map(proj);
    const x0 = Math.min(corners[0][0], corners[1][0]), x1 = Math.max(corners[0][0], corners[1][0]);
    const y0 = Math.min(corners[0][1], corners[1][1]), y1 = Math.max(corners[0][1], corners[1][1]);
    out.push(`<rect x="${n2(x0)}" y="${n2(y0)}" width="${n2(Math.max(2, x1 - x0))}" height="${n2(Math.max(2, y1 - y0))}" fill="${sectionMode ? hatch : fill}" ${solid}/>`);
    return out.join("\n");
  }

  if (pr.kind === "rod") {
    const a = proj(pr.a), b = proj(pr.b);
    const r = Math.max(1.5, pr.r * scale);
    out.push(`<line x1="${n2(a[0])}" y1="${n2(a[1])}" x2="${n2(b[0])}" y2="${n2(b[1])}" stroke="${th.ink}" stroke-width="${n2(r * 2)}" stroke-linecap="round"/>`);
    out.push(`<line x1="${n2(a[0])}" y1="${n2(a[1])}" x2="${n2(b[0])}" y2="${n2(b[1])}" stroke="${th.bg}" stroke-width="${n2(Math.max(1, r * 2 - 3.6))}" stroke-linecap="round"/>`);
    out.push(`<line x1="${n2(a[0])}" y1="${n2(a[1])}" x2="${n2(b[0])}" y2="${n2(b[1])}" ${center}/>`);
    return out.join("\n");
  }

  const endView = pr.ax === viewDir;
  const b = basisOf(pr.ax);
  const origin = pr.pos ?? pr.c ?? [0, 0, 0];

  if (endView) {
    const [cx, cy] = proj(origin);
    if (pr.kind === "tube" || pr.kind === "cone") {
      const rOut = (pr.kind === "tube" ? pr.rOuter : Math.max(pr.r0, pr.r1)) * scale;
      const rIn = (pr.kind === "tube" ? pr.rOuter - pr.t : Math.max(2, Math.min(pr.r0, pr.r1) - pr.t)) * scale;
      if (sectionMode) {
        const d = `M ${n2(cx + rOut)} ${n2(cy)} A ${n2(rOut)} ${n2(rOut)} 0 1 0 ${n2(cx - rOut)} ${n2(cy)} A ${n2(rOut)} ${n2(rOut)} 0 1 0 ${n2(cx + rOut)} ${n2(cy)} Z M ${n2(cx + rIn)} ${n2(cy)} A ${n2(rIn)} ${n2(rIn)} 0 1 1 ${n2(cx - rIn)} ${n2(cy)} A ${n2(rIn)} ${n2(rIn)} 0 1 1 ${n2(cx + rIn)} ${n2(cy)} Z`;
        out.push(`<path d="${d}" fill="${hatch}" fill-rule="evenodd" ${solid}/>`);
      } else {
        out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2(rOut)}" fill="${fill}" ${solid}/>`);
        out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2(rIn)}" fill="none" ${solid}/>`);
      }
      const ext = rOut + 10;
      out.push(`<line x1="${n2(cx - ext)}" y1="${n2(cy)}" x2="${n2(cx + ext)}" y2="${n2(cy)}" ${center}/>`);
      out.push(`<line x1="${n2(cx)}" y1="${n2(cy - ext)}" x2="${n2(cx)}" y2="${n2(cy + ext)}" ${center}/>`);
    } else if (pr.kind === "cyl" || pr.kind === "thread") {
      const rOut = (pr.kind === "cyl" ? Math.max(pr.r, pr.r2) : pr.rOuter) * scale;
      out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2(rOut)}" fill="${fill}" ${solid}/>`);
      if (pr.kind === "thread") {
        out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2(pr.rInner * scale)}" ${hidden}/>`);
      }
      const ext = rOut + 8;
      out.push(`<line x1="${n2(cx - ext)}" y1="${n2(cy)}" x2="${n2(cx + ext)}" y2="${n2(cy)}" ${center}/>`);
      out.push(`<line x1="${n2(cx)}" y1="${n2(cy - ext)}" x2="${n2(cx)}" y2="${n2(cy + ext)}" ${center}/>`);
    } else if (pr.kind === "gear") {
      const { outer, inner } = gearOutline2D(pr.teeth, pr.pitchR, pr.addendum, pr.bore);
      const mapPoly = pts => pts.map(([x, y]) => `${n2(cx + x * scale)},${n2(cy - y * scale)}`).join(" ");
      const pD = `M ${outer.map(([x, y]) => `${n2(cx + x * scale)} ${n2(cy - y * scale)}`).join(" L ")} Z M ${inner.slice().reverse().map(([x, y]) => `${n2(cx + x * scale)} ${n2(cy - y * scale)}`).join(" L ")} Z`;
      out.push(`<path d="${pD}" fill="${sectionMode ? hatch : fill}" fill-rule="evenodd" ${solid}/>`);
      out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2(pr.pitchR * scale)}" ${center}/>`);
      out.push(`<polygon points="${mapPoly(inner)}" fill="none" ${med}/>`);
    } else if (pr.kind === "spring") {
      out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2((pr.radius + pr.wire) * scale)}" fill="none" ${solid}/>`);
      out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2(Math.max(1, pr.radius - pr.wire) * scale)}" fill="none" ${med}/>`);
      out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2(pr.radius * scale)}" ${center}/>`);
    } else if (pr.kind === "hoop") {
      out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2((pr.R + pr.r) * scale)}" fill="none" ${solid}/>`);
      out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2(Math.max(1, pr.R - pr.r) * scale)}" fill="none" ${solid}/>`);
    } else if (pr.kind === "ring_cyl" || pr.kind === "ring_sphere") {
      const rSub = (pr.kind === "ring_cyl" ? pr.partR : pr.ballR) * scale;
      out.push(`<circle cx="${n2(cx)}" cy="${n2(cy)}" r="${n2(pr.ringR * scale)}" ${center}/>`);
      for (let i = 0; i < pr.count; i++) {
        const a = (i / pr.count) * Math.PI * 2;
        const px = cx + Math.cos(a) * pr.ringR * scale;
        const py = cy + Math.sin(a) * pr.ringR * scale;
        out.push(`<circle cx="${n2(px)}" cy="${n2(py)}" r="${n2(rSub)}" fill="${fill}" ${solid}/>`);
      }
    }
    return out.join("\n");
  }

  // Side orthographic view (projection plane contains pr.ax and transverse axis)
  const orthoSide = (() => {
    const pA = proj(worldPt(origin, b, 100, 0, 0));
    const pB = proj(worldPt(origin, b, 0, 100, 0));
    const pO = proj(origin);
    const dA = Math.hypot(pA[0] - pO[0], pA[1] - pO[1]);
    const dB = Math.hypot(pB[0] - pO[0], pB[1] - pO[1]);
    return dA >= dB ? (ru, lw) => worldPt(origin, b, ru, 0, lw) : (ru, lw) => worldPt(origin, b, 0, ru, lw);
  })();
  const poly = pts => pts.map(p => { const q = proj(p); return `${n2(q[0])},${n2(q[1])}`; }).join(" ");

  if (pr.kind === "tube") {
    const rIn = pr.rOuter - pr.t;
    const outerPts = [orthoSide(-pr.rOuter, pr.h0), orthoSide(pr.rOuter, pr.h0), orthoSide(pr.rOuter, pr.h1), orthoSide(-pr.rOuter, pr.h1)];
    if (sectionMode) {
      const w1 = [orthoSide(-pr.rOuter, pr.h0), orthoSide(-rIn, pr.h0), orthoSide(-rIn, pr.h1), orthoSide(-pr.rOuter, pr.h1)];
      const w2 = [orthoSide(rIn, pr.h0), orthoSide(pr.rOuter, pr.h0), orthoSide(pr.rOuter, pr.h1), orthoSide(rIn, pr.h1)];
      out.push(`<polygon points="${poly(w1)}" fill="${hatch}" ${solid}/>`);
      out.push(`<polygon points="${poly(w2)}" fill="${hatch}" ${solid}/>`);
      const cA = proj(orthoSide(-rIn, pr.h0)), cB = proj(orthoSide(rIn, pr.h0));
      const dA = proj(orthoSide(-rIn, pr.h1)), dB = proj(orthoSide(rIn, pr.h1));
      out.push(`<line x1="${n2(cA[0])}" y1="${n2(cA[1])}" x2="${n2(cB[0])}" y2="${n2(cB[1])}" ${med}/>`);
      out.push(`<line x1="${n2(dA[0])}" y1="${n2(dA[1])}" x2="${n2(dB[0])}" y2="${n2(dB[1])}" ${med}/>`);
    } else {
      out.push(`<polygon points="${poly(outerPts)}" fill="${fill}" ${solid}/>`);
      const i0a = proj(orthoSide(-rIn, pr.h0)), i1a = proj(orthoSide(-rIn, pr.h1));
      const i0b = proj(orthoSide(rIn, pr.h0)), i1b = proj(orthoSide(rIn, pr.h1));
      out.push(`<line x1="${n2(i0a[0])}" y1="${n2(i0a[1])}" x2="${n2(i1a[0])}" y2="${n2(i1a[1])}" ${hidden}/>`);
      out.push(`<line x1="${n2(i0b[0])}" y1="${n2(i0b[1])}" x2="${n2(i1b[0])}" y2="${n2(i1b[1])}" ${hidden}/>`);
    }
    const c0 = proj(orthoSide(0, pr.h0 - 8)), c1 = proj(orthoSide(0, pr.h1 + 8));
    out.push(`<line x1="${n2(c0[0])}" y1="${n2(c0[1])}" x2="${n2(c1[0])}" y2="${n2(c1[1])}" ${center}/>`);
  } else if (pr.kind === "cone") {
    const r0In = Math.max(2, pr.r0 - pr.t), r1In = Math.max(2, pr.r1 - pr.t);
    const outerPts = [orthoSide(-pr.r0, pr.h0), orthoSide(pr.r0, pr.h0), orthoSide(pr.r1, pr.h1), orthoSide(-pr.r1, pr.h1)];
    if (sectionMode) {
      const w1 = [orthoSide(-pr.r0, pr.h0), orthoSide(-r0In, pr.h0), orthoSide(-r1In, pr.h1), orthoSide(-pr.r1, pr.h1)];
      const w2 = [orthoSide(r0In, pr.h0), orthoSide(pr.r0, pr.h0), orthoSide(pr.r1, pr.h1), orthoSide(r1In, pr.h1)];
      out.push(`<polygon points="${poly(w1)}" fill="${hatch}" ${solid}/>`);
      out.push(`<polygon points="${poly(w2)}" fill="${hatch}" ${solid}/>`);
    } else {
      out.push(`<polygon points="${poly(outerPts)}" fill="${fill}" ${solid}/>`);
      const i0a = proj(orthoSide(-r0In, pr.h0)), i1a = proj(orthoSide(-r1In, pr.h1));
      const i0b = proj(orthoSide(r0In, pr.h0)), i1b = proj(orthoSide(r1In, pr.h1));
      out.push(`<line x1="${n2(i0a[0])}" y1="${n2(i0a[1])}" x2="${n2(i1a[0])}" y2="${n2(i1a[1])}" ${hidden}/>`);
      out.push(`<line x1="${n2(i0b[0])}" y1="${n2(i0b[1])}" x2="${n2(i1b[0])}" y2="${n2(i1b[1])}" ${hidden}/>`);
    }
    const c0 = proj(orthoSide(0, pr.h0 - 8)), c1 = proj(orthoSide(0, pr.h1 + 8));
    out.push(`<line x1="${n2(c0[0])}" y1="${n2(c0[1])}" x2="${n2(c1[0])}" y2="${n2(c1[1])}" ${center}/>`);
  } else if (pr.kind === "cyl") {
    const h = pr.len / 2;
    const pts = [orthoSide(-pr.r, -h), orthoSide(pr.r, -h), orthoSide(pr.r2, h), orthoSide(-pr.r2, h)];
    out.push(`<polygon points="${poly(pts)}" fill="${fill}" ${solid}/>`);
    const c0 = proj(orthoSide(0, -h - 6)), c1 = proj(orthoSide(0, h + 6));
    out.push(`<line x1="${n2(c0[0])}" y1="${n2(c0[1])}" x2="${n2(c1[0])}" y2="${n2(c1[1])}" ${center}/>`);
  } else if (pr.kind === "gear") {
    const rOut = pr.pitchR + pr.addendum;
    const h = pr.thickness / 2;
    if (sectionMode) {
      const topRim = [orthoSide(pr.bore, -h), orthoSide(rOut, -h), orthoSide(rOut, h), orthoSide(pr.bore, h)];
      const botRim = [orthoSide(-rOut, -h), orthoSide(-pr.bore, -h), orthoSide(-pr.bore, h), orthoSide(-rOut, h)];
      out.push(`<polygon points="${poly(topRim)}" fill="${hatch}" ${solid}/>`);
      out.push(`<polygon points="${poly(botRim)}" fill="${hatch}" ${solid}/>`);
    } else {
      const box = [orthoSide(-rOut, -h), orthoSide(rOut, -h), orthoSide(rOut, h), orthoSide(-rOut, h)];
      out.push(`<polygon points="${poly(box)}" fill="${fill}" ${solid}/>`);
      const p1 = proj(orthoSide(-pr.pitchR, -h)), p2 = proj(orthoSide(-pr.pitchR, h));
      const q1 = proj(orthoSide(pr.pitchR, -h)), q2 = proj(orthoSide(pr.pitchR, h));
      out.push(`<line x1="${n2(p1[0])}" y1="${n2(p1[1])}" x2="${n2(p2[0])}" y2="${n2(p2[1])}" ${center}/>`);
      out.push(`<line x1="${n2(q1[0])}" y1="${n2(q1[1])}" x2="${n2(q2[0])}" y2="${n2(q2[1])}" ${center}/>`);
      const b1 = proj(orthoSide(-pr.bore, -h)), b2 = proj(orthoSide(-pr.bore, h));
      const b3 = proj(orthoSide(pr.bore, -h)), b4 = proj(orthoSide(pr.bore, h));
      out.push(`<line x1="${n2(b1[0])}" y1="${n2(b1[1])}" x2="${n2(b2[0])}" y2="${n2(b2[1])}" ${hidden}/>`);
      out.push(`<line x1="${n2(b3[0])}" y1="${n2(b3[1])}" x2="${n2(b4[0])}" y2="${n2(b4[1])}" ${hidden}/>`);
    }
    const c0 = proj(orthoSide(0, -h - 8)), c1 = proj(orthoSide(0, h + 8));
    out.push(`<line x1="${n2(c0[0])}" y1="${n2(c0[1])}" x2="${n2(c1[0])}" y2="${n2(c1[1])}" ${center}/>`);
  } else if (pr.kind === "thread") {
    const h = pr.len / 2;
    const pts = [orthoSide(-pr.rOuter, -h), orthoSide(pr.rOuter, -h), orthoSide(pr.rOuter, h), orthoSide(-pr.rOuter, h)];
    out.push(`<polygon points="${poly(pts)}" fill="${fill}" ${solid}/>`);
    const count = Math.min(20, Math.max(4, Math.round(pr.len / Math.max(3, pr.pitch))));
    drawHelixLines(origin, b, pr.rOuter, pr.rInner, pr.len, count, true);
    const c0 = proj(orthoSide(0, -h - 6)), c1 = proj(orthoSide(0, h + 6));
    out.push(`<line x1="${n2(c0[0])}" y1="${n2(c0[1])}" x2="${n2(c1[0])}" y2="${n2(c1[1])}" ${center}/>`);
  } else if (pr.kind === "spring") {
    const rOut = pr.radius + pr.wire;
    const half = pr.len / 2;
    const pA = proj(orthoSide(-rOut, -half)), pB = proj(orthoSide(rOut, half));
    out.push(`<rect x="${n2(Math.min(pA[0], pB[0]))}" y="${n2(Math.min(pA[1], pB[1]))}" width="${n2(Math.max(2, Math.abs(pB[0] - pA[0])))}" height="${n2(Math.max(2, Math.abs(pB[1] - pA[1])))}" fill="none" stroke="${th.hidden}" stroke-width="0.9" stroke-dasharray="3 3"/>`);
    const turns = Math.min(14, Math.max(3, pr.turns));
    const step = pr.len / turns;
    for (let i = 0; i < turns; i++) {
      const z0 = -half + i * step;
      const z1 = z0 + step * 0.5;
      const z2 = z0 + step;
      const a0 = proj(orthoSide(-pr.radius, z0)), a1 = proj(orthoSide(pr.radius, z1)), a2 = proj(orthoSide(-pr.radius, z2));
      out.push(`<polyline points="${n2(a0[0])},${n2(a0[1])} ${n2(a1[0])},${n2(a1[1])} ${n2(a2[0])},${n2(a2[1])}" fill="none" stroke="${th.ink}" stroke-width="${n2(Math.max(1.8, pr.wire * scale * 1.4))}" stroke-linecap="round" stroke-linejoin="round"/>`);
    }
  } else if (pr.kind === "hoop") {
    const pts = [orthoSide(-pr.R - pr.r, -pr.r), orthoSide(pr.R + pr.r, -pr.r), orthoSide(pr.R + pr.r, pr.r), orthoSide(-pr.R - pr.r, pr.r)];
    out.push(`<polygon points="${poly(pts)}" fill="${fill}" ${solid}/>`);
    if (sectionMode) {
      const L = proj(orthoSide(-pr.R, 0)), R = proj(orthoSide(pr.R, 0));
      out.push(`<circle cx="${n2(L[0])}" cy="${n2(L[1])}" r="${n2(Math.max(2, pr.r * scale))}" fill="${hatch}" ${solid}/>`);
      out.push(`<circle cx="${n2(R[0])}" cy="${n2(R[1])}" r="${n2(Math.max(2, pr.r * scale))}" fill="${hatch}" ${solid}/>`);
    }
  } else if (pr.kind === "ring_cyl") {
    const h = pr.len / 2;
    for (let i = 0; i < pr.count; i++) {
      const a = (i / pr.count) * Math.PI * 2;
      const ru = Math.cos(a) * pr.ringR, rv = Math.sin(a) * pr.ringR;
      const centerW = worldPt(origin, b, ru, rv, 0);
      const p0 = proj(worldPt(centerW, b, -pr.partR, -pr.partR, -h));
      const p1 = proj(worldPt(centerW, b, pr.partR, pr.partR, h));
      out.push(`<rect x="${n2(Math.min(p0[0], p1[0]))}" y="${n2(Math.min(p0[1], p1[1]))}" width="${n2(Math.max(2.5, Math.abs(p1[0] - p0[0])))}" height="${n2(Math.max(2.5, Math.abs(p1[1] - p0[1])))}" fill="${fill}" ${med}/>`);
    }
  } else if (pr.kind === "ring_sphere") {
    for (let i = 0; i < pr.count; i++) {
      const a = (i / pr.count) * Math.PI * 2;
      const centerW = worldPt(origin, b, Math.cos(a) * pr.ringR, Math.sin(a) * pr.ringR, 0);
      const [px, py] = proj(centerW);
      out.push(`<circle cx="${n2(px)}" cy="${n2(py)}" r="${n2(Math.max(2, pr.ballR * scale))}" fill="${fill}" ${med}/>`);
    }
  }
  return out.join("\n");
}

// ─────────────── 3D Isometric Mesh Renderer (Painter's Algorithm) ───────────────

function isoCamera(bounds, cx, cy, w, h, offsetMap = null) {
  const yaw = -Math.PI / 5;   // -36 deg
  const pitch = Math.PI / 7;  // ~25.7 deg
  const cyaw = Math.cos(yaw), syaw = Math.sin(yaw);
  const cpit = Math.cos(pitch), spit = Math.sin(pitch);

  const midX = (bounds[0][0] + bounds[1][0]) / 2;
  const midY = (bounds[0][1] + bounds[1][1]) / 2;
  const midZ = (bounds[0][2] + bounds[1][2]) / 2;

  const rot = ([x, y, z]) => {
    const dx = x - midX, dy = y - midY, dz = z - midZ;
    const x1 = dx * cyaw + dz * syaw;
    const z1 = -dx * syaw + dz * cyaw;
    const y2 = dy * cpit - z1 * spit;
    const z2 = dy * spit + z1 * cpit;
    return [x1, y2, z2];
  };

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  const corners = [
    [bounds[0][0], bounds[0][1], bounds[0][2]],
    [bounds[1][0], bounds[1][1], bounds[1][2]],
  ];
  const expand = p => {
    const [rx, ry] = rot(p);
    if (rx < minX) minX = rx;
    if (rx > maxX) maxX = rx;
    if (ry < minY) minY = ry;
    if (ry > maxY) maxY = ry;
  };
  for (const x of [corners[0][0], corners[1][0]]) {
    for (const y of [corners[0][1], corners[1][1]]) {
      for (const z of [corners[0][2], corners[1][2]]) expand([x, y, z]);
    }
  }
  if (offsetMap) {
    for (const off of offsetMap) {
      for (const x of [corners[0][0], corners[1][0]]) {
        for (const y of [corners[0][1], corners[1][1]]) {
          for (const z of [corners[0][2], corners[1][2]]) expand([x + off[0], y + off[1], z + off[2]]);
        }
      }
    }
  }
  const spanX = Math.max(10, maxX - minX);
  const spanY = Math.max(10, maxY - minY);
  const s = Math.min((w * 0.84) / spanX, (h * 0.84) / spanY);
  const cenX = (minX + maxX) / 2;
  const cenY = (minY + maxY) / 2;
  const project = pt => {
    const [rx, ry, rz] = rot(pt);
    return [cx + (rx - cenX) * s, cy - (ry - cenY) * s, rz];
  };
  return { project, scale: s };
}

function shadeHex(hexOrRgba, factor) {
  if (!hexOrRgba.startsWith("#")) return hexOrRgba;
  const h = hexOrRgba.slice(1);
  const r = Math.min(255, Math.round(parseInt(h.slice(0, 2), 16) * factor));
  const g = Math.min(255, Math.round(parseInt(h.slice(2, 4), 16) * factor));
  const b = Math.min(255, Math.round(parseInt(h.slice(4, 6), 16) * factor));
  return `rgb(${r},${g},${b})`;
}

function build3DFaces(pr, partIdx, th, { cutawayZ = false } = {}) {
  const faces = [];
  const baseFill = th.bg === "#0b1c30"
    ? ["#153a5e", "#1b4973", "#1e3d59", "#184b4d"][partIdx % 4]
    : ["#e6dfd1", "#d6e1ea", "#ebd7c8", "#d6e4da"][partIdx % 4];
  const capFill = shadeHex(baseFill, 1.12);
  const sideFill = shadeHex(baseFill, th.sideDark);
  const cutFill = th.bg === "#0b1c30" ? "#264e78" : "#d9b99b";

  const pushPoly = (pts3, fill, stroke = th.ink, sw = 1.15) => {
    if (cutawayZ && pts3.every(p => p[2] > 0.5)) return;
    faces.push({ pts3, fill, stroke, sw });
  };

  const addPrismRing = (origin, b, r0, r1, l0, l1, segs = 16, rIn0 = 0, rIn1 = 0) => {
    const maxA = Math.PI * 2;
    const capTop = [];
    const capBot = [];
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * maxA;
      const a1 = ((i + 1) / segs) * maxA;
      const c0 = Math.cos(a0), s0 = Math.sin(a0);
      const c1 = Math.cos(a1), s1 = Math.sin(a1);
      const p00 = worldPt(origin, b, c0 * r0, s0 * r0, l0);
      const p10 = worldPt(origin, b, c1 * r0, s1 * r0, l0);
      const p11 = worldPt(origin, b, c1 * r1, s1 * r1, l1);
      const p01 = worldPt(origin, b, c0 * r1, s0 * r1, l1);
      const bright = (i % 4 === 0 || i % 4 === 1) ? baseFill : sideFill;
      pushPoly([p00, p10, p11, p01], bright, th.ink, 0.85);
      if (rIn0 > 0) {
        const q00 = worldPt(origin, b, c0 * rIn0, s0 * rIn0, l0);
        const q10 = worldPt(origin, b, c1 * rIn0, s1 * rIn0, l0);
        const q11 = worldPt(origin, b, c1 * rIn1, s1 * rIn1, l1);
        const q01 = worldPt(origin, b, c0 * rIn1, s0 * rIn1, l1);
        pushPoly([q00, q10, q11, q01], shadeHex(baseFill, 0.68), th.hidden, 0.7);
        pushPoly([p01, p11, q11, q01], cutawayZ ? cutFill : capFill, th.ink, 1.0);
        pushPoly([p00, p10, q10, q00], cutawayZ ? cutFill : sideFill, th.ink, 0.85);
      } else {
        capTop.push(p01);
        capBot.push(p00);
      }
    }
    if (rIn0 === 0) {
      pushPoly(capTop, capFill, th.ink, 1.2);
      pushPoly(capBot, sideFill, th.ink, 0.9);
    }
  };

  if (pr.kind === "box") {
    const [cx, cy, cz] = pr.c;
    const [hx, hy, hz] = [pr.s[0] / 2, pr.s[1] / 2, pr.s[2] / 2];
    const zMax = cutawayZ ? Math.min(0, cz + hz) : cz + hz;
    const zMin = cz - hz;
    if (zMax > zMin) {
      const v = (dx, dy, zVal) => [cx + dx, cy + dy, zVal];
      pushPoly([v(-hx, hy, zMin), v(hx, hy, zMin), v(hx, hy, zMax), v(-hx, hy, zMax)], capFill, th.ink, 1.25);
      pushPoly([v(-hx, -hy, zMax), v(hx, -hy, zMax), v(hx, hy, zMax), v(-hx, hy, zMax)], cutawayZ && cz + hz > 0 ? cutFill : baseFill, th.ink, 1.25);
      pushPoly([v(hx, -hy, zMin), v(hx, -hy, zMax), v(hx, hy, zMax), v(hx, hy, zMin)], sideFill, th.ink, 1.15);
      pushPoly([v(-hx, -hy, zMin), v(-hx, -hy, zMax), v(-hx, hy, zMax), v(-hx, hy, zMin)], sideFill, th.ink, 1.15);
    }
    return faces;
  }

  if (pr.kind === "rod") {
    const segs = 10;
    const [x1, y1, z1] = pr.a, [x2, y2, z2] = pr.b;
    const dx = x2 - x1, dy = y2 - y1, dz = z2 - z1;
    const len = Math.max(1, Math.hypot(dx, dy, dz));
    const w = [dx / len, dy / len, dz / len];
    const tmp = Math.abs(w[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    const u0 = [w[1] * tmp[2] - w[2] * tmp[1], w[2] * tmp[0] - w[0] * tmp[2], w[0] * tmp[1] - w[1] * tmp[0]];
    const ul = Math.max(1e-3, Math.hypot(...u0));
    const u = u0.map(v => v / ul);
    const v = [w[1] * u[2] - w[2] * u[1], w[2] * u[0] - w[0] * u[2], w[0] * u[1] - w[1] * u[0]];
    addPrismRing(pr.a, { u, v, w }, pr.r, pr.r, 0, len, segs, 0, 0);
    return faces;
  }

  const b = basisOf(pr.ax);
  const origin = pr.pos ?? pr.c ?? [0, 0, 0];

  if (pr.kind === "tube") {
    addPrismRing(origin, b, pr.rOuter, pr.rOuter, pr.h0, pr.h1, 18, pr.rOuter - pr.t, pr.rOuter - pr.t);
  } else if (pr.kind === "cone") {
    addPrismRing(origin, b, pr.r0, pr.r1, pr.h0, pr.h1, 18, Math.max(2, pr.r0 - pr.t), Math.max(2, pr.r1 - pr.t));
  } else if (pr.kind === "cyl") {
    addPrismRing(origin, b, pr.r, pr.r2, -pr.len / 2, pr.len / 2, 16, 0, 0);
  } else if (pr.kind === "gear") {
    const { outer, inner } = gearOutline2D(pr.teeth, pr.pitchR, pr.addendum, pr.bore);
    const h = pr.thickness / 2;
    const topPts = outer.map(([x, y]) => worldPt(origin, b, x, y, h));
    const botPts = outer.map(([x, y]) => worldPt(origin, b, x, y, -h));
    for (let i = 0; i < outer.length; i++) {
      const nxt = (i + 1) % outer.length;
      pushPoly([botPts[i], botPts[nxt], topPts[nxt], topPts[i]], i % 2 === 0 ? baseFill : sideFill, th.ink, 0.75);
    }
    pushPoly(topPts, capFill, th.ink, 1.15);
    pushPoly(inner.map(([x, y]) => worldPt(origin, b, x, y, h)), th.bg, th.ink, 1.0);
  } else if (pr.kind === "thread") {
    addPrismRing(origin, b, pr.rInner, pr.rInner, -pr.len / 2, pr.len / 2, 14, 0, 0);
    const rings = Math.min(18, Math.max(4, Math.round(pr.len / Math.max(3, pr.pitch))));
    const step = pr.len / rings;
    for (let i = 0; i < rings; i++) {
      const z0 = -pr.len / 2 + i * step;
      addPrismRing(origin, b, pr.rOuter, pr.rOuter, z0, z0 + step * 0.48, 12, pr.rInner * 0.96, pr.rInner * 0.96);
    }
  } else if (pr.kind === "spring") {
    const segsPerTurn = 10;
    const total = Math.min(90, Math.max(18, pr.turns * segsPerTurn));
    const half = pr.len / 2;
    for (let i = 0; i < total; i++) {
      const t0 = i / total, t1 = (i + 1) / total;
      const a0 = t0 * pr.turns * Math.PI * 2, a1 = t1 * pr.turns * Math.PI * 2;
      const p0 = worldPt(origin, b, Math.cos(a0) * pr.radius, Math.sin(a0) * pr.radius, -half + t0 * pr.len);
      const p1 = worldPt(origin, b, Math.cos(a1) * pr.radius, Math.sin(a1) * pr.radius, -half + t1 * pr.len);
      pushPoly([p0, p1], th.ink, th.ink, Math.max(2, pr.wire * 0.45));
    }
  } else if (pr.kind === "hoop") {
    addPrismRing(origin, b, pr.R + pr.r, pr.R + pr.r, -pr.r, pr.r, 16, Math.max(2, pr.R - pr.r), Math.max(2, pr.R - pr.r));
  } else if (pr.kind === "ring_cyl") {
    for (let i = 0; i < pr.count; i++) {
      const a = (i / pr.count) * Math.PI * 2;
      const c = worldPt(origin, b, Math.cos(a) * pr.ringR, Math.sin(a) * pr.ringR, 0);
      addPrismRing(c, b, pr.partR, pr.partR, -pr.len / 2, pr.len / 2, 10, 0, 0);
    }
  } else if (pr.kind === "ring_sphere") {
    for (let i = 0; i < pr.count; i++) {
      const a = (i / pr.count) * Math.PI * 2;
      const c = worldPt(origin, b, Math.cos(a) * pr.ringR, Math.sin(a) * pr.ringR, 0);
      faces.push({ sphere: c, r: pr.ballR, fill: capFill, stroke: th.ink });
    }
  }
  return faces;
}

function renderIsoScene(parts, bounds, { cx, cy, w, h, exploded = false, cutawayZ = false, th }) {
  const offsetMap = exploded ? parts.map(p => p.explode) : null;
  const { project, scale } = isoCamera(bounds, cx, cy, w, h, offsetMap);
  const drawItems = [];

  if (exploded) {
    for (const part of parts) {
      if (part.explode.every(v => Math.abs(v) < 1)) continue;
      const c0 = partCentroid2D(part, pt => project(pt), [0, 0, 0]);
      const c1 = partCentroid2D(part, pt => project(pt), part.explode);
      drawItems.push({
        depth: -99999,
        svg: `<line x1="${n2(c0[0])}" y1="${n2(c0[1])}" x2="${n2(c1[0])}" y2="${n2(c1[1])}" stroke="${th.center}" stroke-width="1.2" stroke-dasharray="6 4"/>`,
      });
    }
  }

  const anchors = [];
  parts.forEach((part, idx) => {
    const off = exploded ? part.explode : [0, 0, 0];
    for (const pr of part.prims) {
      const shifted = shiftPrim(pr, off);
      const rawFaces = build3DFaces(shifted, idx, th, { cutawayZ });
      for (const f of rawFaces) {
        if (f.sphere) {
          const [px, py, pz] = project(f.sphere);
          drawItems.push({
            depth: pz,
            svg: `<circle cx="${n2(px)}" cy="${n2(py)}" r="${n2(Math.max(2.5, f.r * scale))}" fill="${f.fill}" stroke="${f.stroke}" stroke-width="1.2"/>`,
          });
        } else if (f.pts3.length === 2) {
          const a = project(f.pts3[0]), b = project(f.pts3[1]);
          drawItems.push({
            depth: (a[2] + b[2]) / 2,
            svg: `<line x1="${n2(a[0])}" y1="${n2(a[1])}" x2="${n2(b[0])}" y2="${n2(b[1])}" stroke="${f.stroke}" stroke-width="${n2(Math.min(4.2, Math.max(1.5, f.sw)))}" stroke-linecap="round"/>`,
          });
        } else if (f.pts3.length >= 3) {
          const projected = f.pts3.map(project);
          const avgZ = projected.reduce((s, p) => s + p[2], 0) / projected.length;
          const ptsStr = projected.map(p => `${n2(p[0])},${n2(p[1])}`).join(" ");
          drawItems.push({
            depth: avgZ,
            svg: `<polygon points="${ptsStr}" fill="${f.fill}" stroke="${f.stroke}" stroke-width="${f.sw}" stroke-linejoin="round"/>`,
          });
        }
      }
    }
    const anchor = partCentroid2D(part, pt => project(pt), off);
    anchors.push({ index: part.index, name: part.name, ax: anchor[0], ay: anchor[1] });
  });

  drawItems.sort((a, b) => a.depth - b.depth);
  return { svg: drawItems.map(i => i.svg).join("\n"), anchors };
}

function renderCalloutBadges(anchors, box, th) {
  const mono = `"JetBrains Mono", "DejaVu Sans Mono", monospace`;
  const sans = `"Noto Sans SC", "PingFang SC", "Microsoft YaHei", "DejaVu Sans", sans-serif`;
  const midX = box.x + box.w / 2;
  const left = anchors.filter(a => a.ax <= midX).sort((a, b) => a.ay - b.ay);
  const right = anchors.filter(a => a.ax > midX).sort((a, b) => a.ay - b.ay);

  const layoutSide = (list, side) => {
    const padY = 26;
    const minY = box.y + 34, maxY = box.y + box.h - 24;
    const step = list.length > 1 ? Math.min(44, (maxY - minY) / Math.max(1, list.length - 1)) : 0;
    const bx = side === "left" ? box.x + 28 : box.x + box.w - 28;
    return list.map((a, idx) => {
      const by = list.length === 1 ? a.ay : minY + idx * step + padY * 0;
      const clampedY = Math.max(minY, Math.min(maxY, by));
      const elbowX = side === "left" ? bx + 18 : bx - 18;
      return `<g>
  <polyline points="${n2(a.ax)},${n2(a.ay)} ${n2(elbowX)},${n2(clampedY)} ${n2(bx)},${n2(clampedY)}" fill="none" stroke="${th.accent}" stroke-width="1.25"/>
  <circle cx="${n2(a.ax)}" cy="${n2(a.ay)}" r="3.2" fill="${th.accent}"/>
  <circle cx="${n2(bx)}" cy="${n2(clampedY)}" r="12" fill="${th.badgeBg}" stroke="${th.badgeStroke}" stroke-width="1.6"/>
  <text x="${n2(bx)}" y="${n2(clampedY + 4)}" text-anchor="middle" fill="${th.badgeText}" font-family=${JSON.stringify(mono)} font-size="11.5" font-weight="700">${a.index}</text>
  <text x="${n2(side === "left" ? bx + 18 : bx - 18)}" y="${n2(clampedY - 4)}" text-anchor="${side === "left" ? "start" : "end"}" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="11.5" font-weight="600">${escXml(a.name)}</text>
</g>`;
    }).join("\n");
  };

  return `${layoutSide(left, "left")}\n${layoutSide(right, "right")}`;
}

// ─────────────── Individual Sheet Builders ───────────────

function buildThreeViewSvg(compiled, th) {
  const { bounds, geometryParts: parts } = compiled;
  const W = Math.max(20, bounds[1][0] - bounds[0][0]);
  const H = Math.max(20, bounds[1][1] - bounds[0][1]);
  const D = Math.max(20, bounds[1][2] - bounds[0][2]);
  const cx = (bounds[0][0] + bounds[1][0]) / 2;
  const cy = (bounds[0][1] + bounds[1][1]) / 2;
  const cz = (bounds[0][2] + bounds[1][2]) / 2;

  const leftAreaW = 860, areaH = 770;
  const gapX = 95, gapY = 85;
  const scale = Math.min((leftAreaW - gapX) / (W + D), (areaH - gapY) / (H + D));
  const frontW = W * scale, frontH = H * scale;
  const leftW = D * scale, topH = D * scale;

  const frontX = 95 + frontW / 2;
  const frontY = 95 + frontH / 2;
  const topX = frontX;
  const topY = 95 + frontH + gapY + topH / 2;
  const leftX = 95 + frontW + gapX + leftW / 2;
  const leftY = frontY;

  const projFront = ([x, y]) => [frontX + (x - cx) * scale, frontY - (y - cy) * scale];
  const projTop = ([x, _y, z]) => [topX + (x - cx) * scale, topY + (z - cz) * scale];
  const projLeft = ([_x, y, z]) => [leftX + (z - cz) * scale, leftY - (y - cy) * scale];

  const drawSet = (viewDir, proj) => parts.map((p, idx) =>
    p.prims.map(pr => drawOrthoPrim(pr, viewDir, proj, scale, idx, th, false)).join("\n")
  ).join("\n");

  // Shared fold & projection alignment guides
  const foldX = 95 + frontW + gapX * 0.45;
  const foldY = 95 + frontH + gapY * 0.45;
  const sans = `"Noto Sans SC", "PingFang SC", "Microsoft YaHei", "DejaVu Sans", sans-serif`;
  const mono = `"JetBrains Mono", "DejaVu Sans Mono", monospace`;

  const dimLine = (x1, y1, x2, y2, label) => {
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    return `<g>
  <line x1="${n2(x1)}" y1="${n2(y1)}" x2="${n2(x2)}" y2="${n2(y2)}" stroke="${th.center}" stroke-width="1.2" marker-start="url(#arrow-end)" marker-end="url(#arrow-end)"/>
  <rect x="${n2(mx - 28)}" y="${n2(my - 9)}" width="56" height="18" rx="3" fill="${th.bg}"/>
  <text x="${n2(mx)}" y="${n2(my + 4)}" text-anchor="middle" fill="${th.accent}" font-family=${JSON.stringify(mono)} font-size="11.5" font-weight="700">${escXml(label)}</text>
</g>`;
  };

  const iso = renderIsoScene(parts, bounds, { cx: 1185, cy: 360, w: 380, h: 420, exploded: false, cutawayZ: false, th });

  return `${svgHeader(1440, 900, th)}
<g>
  <!-- Projection fold & miter lines -->
  <line x1="65" y1="${n2(foldY)}" x2="${n2(foldX + 20)}" y2="${n2(foldY)}" stroke="${th.borderSoft}" stroke-width="1" stroke-dasharray="4 4"/>
  <line x1="${n2(foldX)}" y1="65" x2="${n2(foldX)}" y2="${n2(foldY + 20)}" stroke="${th.borderSoft}" stroke-width="1" stroke-dasharray="4 4"/>
  <line x1="${n2(foldX)}" y1="${n2(foldY)}" x2="${n2(foldX + Math.min(leftW + 40, 260))}" y2="${n2(foldY + Math.min(topH + 40, 260))}" stroke="${th.accent}" stroke-width="1" stroke-dasharray="5 4"/>

  <!-- Projection labels -->
  <text x="${n2(frontX)}" y="66" text-anchor="middle" fill="${th.inkMid}" font-family=${JSON.stringify(sans)} font-size="13" font-weight="700">主视图 FRONT (+Z → -Z)</text>
  <text x="${n2(topX)}" y="${n2(95 + frontH + gapY + topH + 38)}" text-anchor="middle" fill="${th.inkMid}" font-family=${JSON.stringify(sans)} font-size="13" font-weight="700">俯视图 TOP (+Y → -Y)</text>
  <text x="${n2(leftX)}" y="66" text-anchor="middle" fill="${th.inkMid}" font-family=${JSON.stringify(sans)} font-size="13" font-weight="700">左视图 LEFT (-X → +X)</text>

  <!-- Rendered Views -->
  ${drawSet("z", projFront)}
  ${drawSet("y", projTop)}
  ${drawSet("x", projLeft)}

  <!-- Overall Dimensions (mm) -->
  ${dimLine(frontX - frontW / 2, 95 + frontH + 22, frontX + frontW / 2, 95 + frontH + 22, `${Math.round(W)} mm`)}
  ${dimLine(62, frontY - frontH / 2, 62, frontY + frontH / 2, `${Math.round(H)}`)}
  ${dimLine(leftX - leftW / 2, 95 + frontH + 22, leftX + leftW / 2, 95 + frontH + 22, `${Math.round(D)} mm`)}

  <!-- Isometric 3D reference card -->
  <rect x="985" y="48" width="410" height="635" fill="${th.panelBg}" stroke="${th.borderSoft}" stroke-width="1.3"/>
  <text x="1005" y="76" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="14" font-weight="700">三维轴测参照 · 3D ISOMETRIC</text>
  <text x="1005" y="96" fill="${th.inkMute}" font-family=${JSON.stringify(mono)} font-size="11">${escXml(compiled.summary)}</text>
  ${iso.svg}
  <text x="1005" y="616" fill="${th.inkMute}" font-family=${JSON.stringify(sans)} font-size="11.5">技术要求 / NOTES:</text>
  <text x="1005" y="636" fill="${th.inkMid}" font-family=${JSON.stringify(sans)} font-size="11.5">1. 单位毫米(mm)，左右对称面置于 z = 0；</text>
  <text x="1005" y="656" fill="${th.inkMid}" font-family=${JSON.stringify(sans)} font-size="11.5">2. 未注倒角 C1.5，粗实线 2.0 px，虚线表不可见内孔。</text>
</g>
${renderTitleBlock({ x: 985, y: 698, w: 410, h: 158, meta: compiled, sheetTitle: "第一角工程三视图", viewLabel: "THREE-VIEW", th })}
</svg>`;
}

function buildSectionSvg(compiled, th) {
  const { bounds, geometryParts: parts } = compiled;
  const W = Math.max(20, bounds[1][0] - bounds[0][0]);
  const H = Math.max(20, bounds[1][1] - bounds[0][1]);
  const cx = (bounds[0][0] + bounds[1][0]) / 2;
  const cy = (bounds[0][1] + bounds[1][1]) / 2;

  const box = { x: 46, y: 48, w: 910, h: 808 };
  const scale = Math.min((box.w - 260) / W, (box.h - 140) / H);
  const sx = box.x + box.w / 2;
  const sy = box.y + box.h / 2 + 12;
  const proj = ([x, y]) => [sx + (x - cx) * scale, sy - (y - cy) * scale];

  const sectionDraw = parts.map((p, idx) =>
    p.prims.map(pr => drawOrthoPrim(pr, "z", proj, scale, idx, th, true)).join("\n")
  ).join("\n");

  const anchors = parts.map(p => {
    const [ax, ay] = partCentroid2D(p, proj);
    return { index: p.index, name: p.name, ax, ay };
  });

  const isoCut = renderIsoScene(parts, bounds, { cx: 1185, cy: 235, w: 380, h: 270, exploded: false, cutawayZ: true, th });
  const sans = `"Noto Sans SC", "PingFang SC", "Microsoft YaHei", "DejaVu Sans", sans-serif`;
  const mono = `"JetBrains Mono", "DejaVu Sans Mono", monospace`;

  const bomRows = parts.slice(0, 8).map((p, i) => {
    const y = 468 + i * 27;
    return `<line x1="985" y1="${y + 7}" x2="1395" y2="${y + 7}" stroke="${th.borderSoft}" stroke-width="0.7"/>
  <text x="1002" y="${y}" fill="${th.accent}" font-family=${JSON.stringify(mono)} font-size="11.5" font-weight="700">${p.index}</text>
  <text x="1032" y="${y}" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="11.5">${escXml(p.name)}</text>
  <text x="1195" y="${y}" fill="${th.inkMute}" font-family=${JSON.stringify(sans)} font-size="11">${escXml(p.material)}</text>`;
  }).join("\n");

  return `${svgHeader(1440, 900, th)}
<g>
  <rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" fill="${th.panelBg}" stroke="${th.borderSoft}" stroke-width="1.3"/>
  <text x="${box.x + 22}" y="${box.y + 32}" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="16" font-weight="700">A — A 全剖视图（z = 0 对称剖面）</text>
  <text x="${box.x + 22}" y="${box.y + 52}" fill="${th.accent}" font-family=${JSON.stringify(mono)} font-size="11.5">SECTION A-A (Z = 0) · 45°/135° HATCHING PER COMPONENT</text>
  ${sectionDraw}
  ${renderCalloutBadges(anchors, box, th)}

  <!-- 3D Cutaway Card -->
  <rect x="975" y="48" width="420" height="350" fill="${th.panelBg}" stroke="${th.borderSoft}" stroke-width="1.3"/>
  <text x="995" y="76" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="14" font-weight="700">三维半剖透视 · z ≤ 0 CUTAWAY</text>
  ${isoCut.svg}

  <!-- Section BOM Card -->
  <rect x="975" y="410" width="420" height="275" fill="${th.panelAlt}" stroke="${th.borderSoft}" stroke-width="1.3"/>
  <text x="995" y="436" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="13.5" font-weight="700">剖面零件与工程材料表 (BOM)</text>
  ${bomRows}
</g>
${renderTitleBlock({ x: 975, y: 698, w: 420, h: 158, meta: compiled, sheetTitle: "z=0 全剖视图", viewLabel: "FULL SECTION", th })}
</svg>`;
}

function buildExplodedSvg(compiled, th) {
  const { bounds, geometryParts: parts } = compiled;
  const box = { x: 46, y: 48, w: 910, h: 808 };
  const isoExp = renderIsoScene(parts, bounds, {
    cx: box.x + box.w / 2,
    cy: box.y + box.h / 2 + 16,
    w: box.w - 220,
    h: box.h - 110,
    exploded: true,
    cutawayZ: false,
    th,
  });

  const sans = `"Noto Sans SC", "PingFang SC", "Microsoft YaHei", "DejaVu Sans", sans-serif`;
  const mono = `"JetBrains Mono", "DejaVu Sans Mono", monospace`;
  const sorted = [...parts].sort((a, b) => (a.stage?.[0] ?? 1) - (b.stage?.[0] ?? 1));

  const seqRows = sorted.slice(0, 10).map((p, i) => {
    const y = 128 + i * 52;
    const isBase = p.explode.every(v => Math.abs(v) < 0.5);
    const vecStr = isBase ? "基准固定 [0,0,0]" : `Δ [${p.explode.map(v => Math.round(v)).join(", ")}] mm`;
    return `<rect x="992" y="${y - 18}" width="388" height="44" rx="5" fill="${th.panelBg}" stroke="${th.borderSoft}" stroke-width="0.9"/>
  <circle cx="1014" cy="${y + 4}" r="11" fill="${th.badgeBg}" stroke="${th.badgeStroke}" stroke-width="1.4"/>
  <text x="1014" y="${y + 8}" text-anchor="middle" fill="${th.badgeText}" font-family=${JSON.stringify(mono)} font-size="11" font-weight="700">${p.index}</text>
  <text x="1034" y="${y}" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="12.5" font-weight="700">${escXml(p.name)} <tspan fill="${th.inkMute}" font-size="10.5">(${escXml(p.material)})</tspan></text>
  <text x="1034" y="${y + 16}" fill="${th.inkMid}" font-family=${JSON.stringify(mono)} font-size="10.5">${escXml(p.role)} · ${escXml(vecStr)}</text>`;
  }).join("\n");

  return `${svgHeader(1440, 900, th)}
<g>
  <rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" fill="${th.panelBg}" stroke="${th.borderSoft}" stroke-width="1.3"/>
  <text x="${box.x + 22}" y="${box.y + 32}" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="16" font-weight="700">分层爆炸装配拆解图 · EXPLODED ASSEMBLY</text>
  <text x="${box.x + 22}" y="${box.y + 52}" fill="${th.accent}" font-family=${JSON.stringify(mono)} font-size="11.5">REVERSE-DISASSEMBLY ORDER · DASHED COAXIAL GUIDE LINES</text>
  ${isoExp.svg}
  ${renderCalloutBadges(isoExp.anchors, box, th)}

  <!-- Disassembly Order & BOM Panel -->
  <rect x="975" y="48" width="420" height="637" fill="${th.panelAlt}" stroke="${th.borderSoft}" stroke-width="1.3"/>
  <text x="995" y="76" fill="${th.ink}" font-family=${JSON.stringify(sans)} font-size="14" font-weight="700">逆序拆解清单 · DISASSEMBLY &amp; BOM</text>
  <text x="995" y="95" fill="${th.inkMute}" font-family=${JSON.stringify(sans)} font-size="11">按装配逆序（外部紧固 → 传动件 → 核心基座）排列</text>
  ${seqRows}
</g>
${renderTitleBlock({ x: 975, y: 698, w: 420, h: 158, meta: compiled, sheetTitle: "分层爆炸拆解图", viewLabel: "EXPLODED VIEW", th })}
</svg>`;
}

/**
 * Render technical engineering drawing SVG sheets for a compiled Inkwork assembly.
 * Returns `[{ name, label, mime: "image/svg+xml", base64 }]`.
 */
export function renderInkworkSvgViews({ compiled, view = "all", theme = "blueprint" }) {
  if (!compiled?.geometryParts?.length || !compiled?.bounds) {
    throw new Error("Inkwork 内置制图缺少已编译的三维几何装配体 / Missing compiled 3D geometry");
  }
  const th = THEMES[theme === "paper" ? "paper" : "blueprint"];
  const wanted = view === "all" ? ["three-view", "section", "exploded"] : [view];
  const sheets = [];

  for (const mode of wanted) {
    if (mode === "three-view") {
      const svg = buildThreeViewSvg(compiled, th);
      sheets.push({
        name: `${compiled.machineId}-three-view.svg`,
        label: "第一角工程三视图",
        mime: "image/svg+xml",
        base64: Buffer.from(svg, "utf8").toString("base64"),
      });
    } else if (mode === "section") {
      const svg = buildSectionSvg(compiled, th);
      sheets.push({
        name: `${compiled.machineId}-section.svg`,
        label: "z=0 全剖视图",
        mime: "image/svg+xml",
        base64: Buffer.from(svg, "utf8").toString("base64"),
      });
    } else if (mode === "exploded") {
      const svg = buildExplodedSvg(compiled, th);
      sheets.push({
        name: `${compiled.machineId}-exploded.svg`,
        label: "分层爆炸拆解图",
        mime: "image/svg+xml",
        base64: Buffer.from(svg, "utf8").toString("base64"),
      });
    }
  }
  return sheets;
}
