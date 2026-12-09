import { useRef, useState } from "react";
import { tr } from "../../shell/lib/i18n";
import { nodeCommand } from "../lib/sell";
import { Button } from "../../shell/components/ui";

/** The command that brings a computer online for this wallet. It holds an address and no secrets. */
export function NodeCommand({ owner, needsModel }: { owner: string; needsModel: boolean }) {
  const [copied, setCopied] = useState(false);
  const pre = useRef<HTMLPreElement>(null);
  const command = nodeCommand(owner, needsModel);
  async function copy() {
    try { await navigator.clipboard.writeText(command); setCopied(true); setTimeout(() => setCopied(false), 1500); }
    catch { const r = document.createRange(); if (pre.current) { r.selectNodeContents(pre.current); const sel = getSelection(); sel?.removeAllRanges(); sel?.addRange(r); } }
  }
  return (
    <div className="flex items-start gap-2">
      <pre ref={pre} className="num min-w-0 flex-1 select-text whitespace-pre-wrap break-all rounded-lg bg-stage p-3 text-[12px] leading-relaxed text-cream">{command}</pre>
      <Button tone="ghost" onClick={copy} className="shrink-0">{copied ? tr("已复制", "Copied") : tr("复制", "Copy")}</Button>
    </div>
  );
}
