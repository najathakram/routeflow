import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * B1406 / SA-1304 A5: `subscribe()` never enters a year. It commits the plan and the period with no
 * charge, and it writes the MONTHLY price as the snapshot, so it has no correct use for ANNUAL.
 * Unconditional: no tenant, plan, trial or card state, and no yearly switch, changes the answer, and an
 * existing yearly row is refused too (staff change a yearly plan). A year is entered only by Checkout
 * or the period-end switch, which charge for it.
 */
export function assertSubscribeNotAnnual(cycle: string | null | undefined): void {
  if (cycle === "ANNUAL") {
    throw new ConflictException({
      code: API_ERROR_CODES.CHECKOUT_ANNUAL_NOT_SUPPORTED,
      message: "Annual checkout is not available. Subscriptions are billed monthly.",
    });
  }
}

/** The billing interval: the interval a checkout stamped (`billingInterval`), else the cycle. */
export function billingIntervalOf(sub: {
  billingInterval?: string | null;
  cycle?: unknown;
}): string {
  return sub.billingInterval ?? (sub.cycle === "ANNUAL" ? "year" : "month");
}

/** SA-1347: what a yearly row is told by subscribe() and by the plan-change preview. */
export const SUBSCRIBE_YEARLY_PLAN_MESSAGE =
  "Your plan is billed yearly. To change it, contact us.";

/**
 * SA-1347 (A5's "an existing yearly row is refused too"): subscribe() never acts on a row billed by the
 * year, whatever the tenant's status, plan, card or flag. Read through {@link billingIntervalOf}, so a
 * row whose interval is month (a past catch-up) is billed monthly and passes, whatever its cycle.
 * subscribe() calls it pre-tx and again on the row re-read under the lock, like the B58 guard.
 */
export function assertSubscribeNotYearlyRow(
  sub: { billingInterval?: string | null; cycle?: unknown } | null | undefined,
): void {
  if (sub && billingIntervalOf(sub) !== "month") {
    throw new ConflictException({
      code: API_ERROR_CODES.SUBSCRIBE_YEARLY_PLAN,
      message: SUBSCRIBE_YEARLY_PLAN_MESSAGE,
    });
  }
}
