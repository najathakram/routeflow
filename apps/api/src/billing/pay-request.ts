import { addDays, roundMoney, tenantDayOf, toCents } from "@routeflow/pricing";
import type { PayRequestView } from "@routeflow/types";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { STRIPE_CHECKOUT_APPLIED_ACTION } from "./config-snapshot-audit.constants";
import { noticeDeadlineDay, usd } from "./payment-due-notice";

/** W-2917: one `BillingNotificationLog` row per Ask to Pay that was really sent; its key is the moment it was pressed. */
export const PAY_REQUEST_MILESTONE = "PAY_REQUEST";

/** What ends a request: a finished checkout, a payment staff recorded, a RouteFlow invoice marked paid. */
const SETTLED_BY = [
  STRIPE_CHECKOUT_APPLIED_ACTION,
  AdminAuditAction.TENANT_MANUAL_ACTIVATION_MARKER,
  AdminAuditAction.RF_INVOICE_MARKED_PAID,
];

/**
 * The last request and when it was answered. Read from the payment records, never `TenantSubscription.periodStart`: the
 * nightly roll moves that on with nobody paying, which would close Pay now on a business that still owes.
 */
export async function lastPayRequest(
  db: Record<"billingNotificationLog" | "auditLog", { findFirst: (args: any) => Promise<any> }>,
  tenantId: string,
): Promise<Omit<NonNullable<PayRequestView<Date>["asked"]>, "open"> | null> {
  const last = await db.billingNotificationLog.findFirst({
    where: { tenantId, milestone: PAY_REQUEST_MILESTONE },
    orderBy: { sentAt: "desc" },
    select: { sentAt: true },
  });
  if (!last) return null;
  const settled = await db.auditLog.findFirst({
    where: { tenantId, action: { in: SETTLED_BY }, createdAt: { gt: last.sentAt } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true, action: true },
  });
  return {
    at: last.sentAt,
    settledAt: settled?.createdAt ?? null,
    settledBy: settled && (settled.action === STRIPE_CHECKOUT_APPLIED_ACTION ? "card" : "payment"),
  };
}

/** Dollars, two decimals, through the one notice formatter. */
export const money = (dollars: number) => usd(toCents(roundMoney(dollars)));

const HALF_YEAR_MS = 183 * 86_400_000;

/** "January 1", with the year only when it is so far off that the day alone could be misread. */
const dayName = (d: Date, zone: string, now: Date) => {
  const full = noticeDeadlineDay(d, zone);
  return d.getTime() - now.getTime() < HALF_YEAR_MS ? full.replace(/, \d+$/, "") : full;
};

/** The last day that is over, on the business's own clock, before `limit`. Null when that day is gone. */
export function lastWholeDay(limit: Date, zone: string, now: Date): string | null {
  const last = addDays(tenantDayOf(limit, zone), -1);
  return last < tenantDayOf(now, zone) ? null : dayName(new Date(`${last}T12:00:00Z`), "UTC", now);
}

/**
 * What a mail promises about a card that is charged later. It may be opened days after it was sent, so it names the last
 * whole day its terms hold: before the first charge is too near (`holdsUntil`) and before the trial ends.
 */
export function cardLaterMail(p: {
  /** A month, written out. */
  amount: string;
  first: Date;
  /** What is taken on the day the card is added ("$100.00 for January 2027"), or null. */
  today: string | null;
  holdsUntil: Date;
  trialEndsAt?: Date;
  zone: string;
  now: Date;
}): string {
  const trialFirst = p.trialEndsAt != null && p.trialEndsAt < p.holdsUntil;
  const until = lastWholeDay(trialFirst ? p.trialEndsAt! : p.holdsUntil, p.zone, p.now);
  const taken = `${p.today ?? "nothing"} is charged that day`;
  const day = dayName(p.first, p.zone, p.now);
  const charge = `Your ${p.today ? "next" : "first"} charge is ${p.amount} on ${day}.`;
  const month = p.first.toLocaleString("en-US", { month: "long", timeZone: "UTC" });
  if (until) {
    const later = trialFirst
      ? "your card is charged on the day you add it, for the days until the next 1st"
      : `${month} is charged on the day you add your card`;
    return `Add your card by ${until} and ${taken}. ${charge} Add it later, and ${later}.`;
  }
  return trialFirst
    ? `Add your card while your trial runs and ${taken}. ${charge} After your trial, your card is charged on the day you add it, for the days until the next 1st.`
    : `Add your card now. Your first charge is ${p.amount} for ${month}, on ${day} at the latest.`;
}
