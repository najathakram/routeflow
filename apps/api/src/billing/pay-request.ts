import { roundMoney, toCents } from "@routeflow/pricing";
import type { PayRequestView } from "@routeflow/types";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { STRIPE_CHECKOUT_APPLIED_ACTION } from "./config-snapshot-audit.constants";
import { usd } from "./payment-due-notice";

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
