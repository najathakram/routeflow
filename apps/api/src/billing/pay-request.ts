import { roundMoney, toCents } from "@routeflow/pricing";
import type { PayRequestView } from "@routeflow/types";
import { BRAND } from "../common/brand";
import { routeflowNotice } from "../email/routeflow-mail";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import type { BillingEmailTemplate } from "./billing-notification.templates";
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

/** The mail's own part of a request: when the card is charged, and what the button says. */
export interface PayRequestAsk {
  /** The sheet's words. */
  charge: string;
  /** The mail's words: it may be opened days later, so never "today". */
  mail: string;
  button: "Pay Now" | "Add Card";
}

export function payRequestEmail(p: {
  businessName: string;
  planName: string;
  monthly: number;
  note?: string;
  ask: PayRequestAsk;
  url: string;
}): BillingEmailTemplate {
  const price = money(p.monthly);
  const replyTo = process.env.PLATFORM_BILLING_REPLY_TO?.trim();
  return {
    ...routeflowNotice({
      subject: `${price} for your ${BRAND.name} plan`,
      heading: `Your ${BRAND.name} plan`,
      lines: [
        `${BRAND.name} is asking ${p.businessName} to pay for the ${p.planName} plan: ${price} a month.`,
        ...(p.note ? [p.note] : []),
        p.ask.mail,
        "You see the exact amount and dates before you pay.",
        ...(replyTo ? ["Paying another way? Reply to this email."] : []),
      ],
      cta: { label: p.ask.button, url: p.url },
      why: `You get this email because you manage billing for ${p.businessName} in ${BRAND.name}.`,
    }),
    ...(replyTo ? { replyTo } : {}),
  };
}
