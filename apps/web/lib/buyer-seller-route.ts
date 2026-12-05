import type { BuyerSeller } from "./buyer-auth";
import type { BuyerSellersStatus } from "./buyer-auth-context";

export type SellerRoute =
  | { kind: "render" }
  | { kind: "wait" }
  | { kind: "activate"; seller: BuyerSeller }
  | { kind: "hub" };

/**
 * What a seller page URL should do, given the seller it names and what the buyer context knows.
 * The slug comparison is exact. Only a link the server lists as ACTIVE can be activated.
 */
export function resolveSellerRoute({
  slug,
  sellers,
  active,
  sellersStatus,
}: {
  slug: string;
  sellers: BuyerSeller[];
  active: BuyerSeller | null;
  sellersStatus: BuyerSellersStatus;
}): SellerRoute {
  if (active && active.tenant.slug === slug) return { kind: "render" };
  if (sellersStatus === "loading") return { kind: "wait" };
  const match = sellers.find((s) => s.tenant.slug === slug && s.linkStatus === "ACTIVE");
  if (match) return { kind: "activate", seller: match };
  return { kind: "hub" };
}
