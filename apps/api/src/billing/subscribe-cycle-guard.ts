import { ConflictException } from "@nestjs/common";
import type { BillingCycle } from "@prisma/client";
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

/**
 * B1400 (R-528): the ONE interval -> cycle mapping. "year" is ANNUAL, "month" is MONTHLY, and anything else has no
 * cycle (undefined), so each caller decides what an unknown interval means and none guesses one. Pinned to round-trip
 * with {@link intervalOfCycle} for every interval and every BillingCycle by subscribe-cycle-guard.spec.ts.
 */
export function cycleOfInterval(interval: string | null | undefined): BillingCycle | undefined {
  return interval === "year" ? "ANNUAL" : interval === "month" ? "MONTHLY" : undefined;
}

/** B1400: the cycle -> interval mapping, the inverse of {@link cycleOfInterval}. ANNUAL is "year"; any other is "month". */
export function intervalOfCycle(cycle: unknown): "month" | "year" {
  return cycle === "ANNUAL" ? "year" : "month";
}

/** The billing interval: the interval a checkout stamped (`billingInterval`), else the cycle. */
export function billingIntervalOf(sub: {
  billingInterval?: string | null;
  cycle?: unknown;
}): string {
  return sub.billingInterval ?? intervalOfCycle(sub.cycle);
}

/**
 * SA-1347: what a yearly row is told by subscribe() and by the plan-change preview. SA-C: the api's copy of
 * `YEARLY_PLAN_PICK_REFUSED_SENTENCE` (packages/types/plan-pick-copy.ts), pinned byte-equal by self-serve-plan-gate.spec.ts.
 */
export const SUBSCRIBE_YEARLY_PLAN_MESSAGE =
  "Your plan is billed yearly, so plan changes go through us. Contact us to change your plan.";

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
