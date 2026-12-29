import type { InvoiceStatus } from "@routeflow/types";

/**
 * B1659 PR-C2b (SA chair ruling 12-04): an order edit that cannot reach its invoice because no live DRAFT exists. The
 * server's reason ("add the remaining items to the draft...") assumes a draft, so a SENT or paid invoice gets its own
 * fixed, staff-only words (web-owned; drivers and buyers keep the global copy). A credit memo only covers items taken
 * off; a paid invoice is never offered a void, since its payment has to move first.
 */
export type OutOfStepInvoice = {
  id: string;
  status: string;
  invoiceNumber?: string;
  /** The order read lists only some payments; any one at all marks the invoice paid. */
  payments?: ReadonlyArray<unknown>;
};

export type OutOfStep = { kind: "SENT" | "PAID"; invoiceId: string };

/**
 * What each status means for these words. Exhaustive over the shared enum on purpose (L-072): a new invoice status
 * fails type checking here instead of falling through to today's wording unnoticed. WRITTEN_OFF is neither sent nor
 * paid ("already has a payment" and "void it" are both untrue for it), so only a payment on it counts.
 */
const STATUS_CLASS: Record<
  InvoiceStatus,
  "OPEN_DRAFT" | "VOIDED" | "ISSUED" | "HAS_PAYMENT" | "NEITHER"
> = {
  DRAFT: "OPEN_DRAFT",
  SENT: "ISSUED",
  VIEWED: "ISSUED",
  OVERDUE: "ISSUED",
  PARTIAL: "HAS_PAYMENT",
  PAID: "HAS_PAYMENT",
  VOID: "VOIDED",
  WRITTEN_OFF: "NEITHER",
};
const classOf = (status: string) => STATUS_CLASS[status as InvoiceStatus] ?? "NEITHER";

/**
 * Which words an order's invoices call for: null when a live DRAFT exists (today's wording and the sheet), or when
 * there is no live SENT or paid invoice. PAID wins over SENT.
 */
export function outOfStepOf(invoices?: ReadonlyArray<OutOfStepInvoice> | null): OutOfStep | null {
  const live = (invoices ?? []).filter((i) => classOf(i.status) !== "VOIDED");
  if (live.some((i) => classOf(i.status) === "OPEN_DRAFT")) return null;
  const paid = live.find(
    (i) => classOf(i.status) === "HAS_PAYMENT" || (i.payments?.length ?? 0) > 0,
  );
  if (paid) return { kind: "PAID", invoiceId: paid.id };
  const sent = live.find((i) => classOf(i.status) === "ISSUED");
  return sent ? { kind: "SENT", invoiceId: sent.id } : null;
}

export const OUT_OF_STEP_BADGE_COPY = {
  SENT: "This order's invoice has already been issued, so editing the order can't change it. Void the invoice and issue a new one, or make a credit memo for anything you take off.",
  PAID: "This order's invoice already has a payment, so editing the order can't change it. Make a credit memo for anything you take off. To bill more, move the payment, then void the invoice and issue a new one.",
} as const;

export const OUT_OF_STEP_NOTICE_COPY = {
  SENT: "Not saved. This order's invoice has already been issued, so this change can't reach it. Open the invoice to void it or make a credit memo, then save again.",
  PAID: "Not saved. This order's invoice already has a payment, so this change can't reach it. Open the invoice to make a credit memo or move the payment.",
} as const;

/**
 * Where the order badge's link (`?update=from-order`) lands on an invoice that is no longer a DRAFT: the sheet cannot serve
 * it, so say why and the one next step the page really offers. A SENT invoice with no payment has Revert to draft; one with
 * a payment never does (its payment has to move first).
 */
export const LANDED_ON_INVOICE_COPY = {
  SENT: "This invoice doesn't match its order, and it has already been issued. Revert it to draft, then choose Update from order.",
  PAID: "This invoice doesn't match its order, and it already has a payment. Make a credit memo for anything you take off.",
  // W-2616: an invoice-led sale has no Revert to draft.
  SENT_SALE:
    "This invoice doesn't match its order, and it has already been issued. Use the Edit button, or ask an admin to change it.",
} as const;
