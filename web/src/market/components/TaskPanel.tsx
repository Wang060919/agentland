import { useEffect, useRef, useState } from "react";
import { AGENT_URL, getDecision, logText, stepStatus, submitTask, type Decision } from "../../agent/lib/tasks";
import { useProfile } from "../../agent/lib/profile";
import { clock } from "../../shell/lib/ledger";
import { getLang, pick, quoted, tr } from "../../shell/lib/i18n";
import { Button, Card, Notice, Seal, SectionTitle, inputCls } from "../../shell/components/ui";

const examples = () => [
  tr("明天要考英语，帮我用 ubiquitous 和 candid 各造一个例句", "English exam tomorrow — give me one example sentence each for ubiquitous and candid"),
  tr("盯着我做 15 个深蹲", "Watch me do 15 squats"),
  tr("帮我准备英语口语练习，再盯着我做 20 个俯卧撑", "Help me practise spoken English, then watch me do 20 push-ups"),
  tr("租 10 分钟 GPU 微调一下模型", "Rent 10 minutes of GPU to fine-tune a model"),
];

const candName = (c: { name: string; nameEn?: string }) => (getLang() === "en" ? c.nameEn || c.name : c.name);

export function DecisionView({ decision, dark = false }: { decision: Decision; dark?: boolean }) {
  const mute = dark ? "text-cream-dim" : "text-mute";
  const planner = decision.planner?.startsWith("llm")
    ? tr(`大模型（${decision.planner.slice(4)}）理解需求`, `LLM (${decision.planner.slice(4)}) understands the request`)
    : decision.planner === "rules" ? tr("规则", "rules") : "…";
  return (
    <div className="space-y-3">
      <div className={`flex flex-wrap items-center gap-2 text-[12px] ${mute}`}>
        <span>{tr("规划：", "Planning: ")}{planner}</span>
        <span>·</span><span>{tr("比价与花钱：确定性规则（可审计）", "Pricing & spending: deterministic rules (auditable)")}</span>
      </div>
      {decision.note && <p className={`text-[13.5px] ${dark ? "text-cream" : "text-ink-2"}`}>{quoted(pick(decision.note))}</p>}
      {decision.steps.map((s, i) => {
        const st = stepStatus(s.status);
        return (
          <div key={i} className={`rounded-lg border p-3 ${dark ? "border-[#b67c4238] bg-stage-3" : "border-line bg-paper"}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[14px] font-semibold">{i + 1}. {pick(s.need)}</span>
              <span className="flex items-center gap-2">
                {s.orderId && <a className={`num text-[12px] underline decoration-dotted underline-offset-2 ${dark ? "text-amber" : "text-seal"}`} href={`#/order/${s.orderId}`}>{tr("订单", "Order")} #{s.orderId}</a>}
                <Seal tone={st.tone}>{st.label}</Seal>
              </span>
            </div>
            {s.reason && <p className={`mt-1.5 text-[13px] leading-relaxed ${dark ? "text-cream" : "text-ink-2"}`}>{pick(s.reason)}</p>}
            {!dark && s.candidates && s.candidates.length > 1 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {s.candidates.map(c => (
                  <span key={c.id} title={c.excluded ? pick(c.excluded) : undefined} className={`rounded border px-2 py-0.5 text-[11.5px] ${c.id === s.chosen?.id ? "border-ok text-ok" : c.excluded ? "border-seal-deep/40 text-seal-deep line-through" : "border-line text-mute"}`}>
                    {candName(c)}{c.score !== null ? ` · ${c.score.toFixed(2)}` : ""}
                  </span>
                ))}
              </div>
            )}
          </div>
        );
      })}
      {decision.error && <Notice tone="error">{decision.error}</Notice>}
    </div>
  );
}

/** A task for the agent this site hosts, by the name its owner gave it. (The agent service takes tasks from its owner only.) */
export function TaskPanel({ onDone }: { onDone?: () => void }) {
  const name = useProfile().name || "Dotti";
  const [task, setTask] = useState(() => examples()[0]);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  async function send() {
    setError(null); setDecision(null); setBusy(true);
    try {
      const id = await submitTask(task);
      timer.current = setInterval(async () => {
        try {
          const d = await getDecision(id);
          setDecision(d);
          if (!["queued", "planning", "running"].includes(d.status)) {
            clearInterval(timer.current!); setBusy(false); onDone?.();
          }
        } catch (e: any) { setError(e.message); }
      }, 800);
    } catch (e: any) {
      setError(tr(`${e.message}（Agent 服务 ${AGENT_URL}，本地请先 npm run local）`, `${e.message} (agent service ${AGENT_URL}; locally, run npm run local first)`));
      setBusy(false);
    }
  }

  return (
    <Card className="p-5">
      <SectionTitle aside={<span className="text-[12px] text-mute">{tr(`${name} 在你的预算授权内自己拆需求、比价、下单、验回执`, `Within your mandate, ${name} plans, compares, orders and verifies receipts on its own`)}</span>}>
        {tr(`给 ${name} 派个任务`, `Give ${name} a task`)}
      </SectionTitle>
      <div className="flex flex-col gap-3 md:flex-row">
        <textarea rows={2} value={task} onChange={e => setTask(e.target.value)} className={`${inputCls} flex-1 text-[14px]`} />
        <Button tone="seal" onClick={send} busy={busy} disabled={!task.trim()} className="md:w-40">{busy ? tr(`${name} 在办…`, `${name} is on it…`) : tr(`交给 ${name}`, `Hand to ${name}`)}</Button>
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {examples().map(e => <button key={e} type="button" onClick={() => setTask(e)} className="rounded-full border border-line px-2.5 py-0.5 text-[12px] text-ink-2 hover:border-ink">{e}</button>)}
      </div>
      {error && <div className="mt-3"><Notice tone="error">{error}</Notice></div>}
      {decision && (
        <div className="mt-4 grid gap-4 md:grid-cols-[1.4fr_1fr]">
          <DecisionView decision={decision} />
          <ol className="space-y-1.5 border-l border-line pl-3 text-[12.5px] text-ink-2">
            {decision.log.map((l, i) => <li key={i}><span className="num mr-1.5 text-mute">{clock(l.at)}</span>{logText(l)}</li>)}
            {busy && <li className="text-mute">…</li>}
          </ol>
        </div>
      )}
    </Card>
  );
}
