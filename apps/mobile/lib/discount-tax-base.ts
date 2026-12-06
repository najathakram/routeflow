import {
  DISCOUNT_PRE_TAX_FROM,
  LEGACY_DISCOUNT_BASE,
  discountTaxBaseOf,
  type DiscountTaxBase,
} from "@routeflow/pricing";
import type { DiscountTaxBaseValue } from "@routeflow/types";

/**
 * C-10 (SA-1141 R7, as web's `apps/web/lib/discount-tax-base.ts`): the discount tax base a mobile footer previews with.
 * Both read the cutover constant through the `@routeflow/pricing` module export, so a test can flip it with a getter mock.
 *   - an invoice that EXISTS reads the server's wire field; a response without it (an older server) is LEGACY, never a
 *     guess from the clock;
 *   - a NEW invoice or sale is created "now", so it previews with the base the server will stamp. The saved document stays
 *     authoritative.
 */
export function wireDiscountBase(field: DiscountTaxBaseValue | null | undefined): DiscountTaxBase {
  return field === "PRE_TAX" ? "PRE_TAX" : LEGACY_DISCOUNT_BASE;
}

export function newDocumentDiscountBase(now: Date = new Date()): DiscountTaxBase {
  return discountTaxBaseOf({ createdAt: now }, DISCOUNT_PRE_TAX_FROM);
}
