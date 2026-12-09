// Two entries live in this app. The office (the town) is the product, with its own page: /world/
// (web/world/index.html → src/world/main.tsx); the exchange's pages — market, orders, selling, the live screen,
// developers and the agent's own page — are shown over its floor, at /world/#/… (agent/panes/PageWindow.tsx). The
// site's bare address (index.html) keeps the front page and the projection screen. See docs/MODULES.md.

export type Surface = "world" | "exchange";

/** Which of the two an address belongs to, by its first part: the office itself, or one of the exchange's pages. */
export function surfaceOf(path: string): Surface {
  const [seg] = path.replace(/^\//, "").split("/");
  return seg === "world" ? "world" : "exchange";
}

/** The office itself: at the site's bare address any #/world address only sends you on to /world/. */
export function isTown(path: string): boolean {
  return surfaceOf(path) === "world";
}
