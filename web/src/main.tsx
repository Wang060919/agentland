import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import App from "./App";
import { IdentityProvider } from "./shell/lib/identity";
import { LangProvider } from "./shell/lib/i18n";
import { SignInDialog } from "./shell/components/SignIn";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LangProvider>
      <IdentityProvider>
        <App />
        <SignInDialog />
      </IdentityProvider>
    </LangProvider>
  </StrictMode>,
);
