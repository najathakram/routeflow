import { UserRole } from "@prisma/client";
import type { PromotionRule } from "@routeflow/pricing";
import type { PromotionsService } from "../promotions/promotions.service";

/** The running promotions; `ran` (W-2973) = all an order's products ever had, and when, if a line was promoted. */
export type SalePromos = PromotionRule[] & { ran?: (PromotionRule & { from?: Date; to?: Date })[] };
export type SoldOrder = {
  lineItems?: Array<{
    productId?: string | null;
    priceType?: string | null;
    originalPrice?: unknown;
  }>;
};

/**
 * Extracted verbatim from `OrdersService.loadActivePromotions` (size ratchet, #2717 M3): active
 * promotions for the current tenant (window + isActive filtered), only for the buyer (CUSTOMER)
 * self-service path; empty for staff so operator/driver order pricing is byte-for-byte unchanged.
 */
export async function loadActivePromotionRules(
  promotionsService: Pick<PromotionsService, "activeForCatalog" | "everRan">,
  role: UserRole,
  order?: SoldOrder,
): Promise<SalePromos> {
  if (role !== UserRole.CUSTOMER) return [];
  const rules: SalePromos = (await promotionsService.activeForCatalog()).map(ruleOf);
  const lines = order?.lineItems ?? [];
  if (lines.some((l) => l.priceType === "PROMO" && l.originalPrice != null)) {
    const past = await promotionsService.everRan(lines.flatMap((l) => l.productId ?? []));
    rules.ran = past.map((p) => ({ ...ruleOf(p), from: p.startsAt, to: p.endsAt }));
  }
  return rules;
}

const ruleOf = (
  p: Awaited<ReturnType<PromotionsService["activeForCatalog"]>>[number],
): PromotionRule => ({
  id: p.id,
  type: p.type as PromotionRule["type"],
  value: Number(p.value),
  minQty: p.minQty,
  scope: p.scope as PromotionRule["scope"],
  category: p.category,
  productIds: p.productIds,
});
