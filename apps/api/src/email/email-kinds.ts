/**
 * Allow-list of `EmailDelivery.kind` template keys (app-level, no enum churn — see the
 * EmailDelivery model). `EmailService.send({ delivery })` and the WS4 staff-order emails pass one.
 */
export const EMAIL_KINDS = [
  "STAFF_NEW_ORDER",
  "BUYER_ORDER_EDITED",
  "BUYER_ORDER_CANCELLED",
  "LOW_STOCK_DIGEST",
  "INVOICE_SENT",
  // W-1286 (SA-1202 C6, C7): an invoice reminder, and an order-status email (confirmed, out for delivery, ...).
  "INVOICE_REMINDER",
  "ORDER_STATUS",
  "AUTH_OTHER",
  "Z_REPORT",
  "RECEIPT",
  "PAYMENT_FAILED",
  "CUSTOMER_STATEMENT",
  // W-1443 (SA-1516): the private copy of an invoice email, to the staff member who sent it (its own row, never the customer's).
  "INVOICE_STAFF_COPY",
  // W-1477 S3a: a purchase order emailed to its supplier, PDF attached.
  "PURCHASE_ORDER_SENT",
  // W-2474: an estimate emailed to its customer, PDF attached.
  "ESTIMATE_SENT",
  // W-3658: a credit memo emailed to its customer, PDF attached.
  "CREDIT_MEMO_SENT",
  // IF-8a (section 11.4): one visible CC address on an email; the sibling of the customer's row, never its token.
  "INVOICE_CC",
  // W-1489: the daily staff digest of invoices coming due or overdue (one row per recipient, keyed by the tenant day).
  "INVOICE_DUE_DIGEST",
  // SA-1552 PR3a: told to every business admin when a customer's credit is paid out as money.
  "REFUND_PAID_NOTICE",
] as const;

export type EmailKind = (typeof EMAIL_KINDS)[number];

/**
 * Who a delivery row of this kind is FOR. `tenant`: the tenant's own mail (staff alerts, their customers' receipts) - it
 * shows in the tenant's delivery log and health strip. `platform`: RouteFlow-to-tenant mail (billing) - it is recorded for
 * the platform (dedupe, audit) but never shown to the tenant, whose health strip would otherwise blame a platform
 * send failure on the tenant's own e-mail settings. The exhaustive Record makes a new kind declare its audience at
 * compile time; the tenant delivery list and health strip filter on PLATFORM_AUDIENCE_KINDS, never on a named kind.
 */
export type EmailAudience = "tenant" | "platform";
export const EMAIL_KIND_AUDIENCE: Record<EmailKind, EmailAudience> = {
  STAFF_NEW_ORDER: "tenant",
  BUYER_ORDER_EDITED: "tenant",
  BUYER_ORDER_CANCELLED: "tenant",
  LOW_STOCK_DIGEST: "tenant",
  INVOICE_SENT: "tenant",
  INVOICE_REMINDER: "tenant",
  ORDER_STATUS: "tenant",
  AUTH_OTHER: "tenant",
  Z_REPORT: "tenant",
  RECEIPT: "tenant",
  PAYMENT_FAILED: "platform",
  CUSTOMER_STATEMENT: "tenant",
  INVOICE_STAFF_COPY: "tenant",
  PURCHASE_ORDER_SENT: "tenant",
  ESTIMATE_SENT: "tenant",
  CREDIT_MEMO_SENT: "tenant",
  INVOICE_CC: "tenant",
  INVOICE_DUE_DIGEST: "tenant",
  REFUND_PAID_NOTICE: "tenant",
};
export const PLATFORM_AUDIENCE_KINDS: readonly EmailKind[] = EMAIL_KINDS.filter(
  (k) => EMAIL_KIND_AUDIENCE[k] === "platform",
);
