// The site's bare address (index.html): the two pages that stand alone. Everything else the site has is shown in
// the office (/world/, src/world/main.tsx), over its floor, so any other address here only sends you on there.
import { useEffect } from "react";
import { TOWN_URL, standsAlone, useRoute } from "./shell/lib/hooks";
import { tr, useLang } from "./shell/lib/i18n";
import { LandingPage } from "./market/pages/Landing";
import { LivePage } from "./market/pages/Live";
import { isTown } from "./surfaces";

export default function App() {
  const path = useRoute();
  useLang(); // re-render the whole tree when the language changes
  // Projection mode: the live screen alone, no chrome.
  if (path.startsWith("/live/tv")) return <LivePage tv />;
  // The front door is the front page: what the site is, and the way into the office (the site's bare address, and
  // #/home, which older links still use).
  if (standsAlone(path)) return <LandingPage />;
  return <ToOffice path={path} />;
}

/**
 * An address of the exchange as it was before the office took its pages in (#/market, #/listing/7, #/agent, …), or
 * an old #/world link: the office, with that page over its floor. Replaced, not pushed, so Back does not bounce here
 * again; what follows the question mark (?demo=1) goes along.
 */
function ToOffice({ path }: { path: string }) {
  useEffect(() => { window.location.replace(`${TOWN_URL}${window.location.search}${isTown(path) ? "" : `#${path}`}`); }, [path]);
  return <p className="p-6 text-[13px] text-mute">{tr("正在打开办公室…", "Opening the office…")}</p>;
}
