import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * W-2484: every struck "was" price in the buyer portal and the product insights panel uses the
 * house `.strike` class (ink-500, 4.5:1) and never an ad-hoc `text-navy/40|50 line-through` pair.
 * These sites are too heavy to render in a unit test, so the source is pinned directly; the shop
 * tile and the product page's DetailActions are covered by rendered tests next to them.
 */
const webRoot = join(__dirname, "..", "..", "..");
const SITES = [
  "components/insights/ProductInsightsPanel.tsx",
  "app/buyer/portal/[seller]/shop/page.tsx",
  "app/buyer/portal/[seller]/shop/[productId]/page.tsx",
  "app/buyer/portal/[seller]/cart/page.tsx",
  "app/buyer/portal/[seller]/_components/CartQuoteSummary.tsx",
  "app/buyer/portal/[seller]/orders/[id]/page.tsx",
];
// The one allowed line-through is the CANCELLED row style (`li.status === "CANCELLED" ? "opacity-40 line-through"`).
const ALLOWED_LINE_THROUGH: Record<string, number> = {
  "app/buyer/portal/[seller]/orders/[id]/page.tsx": 1,
};

describe.each(SITES)("struck price class in %s", (rel) => {
  const src = readFileSync(join(webRoot, rel), "utf8");
  it("has no line-through utility", () => {
    const allowed = ALLOWED_LINE_THROUGH[rel];
    if (allowed === undefined) {
      expect(src).not.toMatch(/line-through/);
    } else {
      expect(src.match(/line-through/g) ?? []).toHaveLength(allowed);
      expect(src).not.toMatch(/text-navy\/\d+ line-through/);
    }
  });
  it("uses the strike class on the struck price", () => {
    expect(src).toMatch(/className="[^"]*\bstrike\b[^"]*"/);
  });
});
