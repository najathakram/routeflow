import { TenantStatus } from "@prisma/client";
import { tenantDayOf } from "@routeflow/pricing";
import { resolveZone } from "../common/tenant-time-zone";
import { describeStubPeriod, firstBoundaryNotBefore, trialEndFor } from "./catchup-plan";
import { boundary } from "./rf-invoice/calendar-windows";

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

type TrialDb = Parameters<typeof resolveZone>[0] & {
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
