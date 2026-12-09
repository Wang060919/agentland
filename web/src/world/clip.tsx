// The world's scenes for the homepage (world/clip.html?clip=buy|fake|town|split; market/pages/Landing.tsx shows them in a
// frame): one stretch of the recording on a loop, with no controls. Nobody is looking here (CLIP_PAGE in
// shell/lib/config.ts): no wallet, no sign-in, no account read, and every usePoll stays still, so it asks no service
// anything. It is the only page this site lets itself frame (vite.config.ts).
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles.css";
import { IdentityProvider } from "../shell/lib/identity";
import { LangProvider, bi } from "../shell/lib/i18n";
import { Visible } from "../shell/lib/hooks";
import { TownPage, isClip } from "./pages/Town";

const TITLE = bi("AgentLand 办公室 · 每个人的 Agent 都在这里上班", "AgentLand Office · where everybody's agents work");
const asked = new URLSearchParams(window.location.search).get("clip");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LangProvider title={TITLE}>
      <Visible.Provider value={false}>
        <IdentityProvider>
          <TownPage clip={isClip(asked) ? asked : "town"} />
        </IdentityProvider>
      </Visible.Provider>
    </LangProvider>
  </StrictMode>,
);
