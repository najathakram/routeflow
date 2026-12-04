/**
 * B1659 PR-C2b (SA chair ruling 12-04): an order edit that cannot reach its invoice because no live DRAFT exists. The
 * server's reason ("add the remaining items to the draft...") assumes a draft, so a SENT or paid invoice gets its own
 * fixed, staff-only words (web-owned; drivers and buyers keep the global copy). A credit memo only covers items taken
 * off; a paid invoice is never offered a void, since its payment has to move first.
 */
export type OutOfStepInvoice = {
  id: string;
  status: string;
  /** The order read lists only some payments; any one at all marks the invoice paid. */
  payments?: ReadonlyArray<unknown>;
};

export type OutOfStep = { kind: "SENT" | "PAID"; invoiceId: string };

const PAID_STATUSES = new Set(["PAID", "PARTIAL"]);
const SENT_STATUSES = new Set(["SENT", "VIEWED", "OVERDUE"]);

/**
 * Which words an order's invoices call for: null when a live DRAFT exists (today's wording and the sheet), or when
 * there is no live SENT or paid invoice. PAID wins over SENT.
 */
export function outOfStepOf(invoices?: ReadonlyArray<OutOfStepInvoice> | null): OutOfStep | null {
  const live = (invoices ?? []).filter((i) => i.status !== "VOID");
  if (live.some((i) => i.status === "DRAFT")) return null;
  const paid = live.find((i) => PAID_STATUSES.has(i.status) || (i.payments?.length ?? 0) > 0);
  if (paid) return { kind: "PAID", invoiceId: paid.id };
  const sent = live.find((i) => SENT_STATUSES.has(i.status));
  return sent ? { kind: "SENT", invoiceId: sent.id } : null;
}

export const OUT_OF_STEP_BADGE_COPY = {
  SENT: "This order's invoice has already been sent, so editing the order can't change it. Void the invoice and issue a new one, or make a credit memo for anything you take off.",
  PAID: "This order's invoice already has a payment, so editing the order can't change it. Make a credit memo for anything you take off. To bill more, move the payment, then void the invoice and issue a new one.",
} as const;

export const OUT_OF_STEP_NOTICE_COPY = {
  SENT: "Not saved. This order's invoice has already been sent, so this change can't reach it. Open the invoice to void it or make a credit memo, then save again.",
  PAID: "Not saved. This order's invoice already has a payment, so this change can't reach it. Open the invoice to make a credit memo or move the payment.",
} as const;
