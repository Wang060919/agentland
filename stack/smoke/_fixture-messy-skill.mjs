// A deliberately messy upload used by the skill smoke test and manual checks: no SKILL.md,
// a wrapper folder, a Chinese file name, a nested script, a shell script, an image, junk files.
export const MESSY_SKILL_FILES = [
  { path: "合同小助手/README.md", text: `# 合同风险速查

我平时帮朋友看租房合同、劳动合同的做法，整理成了这个包。

用法：把合同全文给我，我会
1. 先跑 tools/find_clauses.py 把合同按条拆开，并标出命中的风险关键词（押金、违约金、自动续约、单方解除、管辖）
2. 对照 docs/风险清单.md 里的口径，逐条判断是「正常」「要问清楚」还是「建议修改」
3. 出一份报告：一句话结论 + 风险条款表（条款原文、风险等级、为什么、建议怎么改）+ 签之前要问对方的三个问题

注意：我不是律师，报告里要写明这只是风险提示，不是法律意见。金额、日期一律引用原文，不要自己算。
` },
  { path: "合同小助手/docs/风险清单.md", text: `# 风险清单（判断口径）

| 类别 | 正常 | 要问清楚 | 建议修改 |
|---|---|---|---|
| 押金 | 不超过两个月租金，写明退还期限 | 没写退还期限 | 超过三个月，或「概不退还」 |
| 违约金 | 不超过合同总额 20% | 只约束一方 | 超过 30%，或与实际损失明显不成比例 |
| 自动续约 | 到期前可书面通知不续 | 通知期超过 60 天 | 不通知即自动续约且无法解除 |
| 单方解除 | 双方对等 | 只有一方有权解除 | 一方可随时无责解除 |
| 管辖 | 被告所在地或合同履行地 | 约定仲裁但没写机构 | 约定在对方所在地且明显不便 |
` },
  { path: "合同小助手/tools/find_clauses.py", text: `import json, re, sys

KEYWORDS = {"押金": "deposit", "违约金": "penalty", "自动续约": "auto_renewal", "单方解除": "unilateral_termination", "解除": "termination", "管辖": "jurisdiction", "仲裁": "arbitration"}

def main(path):
    text = open(path, encoding="utf-8").read()
    parts = [p.strip() for p in re.split(r"(?m)^(?=第[一二三四五六七八九十百0-9]+条)", text) if p.strip()]
    if len(parts) <= 1:
        parts = [p.strip() for p in re.split(r"\\n\\s*\\n", text) if p.strip()]
    clauses = []
    for i, body in enumerate(parts, 1):
        hits = sorted({tag for word, tag in KEYWORDS.items() if word in body})
        clauses.append({"no": i, "text": body[:400], "risk_tags": hits})
    print(json.dumps({"clauses": len(clauses), "flagged": sum(1 for c in clauses if c["risk_tags"]), "items": clauses}, ensure_ascii=False))

if __name__ == "__main__":
    main(sys.argv[1])
` },
  { path: "合同小助手/run.sh", text: "#!/bin/sh\npython tools/find_clauses.py \"$1\"\n" },
  { path: "合同小助手/cover.png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]) },
  { path: "合同小助手/.DS_Store", bytes: Buffer.from([0, 0, 0, 1]) },
  { path: "__MACOSX/合同小助手/._README.md", bytes: Buffer.from([0, 5, 22, 7]) },
];

export const SAMPLE_CONTRACT = `房屋租赁合同

第一条 租赁期限自 2026 年 12 月 1 日起至 2027 年 11 月 30 日止，月租金 4500 元。
第二条 乙方应于签约当日支付押金 18000 元，合同终止后押金概不退还。
第三条 任何一方违约，应向对方支付违约金，金额为合同总额的 50%。
第四条 合同到期前乙方未提前 90 天书面通知的，本合同自动续约一年。
第五条 甲方有权随时单方解除本合同且不承担任何责任。
第六条 因本合同发生的争议，由甲方所在地人民法院管辖。
`;
