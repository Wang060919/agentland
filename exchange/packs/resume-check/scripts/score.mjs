// Deterministic resume metrics. Usage: score.mjs <path-to-resume>
import { readFileSync } from "node:fs";

const text = readFileSync(process.argv[2], "utf8");
const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
const bullets = lines.filter(l => /^[-•·*\d]/.test(l) || l.length > 12);
const cjk = (text.match(/[一-鿿]/g) ?? []).length;
const words = (text.match(/[A-Za-z]+/g) ?? []).length;
const size = cjk + words;

const quantified = bullets.filter(l => /\d+(\.\d+)?\s*(%|％|万|亿|k|K|w|W|倍|人|个|次|天|周|月|年|ms|秒|小时|元|美元|\+)/.test(l));
const weak = bullets.filter(l => /^[-•·*\s\d.、)）]*(负责|参与|协助|配合|跟进|Responsible for|Participated|Assisted|Helped)/i.test(l));
const sections = {
  contact: /(@|电话|手机|邮箱|email|phone|微信|\b1[3-9]\d{9}\b)/i.test(text),
  education: /(教育|学历|大学|学院|本科|硕士|博士|education|university|bachelor|master)/i.test(text),
  experience: /(经历|经验|工作|实习|项目|experience|employment|project)/i.test(text),
  skills: /(技能|技术栈|掌握|熟悉|skills|stack|proficient)/i.test(text),
};
const present = Object.values(sections).filter(Boolean).length;

const clamp = (v, max) => Math.max(0, Math.min(max, Math.round(v)));
const scores = {
  quantified: clamp((quantified.length / Math.max(3, bullets.length * 0.4)) * 30, 30),
  action: clamp(20 - (weak.length / Math.max(1, bullets.length)) * 28, 20),
  structure: clamp(present * 5, 20),
  density: size < 150 ? 4 : size < 400 ? 9 : size <= 900 ? 15 : size <= 1300 ? 10 : 5,
  targeting: clamp(((text.match(/(React|Vue|TypeScript|Node|Python|Java|Go|SQL|Docker|Kubernetes|AWS|Figma|Excel|PyTorch|TensorFlow|Redis|Rust|Swift|Kotlin|Linux|Git)/gi) ?? []).length) * 2.5, 15),
};
const issues = [];
if (quantified.length === 0) issues.push("没有任何带数字的成果");
if (weak.length) issues.push(`${weak.length} 条要点以「负责 / 参与 / 协助」这类弱动词开头`);
for (const [k, ok] of Object.entries(sections)) if (!ok) issues.push(`缺少模块：${{ contact: "联系方式", education: "教育", experience: "经历", skills: "技能" }[k]}`);
if (size < 400) issues.push(`篇幅偏短（约 ${size} 字 / 词）`);
if (size > 900) issues.push(`篇幅偏长（约 ${size} 字 / 词）`);

console.log(JSON.stringify({
  total: Object.values(scores).reduce((a, b) => a + b, 0),
  scores, size, bullets: bullets.length, quantifiedBullets: quantified.length, weakBullets: weak.slice(0, 5), sections, issues,
}, null, 1));
