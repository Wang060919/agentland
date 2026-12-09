// Lets the workbench of a page follow the agent's steps (store.ts) without bringing the workbench itself along:
// the world's page mounts this from the start and only loads the workbench when its workshop is opened.
import { useEffect, useRef } from "react";
import { useChatEvents } from "../lib/chat";
import { followAgent, hostBench } from "./store";

/**
 * Let the workbench follow the agent's steps in this conversation, and say that this page can show one. Mounted by
 * the page whether its workbench is open or not. `show`: the workbench here is a drawer the page opens itself (the
 * world's workshop); then the agent's steps only point it at where the work is, and never open it.
 */
export function useWorkbenchFollow(session: string, { on = true, show }: { on?: boolean; show?: () => void } = {}) {
  const drawer = !!show, open = useRef(show); open.current = show;
  useChatEvents(session, e => { if (on) followAgent(session, e, { open: !drawer }); });
  useEffect(() => (on ? hostBench(drawer ? { show: () => open.current?.() } : {}) : undefined), [on, drawer]);
}
