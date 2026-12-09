// Shown in place of the conversation until the owner has signed in (Alipay / Ed25519 sign-in; local demo signs in automatically).
import { useState } from "react";
import { signIn, useAgentAuth } from "../lib/agentAuth";
import { tr } from "../../shell/lib/i18n";
import { askSignIn } from "../../shell/lib/user";
import { useProfile } from "../lib/profile";
import { useIdentity } from "../../shell/lib/identity";
import { AgentFace } from "./AgentFace";
import { Button } from "../../shell/components/ui";

export function AgentSignIn() {
  const me = useProfile();
  const { wallet, address } = useIdentity();
  const { signing, error } = useAgentAuth();
  const [localError, setLocalError] = useState<string | null>(null);
  const problem = localError ?? error;
  return (
    <div className="flex flex-col items-center px-2 py-6 text-center">
      <AgentFace className="max-h-20 w-16" />
      <h3 className="mt-3 text-[15px] font-bold">{tr(`${me.name} 只听主人的`, `${me.name} answers only to its owner`)}</h3>
      <p className="mt-1.5 max-w-sm text-[12.5px] leading-relaxed text-ink-2">
        {tr("请用 Agent 主人账户确认一次 Ed25519 登录签名，证明是你本人。不产生任何扣款，也不授权花费，登录有效期 12 小时。", "Confirm an Ed25519 sign-in signature with the agent owner account to verify it is you. Costs nothing and grants no spending access. Valid for 12 hours.")}
      </p>
      <div className="mt-4">
        {wallet && address
          ? <Button tone="seal" busy={signing} onClick={() => { setLocalError(null); signIn(wallet); }}>{signing ? tr("正在确认签名…", "Confirming sign-in…") : tr("签名登录", "Sign in")}</Button>
          : <Button tone="seal" onClick={() => { setLocalError(null); askSignIn("login"); }}>{tr("支付宝 / 账号登录", "Alipay / Account sign-in")}</Button>}
      </div>
      {wallet && address && <div className="num mt-2 text-[11.5px] text-mute">{address.slice(0, 8)}…{address.slice(-6)}</div>}
      {problem && <div role="alert" className="mt-3 max-w-sm break-words text-[12.5px] text-seal-deep">{problem}</div>}
    </div>
  );
}
