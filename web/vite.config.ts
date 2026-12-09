import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const repo = path.resolve(__dirname, "..");

// No other site may show this one in a frame: it could put our Approve button under something harmless. The one
// exception is the town's scene page (world/clip.html), which the homepage itself shows in a frame: it has no
// controls and never signs in, and only this site may frame it. Whatever serves the built app must send the same
// headers (docs/AGENT.md).
const FRAMED_BY_US = /^\/world\/clip\.html(\?|$)/;
const frameHeaders = (url: string) => FRAMED_BY_US.test(url)
  ? { "X-Frame-Options": "SAMEORIGIN", "Content-Security-Policy": "frame-ancestors 'self'" }
  : { "X-Frame-Options": "DENY", "Content-Security-Policy": "frame-ancestors 'none'" };
function noFraming(): Plugin {
  const set = (req: { url?: string }, res: { setHeader: (k: string, v: string) => void }, next: () => void) => {
    for (const [k, v] of Object.entries(frameHeaders(req.url ?? "/"))) res.setHeader(k, v);
    next();
  };
  return { name: "agentland-no-framing", configureServer: s => { s.middlewares.use(set); }, configurePreviewServer: s => { s.middlewares.use(set); } };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), noFraming()],
  resolve: {
    alias: {
      "@ledger": path.join(repo, "exchange/ledger"),
      "@trust": path.join(repo, "exchange/trust"),
      "@offers": path.join(repo, "exchange/gateway/offers.mjs"),
      "@sign-in": path.join(repo, "agent/sign-in.mjs"),
      "@world-sign-in": path.join(repo, "world/sign-in.mjs"),
      "@owner-actions": path.join(repo, "agent/owner-actions.mjs"),
      "@devkeys": path.join(repo, "exchange/ledger/dev-keys.mjs"),
    },
  },
  // the exchange (index.html), the town (world/index.html, served at /world/) and the town's scenes for the
  // homepage (world/clip.html)
  build: {
    rollupOptions: {
      input: {
        main: path.join(__dirname, "index.html"),
        world: path.join(__dirname, "world/index.html"),
        clip: path.join(__dirname, "world/clip.html"),
      },
    },
  },
  server: { port: 5180, fs: { allow: [repo] } },
});
