// What the agent can do to the screen, and what the rest of the app does when the agent has changed something.
import { useChatEvents, useCurrentSession, clientId } from "./chat";
import { useDemo } from "../../shell/lib/demo";
import { go, refreshData } from "../../shell/lib/hooks";
import { useLang } from "../../shell/lib/i18n";
import { refreshProfile } from "./profile";

/** Mounted once, on the office's page: that is where the conversation is, and where every page it opens is shown. */
export function useAgentCommands() {
  const { setLang } = useLang();
  const [, setDemo] = useDemo();
  // Switching to another account in the wallet needs nothing here: sign-ins are kept per address and only the
  // connected address's is ever sent (agentAuth.ts).
  const conversation = useCurrentSession(); // the one the owner is talking in
  useChatEvents(conversation, e => {
    // only in the tab that asked, and only addresses inside this site (the agent service checks this too)
    if (e.type === "ui" && e.client === clientId) {
      if (e.action === "open" && /^\/[a-z0-9/-]*$/.test(String(e.path))) go(e.path);
      if (e.action === "settings") {
        if (e.language === "zh" || e.language === "en") setLang(e.language);
        if (typeof e.offlineDemo === "boolean") setDemo(e.offlineDemo);
      }
    }
    if (e.type === "tool" && e.status === "done") {
      refreshData();
      if (e.name === "update_profile") refreshProfile();
    }
  });
}
