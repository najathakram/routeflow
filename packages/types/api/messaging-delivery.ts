// WS4 (SA-606) — shapes of the email delivery log + health endpoints
// (`GET /messaging/deliveries`, `GET /messaging/delivery-health`). The status enum is the shared
// `EMAIL_DELIVERY_STATUS_VALUES` (enums.ts, pinned to the Prisma enum by enum-parity.spec.ts) —
// never redeclared here (L-072).
import type { EmailDeliveryStatus } from "./enums";

/** Closed set of "how to fix it" keys a failed delivery error maps to (never the raw provider text). */
export const DELIVERY_FIX_KEY_VALUES = [
  "NO_FROM_ADDRESS",
  "MAILBOX_REVOKED",
  "SMTP_AUTH",
  "UNCONFIGURED",
  "OTHER",
] as const;
export type DeliveryFixKey = (typeof DELIVERY_FIX_KEY_VALUES)[number];

/** Closed set of delivery `kind` labels (the API's `EMAIL_KINDS`, pinned by a parity spec). */
/** The three emails the office gets about a customer's order (SA-1063); one list, so no consumer retypes it. */
export const STAFF_ORDER_EMAIL_KIND_VALUES = [
  "STAFF_NEW_ORDER",
  "BUYER_ORDER_EDITED",
  "BUYER_ORDER_CANCELLED",
] as const;

export const EMAIL_KIND_VALUES = [
  ...STAFF_ORDER_EMAIL_KIND_VALUES,
  "LOW_STOCK_DIGEST",
  "INVOICE_SENT",
  "INVOICE_REMINDER",
  "ORDER_STATUS",
  "AUTH_OTHER",
  "Z_REPORT",
  "RECEIPT",
  "PAYMENT_FAILED",
  "CUSTOMER_STATEMENT",
  "INVOICE_STAFF_COPY",
  "PURCHASE_ORDER_SENT",
  "ESTIMATE_SENT",
  "CREDIT_MEMO_SENT",
  "INVOICE_CC",
  "INVOICE_DUE_DIGEST",
  "REFUND_PAID_NOTICE",
] as const;
export type EmailKind = (typeof EMAIL_KIND_VALUES)[number];

export interface DeliveryRow {
  id: string;
  /** A closed label key — render the "What" column from a map keyed by it, never as free text. */
  kind: EmailKind;
  /** Full address for TENANT_ADMIN, masked (`j***@host`) for OPERATOR. */
  toAddress: string;
  status: EmailDeliveryStatus;
  error: string | null;
  entityType: string | null;
  entityId: string | null;
  createdAt: string;
  sentAt: string | null;
}

export interface DeliveryList {
  items: DeliveryRow[];
  page: number;
  pageSize: number;
  total: number;
}

export interface DeliveryHealth {
  windowDays: number;
  counts: Record<EmailDeliveryStatus, number>;
  failures: { fixKey: DeliveryFixKey; count: number }[];
}
