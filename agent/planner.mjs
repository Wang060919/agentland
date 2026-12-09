// Planner: turns one sentence from the owner into concrete needs, each with the catalog
// listings that could satisfy it, the input to send and how many units to buy.
// The LLM only UNDERSTANDS the request; which seller gets the money is decided by the
// deterministic scorer (agent/scorer.mjs), so every spend is explainable and auditable.

/** How to call each provider — given to the LLM and used by the rule fallback. */
export const INPUT_HINT = {
  wordlink: '{"prompt": "<给模型的指令>"}',
  "fake-wordlink": '{"prompt": "<给模型的指令>"}',
  rtmpose: '{"exercise": "squat|pushup|...", "reps": <目标次数>}，units = 目标次数',
  "gpu-node": '{"job": "<任务>", "minutes": <分钟>}，units = 分钟数',
  "agentland-skill": '{"payload": {<技能表单字段>}}',
  chronicle: '{"query": "<查询>"}',
  "wordlink-license": "{}",
  inkwork: '{"prompt": "<要绘制的机械装置或零件描述>", "view": "all|three-view|section|exploded", "theme": "blueprint|paper"}',
};

const RULES = [
  { re: /英语|单词|造句|口语|词汇|vocab|english|翻译|wordlink|sentence|example/i, assetType: "Model", match: /wordlink/i, exclude: /license|weights/i, need: { zh: "英语词汇 / 造句练习", en: "English vocabulary / example sentences" }, input: task => ({ prompt: task }) },
  { re: /深蹲|俯卧撑|健身|训练|运动|squat|push.?up|姿态|workout|exercise|reps?\b/i, assetType: "Physical", need: { zh: "实时姿态识别，盯动作计数", en: "Real-time pose recognition and rep counting" }, input: task => ({ exercise: /俯卧撑|push/i.test(task) ? "pushup" : "squat", reps: Number(task.match(/(\d+)\s*(个|次|下|reps?|squats?|push.?ups?)/i)?.[1] ?? 10) }), units: task => Number(task.match(/(\d+)\s*(个|次|下|reps?|squats?|push.?ups?)/i)?.[1] ?? 10) },
  { re: /gpu|算力|微调|训练模型|fine.?tune|显卡|compute/i, assetType: "Compute", need: { zh: "GPU 算力", en: "GPU compute" }, input: task => ({ job: task, minutes: Number(task.match(/(\d+)\s*(分钟|min)/i)?.[1] ?? 5) }), units: task => Number(task.match(/(\d+)\s*(分钟|min)/i)?.[1] ?? 5) },
  { re: /海报|喜茶|poster/i, assetType: "Skill", match: /海报|poster/i, need: { zh: "生成海报", en: "Generate a poster" }, input: () => ({ payload: {} }) },
  { re: /诗|心情|poem|mood/i, assetType: "Skill", match: /诗|poem/i, need: { zh: "写一句心情短诗", en: "Write a one-line mood poem" }, input: task => ({ payload: { mood: task } }) },
  { re: /制图|三视图|爆炸图|剖面|剖视|工程图|机械|千斤顶|联轴器|减速器|轴承|齿轮|drawing|blueprint|inkwork/i, assetType: "Skill", match: /制图|inkwork/i, need: { zh: "机械制图", en: "Mechanical drawing" }, input: task => ({ prompt: task, view: "all", theme: "blueprint" }) },
  { re: /数据|编年史|事件|查询|chronicle|query/i, assetType: "Data", need: { zh: "查询世界数据", en: "Query world data" }, input: task => ({ query: task }) },
  { re: /新技能|造一个技能|技能锻造|new skill|forge/i, assetType: "Skill", match: /锻造|forge/i, need: { zh: "锻造新技能", en: "Forge a new skill" }, input: task => ({ payload: { idea: task } }) },
];

function unitsFor(listing, units) {
  if (listing.pricingModel === "License" || listing.pricingModel === "Escrow") return 1;
  return Math.max(1, Math.min(500, Math.round(Number(units) || 1)));
}

