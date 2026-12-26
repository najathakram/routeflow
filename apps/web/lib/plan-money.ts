import type { SubscriptionView } from "@routeflow/types";

/** A plan / add-on price as the Billing page prints it ("$499", "$4,990", "$12.50"); an em dash when unknown. */
export const planMoney = (n: number | null | undefined): string => {
  if (n == null) return "—";
  // Number(): the public catalog sends add-on prices as decimal strings.
  const v = Number(n);
  const digits = Number.isInteger(v) ? 0 : 2;
  return `$${v.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: 2 })}`;
};

/** W-3058: the special price and the plan it is for. An older server names no plan: it is the price of the plan they are on. */
export const ownPriceOf = (
  sub: Pick<SubscriptionView, "planKey" | "monthlyPrice" | "annualPrice" | "ownPrice"> | undefined,
): SubscriptionView["ownPrice"] =>
  sub?.ownPrice && !sub.ownPrice.planKey
    ? { planKey: sub.planKey, monthly: sub.monthlyPrice, annual: sub.annualPrice }
    : sub?.ownPrice;

/**
 * The plan's price line for this tenant: "$499/mo", "$4,990/yr" or "Custom pricing"; null when the server sent no
 * price. Reads the server-RESOLVED price (a super-admin override beats the catalog), never a catalog figure.
 */
export function planPriceLabel(
  sub: Pick<
    SubscriptionView,
    "planKey" | "isCustom" | "cycle" | "monthlyPrice" | "annualPrice" | "ownPrice"
  >,
): string | null {
  const n = sub.cycle === "ANNUAL" ? sub.annualPrice : sub.monthlyPrice;
  // W-3058: a price kept for another plan is not this plan's own
  if (sub.isCustom && (n == null || ownPriceOf(sub)?.planKey !== sub.planKey))
    return "Custom pricing";
  return n == null ? null : `${planMoney(n)}/${sub.cycle === "ANNUAL" ? "yr" : "mo"}`;
}
