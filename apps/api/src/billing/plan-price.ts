/**
 * The ONE rule for "what does this plan cost this tenant": a per-tenant custom fee beats the catalog
 * price, and annual prepay is `annualPrice ?? monthly * 10`. `PlatformPricingService` (checkout,
 * admin resolver, price sync) and the plan-change Stripe push (upgrade / admin plan edit, SA-733 D8)
 * both read it, so a tenant is never charged one number by one path and another by the next.
 *
 * Pure — no DB, no Stripe. The caller supplies the plan definition (already looked up in the tenant's
 * pinned or the published catalog version) and the row's override columns.
 */

import { annualFromMonthly } from "@routeflow/pricing";

// SA-1304 Y2: the annual-from-monthly rule moved to `packages/pricing/src/subscription-term.ts`; the re-export keeps the old import path.
export { annualFromMonthly } from "@routeflow/pricing";

/** Tenant-facing copy for the `PLAN_PRICE_INVALID` refusal: what happened, what to do. */
export const PLAN_PRICE_INVALID_MESSAGE =
  "This plan's price is not a valid number, so nothing was changed. Correct the monthly or annual fee, then try again.";

/**
 * Customer-facing copy for a custom plan the resolver cannot price (W-1341, P-45). A business reads plain
 * words and never its own tenant id or a raw plan key; the operator detail (tenant, plan key, reason)
 * goes to the server log.
 */
export const PLAN_PRICE_NOT_SET_MESSAGE =
  "The price for your plan has not been set up yet, so checkout cannot start. Contact us and we will finish setting it up.";
export const PLAN_MONTHLY_PRICE_NOT_SET_MESSAGE =
  "Your plan has a yearly price, but its monthly price has not been set up yet, so checkout cannot start. Contact us and we will finish setting it up.";

export type PlanPriceSource = "override" | "catalog";

export type PlanPriceResolution =
  | { ok: true; monthly: number; annual: number; source: PlanPriceSource }
  | {
      ok: false;
      reason: "annual_override_without_monthly" | "no_catalog_price" | "non_finite_price";
    };

export function resolvePlanPrice(
  definition: { monthlyPrice?: unknown; annualPrice?: unknown } | null | undefined,
  override: { monthly?: unknown; annual?: unknown } | null | undefined,
): PlanPriceResolution {
  // `annualPrice` of 0 is a DELIBERATE promotional price (free first year) — test for null, never
  // truthiness, or a 0 silently becomes "10x monthly".
  const catalogMonthly = definition?.monthlyPrice != null ? Number(definition.monthlyPrice) : null;
  const catalogAnnual = definition?.annualPrice != null ? Number(definition.annualPrice) : null;

  // roundMoney(NaN) is 0: an unparseable price must fail closed here, never become a $0 annual one.
  const unusable = (v: unknown) => v != null && !Number.isFinite(Number(v));
  if (
    unusable(definition?.monthlyPrice) ||
    unusable(definition?.annualPrice) ||
    unusable(override?.monthly) ||
    unusable(override?.annual)
  ) {
    return { ok: false, reason: "non_finite_price" };
  }

  // Either override column on its own counts as a custom fee: an annual-only fee is a real
  // negotiated case, and ignoring it would bill the catalog price to a tenant already re-priced.
  if (override?.monthly != null || override?.annual != null) {
    const monthly = override.monthly != null ? Number(override.monthly) : catalogMonthly;
    if (monthly == null) return { ok: false, reason: "annual_override_without_monthly" };
    // Row 280: annual = monthly x 10 is whole cents (33.33 x 10 is 333.29999999999995 unrounded).
    const annual = override.annual != null ? Number(override.annual) : annualFromMonthly(monthly);
    return { ok: true, monthly, annual, source: "override" };
  }

  if (catalogMonthly == null) return { ok: false, reason: "no_catalog_price" };
  return {
    ok: true,
    monthly: catalogMonthly,
    annual: catalogAnnual != null ? catalogAnnual : annualFromMonthly(catalogMonthly), // row 280
    source: "catalog",
  };
}