export function planWithRules(task, catalog) {
  const live = catalog.filter(l => l.ledgerListingId && l.active !== false);
  const steps = [];
  for (const rule of RULES) {
    if (!rule.re.test(task)) continue;
    const candidates = live.filter(l => l.assetType === rule.assetType && (!rule.match || rule.match.test(`${l.id} ${l.name}`)) && (!rule.exclude || !rule.exclude.test(`${l.id} ${l.name}`)));
    if (!candidates.length) continue;
    steps.push({
      need: rule.need,
      candidateIds: candidates.map(c => c.id),
      input: rule.input(task),
      units: rule.units ? rule.units(task) : 1,
    });
  }
  return { planner: "rules", steps };
}

export async function planWithLLM(task, catalog, llm) {
  const live = catalog.filter(l => l.ledgerListingId && l.active !== false);
  const menu = live.map(l => ({ id: l.id, name: l.name, type: l.assetType, pricing: l.pricingModel, unit: l.unit, what: l.description, input: INPUT_HINT[l.provider] ?? "{}" }));
  const system = `你是 AgentLand 里的个人 Agent「Dotti」的需求规划器。主人说一句话（可能是中文或英文），你把它拆成 1~3 个需要购买的能力需求。
只能从给定的能力目录里选。对每个需求，列出所有「功能上都能满足」的候选 id（同一种能力可能有多个卖家，全部列出，不要替主人挑便宜的或判断真假——比价和信誉由后续规则决定）。
为每个需求写好调用输入（严格按候选的 input 格式）和购买数量 units（按次=1；按分钟=分钟数；物理姿态=目标动作次数）。
目录里没有能满足的需求就不要写。need 和 note 都要同时给中文和英文（界面是双语的）。
只输出 JSON：{"steps":[{"need":"中文一句话","needEn":"English one-liner","candidateIds":["id",...],"input":{...},"units":1}],"note":"给主人的一句话（中文）","noteEn":"one line to the owner (English)"}`;
  const user = `主人说：「${task}」\n\n能力目录：\n${JSON.stringify(menu, null, 1)}`;
  const out = await llm.json({ system, user });
  const ids = new Set(live.map(l => l.id));
  const steps = (Array.isArray(out.steps) ? out.steps : [])
    .map(s => ({
      need: { zh: String(s.need ?? "").slice(0, 120), en: String(s.needEn ?? s.need ?? "").slice(0, 160) },
      candidateIds: (Array.isArray(s.candidateIds) ? s.candidateIds : []).map(String).filter(id => ids.has(id)),
      input: s.input && typeof s.input === "object" ? s.input : {},
      units: Number(s.units) || 1,
    }))
    .filter(s => s.need.zh && s.candidateIds.length)
    .slice(0, 3);
  const note = typeof out.note === "string" ? { zh: out.note.slice(0, 200), en: String(out.noteEn ?? out.note).slice(0, 260) } : undefined;
  return { planner: `llm:${llm.model}`, steps, note };
}

/** LLM first, rules as fallback (no key, timeout, or an empty / invalid plan). */
export async function planTask(task, catalog, llm) {
  if (llm) {
    try {
      const plan = await planWithLLM(task, catalog, llm);
      if (plan.steps.length) return normalize(plan, catalog);
      return { ...normalize(planWithRules(task, catalog), catalog), fallbackReason: { zh: "LLM 没有给出可用需求", en: "the LLM returned no usable need" } };
    } catch (error) {
      return { ...normalize(planWithRules(task, catalog), catalog), fallbackReason: { zh: `LLM 不可用：${error.message}`, en: `LLM unavailable: ${error.message}` } };
    }
  }
  return normalize(planWithRules(task, catalog), catalog);
}

function normalize(plan, catalog) {
  const byId = new Map(catalog.map(l => [l.id, l]));
  // Same capability from different sellers must be compared like-for-like: if the plan names a
  // listing, also offer every other live listing of the same asset type whose name shares its model.
  for (const step of plan.steps) {
    const first = byId.get(step.candidateIds[0]);
    for (const l of catalog) {
      if (!l.ledgerListingId || step.candidateIds.includes(l.id) || !first) continue;
      const base = s => s.toLowerCase().replace(/[（(].*?[)）]/g, "").replace(/\s+/g, " ").trim();
      if (l.assetType === first.assetType && l.pricingModel === first.pricingModel && base(l.name) === base(first.name)) step.candidateIds.push(l.id);
    }
    step.units = unitsFor(first ?? {}, step.units);
  }
  return plan;
}
