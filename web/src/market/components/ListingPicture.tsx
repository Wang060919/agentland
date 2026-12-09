// The booth that stands for a listing, as the office draws it (shell/lib/faces.ts listingArt): a skill shows the
// booth drawn for what it does (in web/art, or made by the gateway when a seller listed it), anything else its
// kind's booth, on its kind's floor colour.
import type { CatalogItem } from "../../shell/lib/ledger";
import { artUrl, listingArt } from "../../shell/lib/faces";
import { GATEWAY_URL } from "../../shell/lib/config";

/** The floor of each kind's area in the office (world/game/art.ts CARPET). */
const TINT: Record<string, string> = { Skill: "#bfe0d2", Model: "#dacef2", Compute: "#f6d9b8", Data: "#c6d9f3", Physical: "#f4cbc5" };

export function ListingPicture({ l, size }: { l: Pick<CatalogItem, "id" | "assetType" | "art">; size: "sm" | "lg" }) {
  const box = size === "sm" ? "size-10 rounded-md p-0.5" : "size-[72px] rounded-lg p-1";
  return (
    <span aria-hidden className={`grid shrink-0 place-items-center border border-ink/15 ${box}`} style={{ background: TINT[l.assetType ?? ""] ?? TINT.Skill }}>
      <img src={l.art ? `${GATEWAY_URL}${l.art}` : artUrl(listingArt(l.id, l.assetType))} alt="" loading="lazy" draggable={false} className="max-h-full max-w-full object-contain" />
    </span>
  );
}
