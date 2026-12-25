import { TenantStatus } from "@prisma/client";
import { tenantDayOf } from "@routeflow/pricing";
import { resolveZone } from "../common/tenant-time-zone";
import { describeStubPeriod, firstBoundaryNotBefore, trialEndFor } from "./catchup-plan";
import { dunningZone } from "./dunning-zone";
import { markAfterMove, type SpecialPriceRow } from "./price-override";
import { boundary } from "./rf-invoice/calendar-windows";
import { isNeverActivated } from "./self-serve-plan-gate";

/**
 * W-2917 P3: when a card added during the free trial is first charged. The first 1st (12:00 UTC) after the trial, at
 * least 72 hours away (Stripe's floor). When that 1st is nearer, its month is paid on the day the card is added and the
 * next charge is the 1st after it: never refused, never a month given away silently.
 */
export interface TrialCharge {
  startsAt: Date;
  /** "January 2027" when that month is paid today; null when nothing is charged today. */
  monthDue: string | null;
}

/** The first 1st the business owes after its trial. A trial whose last day, on the business's own clock, is the 1st pays that 1st. */
export function firstOwedAfterTrial(trialEndsAt: Date, zone: string): Date {
  const [year, month, day] = tenantDayOf(trialEndsAt, zone).split("-").map(Number);
  return day === 1 ? boundary(year, month - 1) : firstBoundaryNotBefore(trialEndsAt);
}

/** Is a card charge on `at` the first money after the trial? Not when a month was paid before it, by card or by hand. */
export function isFirstCharge(at: Date, trialEndsAt: Date | null | undefined, zone: string) {
  return trialEndsAt != null && at <= firstOwedAfterTrial(trialEndsAt, zone);
}

type Zoned = Parameters<typeof resolveZone>[0];
type CardFacts = { stripeSubId?: string | null; nextChargeAt?: Date | null };

/** The day a card added in the trial is first charged, while it is ahead and nothing was charged before it. */
export async function pendingFirstCharge(
  prisma: Zoned,
  tenantId: string,
  trialEndsAt: Date | null | undefined,
  sub: CardFacts | null | undefined,
): Promise<Date | null> {
  const at = sub?.stripeSubId ? sub.nextChargeAt : null;
  if (!at || at <= new Date() || !trialEndsAt) return null;
  return isFirstCharge(at, trialEndsAt, await dunningZone(prisma, tenantId)) ? at : null;
}

/** W-3058: has nobody taken money from this business yet? On a trial, locked by one, or a card saved in the free days. */
export async function notYetCharged(
  prisma: Zoned,
  tenantId: string,
  tenant: { status: string; readOnlyReason?: string | null; trialEndsAt?: Date | null },
  sub: CardFacts | null | undefined,
): Promise<boolean> {
  if (isNeverActivated(tenant, false)) return true;
  return (await pendingFirstCharge(prisma, tenantId, tenant.trialEndsAt, sub)) != null;
}

/**
 * W-3058: the row as a business's OWN move from `from` to `to` leaves its special price: not charged yet, the price stays
 * behind on the plan it was set for; paying, it comes along. Only the mark differs. Read-only.
 */
export async function afterOwnMove<T extends SpecialPriceRow & CardFacts>(
  prisma: Zoned,
  tenantId: string,
  tenant: Parameters<typeof notYetCharged>[2],
  row: T,
  move: { from: string | null; to: string },
): Promise<T> {
  if (row.priceOverrideMonthly == null && row.priceOverrideAnnual == null) return row;
  const staysBehind = await notYetCharged(prisma, tenantId, tenant, row);
  return { ...row, priceOverridePlanKey: markAfterMove(row, { ...move, staysBehind }) };
}

export function trialCharge(trialEndsAt: Date, zone: string, now: Date): TrialCharge {
  const owed = firstOwedAfterTrial(trialEndsAt, zone);
  const startsAt = trialEndFor({ start: owed, now });
  return { startsAt, monthDue: startsAt > owed ? describeStubPeriod(owed, startsAt) : null };
}

/** The end of a trial with days left, else null (another status, an end that passed, or no end date). */
export function liveTrialEnd(
  t: { status: string; trialEndsAt?: Date | null } | null | undefined,
  now: Date,
): Date | null {
  const end = t?.status === TenantStatus.TRIAL ? t.trialEndsAt : null;
  return end && end > now ? end : null;
}

type TrialDb = Zoned & {
  tenant: { findUnique(args: unknown): Promise<unknown> };
};

/** The business's trial charge as of `now`, or null when it is not on a trial with days left. A failed read throws. */
export async function readTrialCharge(
  prisma: TrialDb,
  tenantId: string,
  now: Date,
): Promise<TrialCharge | null> {
  const tenant = (await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { status: true, trialEndsAt: true },
  })) as { status: string; trialEndsAt: Date | null } | null;
  const end = liveTrialEnd(tenant, now);
  return end && trialCharge(end, (await resolveZone(prisma, { tenantId })).zone, now);
}
