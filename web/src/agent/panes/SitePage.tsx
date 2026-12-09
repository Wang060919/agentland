// The site's pages (paths.ts says which address is which): the office shows them over its floor, in its page window
// (PageWindow.tsx). There is no other frame they are shown in.
import { Keep } from "../../shell/components/shell";
import { MarketPage } from "../../market/pages/Market";
import { OrderPage } from "../../market/pages/Order";
import { NewListingPage, SellPage } from "../../market/pages/Sell";
import { MyNodePage } from "../../market/pages/MyNode";
import { LivePage } from "../../market/pages/Live";
import { DevPage } from "../../market/pages/Dev";
import { AgentPage } from "../pages/Agent";
import { siteRoute } from "./paths";

/** The page at `path`, if it is one of these. A new listing being written stays mounted once opened, so a half-filled form survives looking elsewhere. */
export function SitePage({ path }: { path: string }) {
  const r = siteRoute(path);
  return (
    <>
      {r?.kind === "order" && <OrderPage key={r.id} id={BigInt(r.id)} />}
      {r?.kind === "agent" && <AgentPage tab={r.tab} />}
      {r?.kind === "node" && <MyNodePage />}
      {r?.kind === "sell" && <SellPage tab={r.tab} selected={r.selected} />}
      {r?.kind === "market" && <MarketPage id={r.id} tab={r.tab} />}
      {r?.kind === "live" && <LivePage />}
      {r?.kind === "dev" && <DevPage section={r.section} sub={r.sub} />}
      <Keep on={r?.kind === "new-listing"}><NewListingPage /></Keep>
    </>
  );
}

export default SitePage;
