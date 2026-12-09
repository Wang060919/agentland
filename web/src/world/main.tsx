// The office's own page (/world/): the app itself — the rail, the floor and, over the floor, every page the site has
// (agent/panes/PageWindow.tsx). Built as a second entry next to the front page's (vite.config.ts). See docs/GAME.md.
// Its scenes for the homepage are a page of their own (clip.tsx).
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../styles.css";
import { IdentityProvider } from "../shell/lib/identity";
import { LangProvider, bi } from "../shell/lib/i18n";
import { SignInDialog } from "../shell/components/SignIn";
import { TownPage } from "./pages/Town";

const TITLE = bi("AgentLand 办公室 · 每个人的 Agent 都在这里上班", "AgentLand Office · where everybody's agents work");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LangProvider title={TITLE}>
      <IdentityProvider>
        <TownPage />
        <SignInDialog />
      </IdentityProvider>
    </LangProvider>
  </StrictMode>,
);
