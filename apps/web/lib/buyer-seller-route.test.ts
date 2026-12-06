import type { BuyerSeller } from "./buyer-auth";
import { resolveSellerRoute } from "./buyer-seller-route";

function makeSeller(slug: string, linkStatus = "ACTIVE"): BuyerSeller {
  return {
    linkId: `link-${slug}`,
    linkStatus,
    tenant: { id: `t-${slug}`, slug, name: slug, logoKey: null, primaryColor: null },
    customer: { id: `c-${slug}`, businessName: `${slug} customer`, email: null },
  };
}

describe("resolveSellerRoute (R11-1)", () => {
  const acme = makeSeller("acme");
  const north = makeSeller("acme-north");

  it("renders when the active seller's slug equals the URL slug, even while the list loads", () => {
    for (const sellersStatus of ["loading", "ready", "error"] as const) {
      expect(
        resolveSellerRoute({ slug: "acme", sellers: [], active: acme, sellersStatus }),
      ).toEqual({ kind: "render" });
    }
  });

  it("waits while the list is loading and the active seller does not match", () => {
    expect(
      resolveSellerRoute({ slug: "acme", sellers: [], active: null, sellersStatus: "loading" }),
    ).toEqual({ kind: "wait" });
    expect(
      resolveSellerRoute({
        slug: "acme",
        sellers: [acme],
        active: north,
        sellersStatus: "loading",
      }),
    ).toEqual({ kind: "wait" });
  });

  it("activates the listed ACTIVE link whose slug equals the URL slug", () => {
    expect(
      resolveSellerRoute({
        slug: "acme",
        sellers: [north, acme],
        active: null,
        sellersStatus: "ready",
      }),
    ).toEqual({ kind: "activate", seller: acme });
    expect(
      resolveSellerRoute({
        slug: "acme",
        sellers: [north, acme],
        active: north,
        sellersStatus: "ready",
      }),
    ).toEqual({ kind: "activate", seller: acme });
  });

  it("goes to the hub when the list failed to load and the active seller does not match", () => {
    expect(
      resolveSellerRoute({ slug: "acme", sellers: [], active: null, sellersStatus: "error" }),
    ).toEqual({ kind: "hub" });
  });

  it("goes to the hub for an unknown slug or a link that is not ACTIVE", () => {
    expect(
      resolveSellerRoute({
        slug: "acme-other",
        sellers: [acme],
        active: null,
        sellersStatus: "ready",
      }),
    ).toEqual({ kind: "hub" });
    for (const status of ["PENDING_SELLER_APPROVAL", "REJECTED", "INACTIVE"]) {
      expect(
        resolveSellerRoute({
          slug: "acme",
          sellers: [makeSeller("acme", status)],
          active: null,
          sellersStatus: "ready",
        }),
      ).toEqual({ kind: "hub" });
    }
  });

  it("compares slugs exactly", () => {
    expect(
      resolveSellerRoute({ slug: "ACME", sellers: [acme], active: null, sellersStatus: "ready" }),
    ).toEqual({ kind: "hub" });
    expect(
      resolveSellerRoute({ slug: "acme", sellers: [north], active: north, sellersStatus: "ready" }),
    ).toEqual({ kind: "hub" });
  });
});
