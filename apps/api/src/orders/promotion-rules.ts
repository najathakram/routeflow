import { UserRole } from "@prisma/client";
import type { PromotionRule } from "@routeflow/pricing";
import type { PromotionsService } from "../promotions/promotions.service";

/** The running promotions; `ran` (W-2973) = every one since an order with a promoted line was made, and when it ran. */
export type SalePromos = PromotionRule[] & { ran?: (PromotionRule & { from?: Date; to?: Date })[] };
export type SoldOrder = {
  createdAt: Date;
  lineItems?: Array<{ priceType?: string | null; originalPrice?: unknown }>;
};

/**
 * Extracted verbatim from `OrdersService.loadActivePromotions` (size ratchet, #2717 M3): active
 * promotions for the current tenant (window + isActive filtered), only for the buyer (CUSTOMER)
 * self-service path; empty for staff so operator/driver order pricing is byte-for-byte unchanged.
 */
export async function loadActivePromotionRules(
  promotionsService: Pick<PromotionsService, "activeForCatalog" | "ranSince">,
  role: UserRole,
  order?: SoldOrder,
): Promise<SalePromos> {
  if (role !== UserRole.CUSTOMER) return [];
  const rules: SalePromos = (await promotionsService.activeForCatalog()).map(ruleOf);
  if (order?.lineItems?.some((l) => l.priceType === "PROMO" && l.originalPrice != null))
    rules.ran = (await promotionsService.ranSince(order.createdAt)).map((p) => ({
      ...ruleOf(p),
      from: p.startsAt,
      to: p.isActive || p.endsAt < p.updatedAt ? p.endsAt : p.updatedAt, // switched off: its last change
    }));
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
