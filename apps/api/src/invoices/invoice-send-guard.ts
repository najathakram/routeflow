import { BadRequestException } from "@nestjs/common";
import { InvoiceStatus, Prisma } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { formatMoney } from "../messaging/messaging.helpers";
import { isBlockingPayment, roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../auth/jwt-payload.interface";

export type SendOpts = {
  allowPreDelivery?: boolean;
  suppressNotify?: boolean;
  principal?: JwtPayload | null;
  /** W-2706: the order revision the Issue page showed; an edit since is 409 ORDER_REVISION_STALE. */
  expectedRevision?: number;
  expectedUpdatedAt?: string; // W-3358: the version the sender was shown; a change since is 409 INVOICE_STALE
  keepCredit?: boolean; // W-3998: a payment for what the draft shows as due comes next, so what a void took off stays credit
  emailedFor?: { to: string; customerId?: string }; // W-3664: the email that already went (invoice-send-once.ts)
};

/**
 * #2255 / SA-404: the send and void decisions as pure guards. Each Serializable send/void tx is
 * retried on a write conflict (`retryOnTxConflict`), and a retry runs on a FRESH snapshot — so a
 * decision taken from a PRE-tx read could write SENT over a concurrent VOID, or void an invoice
 * that just took a cash payment (the 40001 used to stop both). Each guard is therefore called
 * twice, the SA-389 shape: pre-tx as the fast refusal, and in-tx on the row re-read under
 * {@link lockInvoiceRow} as the authoritative one.
 */

/** SA-404a: markSent's refusal AFTER the email went out must say so, so the operator can act. */
export const VOIDED_DURING_EMAIL =
  "The invoice was voided while its email was being sent — the customer received the email; nothing was marked sent";

/** send()/sendEmail(): the refusal to throw (400), or null. `emailSent` = the email already went out. */
export function sendRefusal(status: InvoiceStatus, emailSent = false): string | null {
  if (status !== InvoiceStatus.VOID) return null;
  return emailSent ? VOIDED_DURING_EMAIL : "Cannot send a voided invoice";
}

/** Only flip DRAFT → SENT. Re-sending an invoice that credit auto-apply already made PAID/PARTIAL
 *  must NOT downgrade it (auto-apply returns early on a zero balance and won't restore the status),
 *  which would leave paidAt stale (P5-13). */
export function nextSentStatus(status: InvoiceStatus): InvoiceStatus {
  return status === InvoiceStatus.DRAFT ? InvoiceStatus.SENT : status;
}

/** voidInvoice(): the refusal to throw (400) when cash/check/card money sits on the invoice. */
export function voidRefusal(externalPaid: number): string | null {
  return externalPaid > 0.001
    ? `Cannot void an invoice with ${formatMoney(externalPaid)} in cash/check/card payments. Reverse or refund those payments first.`
    : null;
}

/**
 * The tx's FIRST statement: take the row locks in the SA-214 global order (the ORDER row first when
 * the invoice has one, then the Invoice), then re-read the invoice with its payments under them.
 */
export async function lockInvoiceRow(tx: any, id: string, orderId: string | null) {
  if (orderId) await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
  await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${id} FOR UPDATE`;
  return tx.invoice.findUnique({ where: { id }, include: { payments: true } });
}

/**
 * SA-404f F1: a payment writer's FIRST statements — lock the invoices' ORDER rows, then the
 * invoices, each set in id order (SA-214 global order: Order → Invoice). A void takes the same
 * rows, so a writer that reads an invoice's status AFTER this sees a committed VOID and refuses,
 * instead of writing PAID/PARTIAL back over it (the void-first half of the #2258 race). The
 * orderId pre-read is safe unlocked: an invoice's orderId never changes.
 */
export async function lockInvoicesForPayment(tx: any, invoiceIds: string[]): Promise<void> {
  const ids = [...new Set(invoiceIds)].sort();
  if (ids.length === 0) return;
  const heads: Array<{ orderId: string | null }> = await tx.invoice.findMany({
    where: { id: { in: ids } },
    select: { orderId: true },
  });
  const orderIds = [...new Set(heads.map((h) => h.orderId).filter((o): o is string => !!o))].sort();
  if (orderIds.length > 0)
    await tx.$executeRaw`SELECT id FROM "Order" WHERE id IN (${Prisma.join(orderIds)}) ORDER BY id FOR UPDATE`;
  await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id IN (${Prisma.join(ids)}) ORDER BY id FOR UPDATE`;
}

/** #2472: an invoice may be written off only from an open, collectible status (checked on the LOCKED row). */
export function writeOffRefusal(status: InvoiceStatus): string | null {
  const open: InvoiceStatus[] = ["SENT", "VIEWED", "PARTIAL", "OVERDUE"] as InvoiceStatus[];
  return open.includes(status) ? null : `Cannot write off an invoice with status ${status}`;
}

/** Why an invoice cannot take a payment: the `reason` of the coded 400 INVOICE_NOT_PAYABLE. */
// Built from the enum members, not literals: a literal group of these statuses reads as a hand-typed enum mirror.
export type PaymentRefusalReason =
  typeof InvoiceStatus.DRAFT | typeof InvoiceStatus.VOID | typeof InvoiceStatus.WRITTEN_OFF;

const NOT_PAYABLE_WORD: Record<PaymentRefusalReason, string> = {
  [InvoiceStatus.DRAFT]: "a draft",
  [InvoiceStatus.VOID]: "voided",
  [InvoiceStatus.WRITTEN_OFF]: "written-off",
};

/**
 * SA-1299 P4 (B1396): the ONE refusal for money on an invoice (checked on the LOCKED row): money lands only on an
 * issued invoice, so a DRAFT, VOID or WRITTEN_OFF invoice takes no payment. Every caller of `writeInvoicePayment` (the
 * staff route, the counter tender, the pickup hand-over; the last two issue every invoice first) and the standalone
 * writer go through it; pin: invoices.service.payment-not-payable.spec.ts.
 */
export function paymentRefusal(status: InvoiceStatus): PaymentRefusalReason | null {
  if (status === InvoiceStatus.DRAFT) return InvoiceStatus.DRAFT;
  if (status === InvoiceStatus.VOID) return InvoiceStatus.VOID;
  if (status === InvoiceStatus.WRITTEN_OFF) return InvoiceStatus.WRITTEN_OFF;
  return null;
}

/**
 * The standalone writer's refusal: `paymentRefusal` and nothing else, except that STRIPE_SETTLE is exempt for a DRAFT
 * (that money already moved at the processor; SA-NOTE-4512).
 */
export function standalonePaymentRefusal(
  status: InvoiceStatus,
  source?: string,
): PaymentRefusalReason | null {
  if (status === InvoiceStatus.DRAFT && source === "STRIPE_SETTLE") return null;
  return paymentRefusal(status);
}

/** The coded 400 for a refusal above (body: `code`, `reason`); with `invoiceId` the message names that invoice. */
function invoiceNotPayable(reason: PaymentRefusalReason, invoiceId?: string) {
  const word = NOT_PAYABLE_WORD[reason];
  return new BadRequestException({
    statusCode: 400,
    code: API_ERROR_CODES.INVOICE_NOT_PAYABLE,
    reason,
    message: invoiceId
      ? `Invoice ${invoiceId} is ${word}`
      : `Cannot record payment on ${word} invoice`,
  });
}

/** Throws the coded 400 INVOICE_NOT_PAYABLE when `paymentRefusal` refuses `status`. The staff writer's call. */
export function assertPayable(status: InvoiceStatus): void {
  const refusal = paymentRefusal(status);
  if (refusal) throw invoiceNotPayable(refusal);
}

/** The standalone writer's call: `standalonePaymentRefusal`, naming `invoiceId` in the message. */
export function assertStandalonePayable(
  status: InvoiceStatus,
  invoiceId: string,
  source?: string,
): void {
  const refusal = standalonePaymentRefusal(status, source);
  if (refusal) throw invoiceNotPayable(refusal, invoiceId);
}

/**
 * Money on an invoice comes in two flavours and they unwind differently:
 *
 *  - **Wallet money** (CREDIT_NOTE, ADVANCE) came from a balance this system
 *    owns, so voiding can simply put it back — and MUST, or the customer's
 *    credit is silently consumed by an invoice that no longer exists.
 *  - **External money** (cash, check, card) left the customer's hands. Software
 *    cannot un-take it, so it still blocks the void until a human refunds or
 *    reverses it.
 *
 * Returns the external total so callers can decide whether to block.
 */
export function externalPaidOn(
  payments: Array<{ method?: unknown; amount: unknown; status?: string }>,
) {
  // PR-2 (check-payments B1 hardening, N4 owner ruling): isBlockingPayment (NOT
  // isHeldPayment) — a DRAFT external payment is money in flight and must keep
  // blocking the void exactly as it does today; HELD (PAID ∪ PENDING) is for money
  // TOTALS only, never an existence/blocking check. See orders.service.ts's
  // cancelImpact for the identical conversion.
  return roundMoney(
    payments
      .filter(
        (p) =>
          isBlockingPayment(p) &&
          (p.method as any) !== "CREDIT_NOTE" &&
          (p.method as any) !== "ADVANCE",
      )
      .reduce((s, p) => s + Number(p.amount), 0),
  );
}

/** The statuses the operator's Revert to draft may un-issue. */
export const REVERTABLE_STATUSES: InvoiceStatus[] = [
  InvoiceStatus.SENT,
  InvoiceStatus.VIEWED,
  InvoiceStatus.OVERDUE,
];

/**
 * revertInvoiceToDraft(): the refusal to throw (400), or null. Judged twice (SA-389 shape): on the pre-read as the
 * fast refusal, and on the row re-read under {@link lockInvoiceRow} as the authoritative one. `livePayments` counts
 * every payment row that is not VOID (a pending one still blocks).
 */
export function revertRefusal(status: InvoiceStatus, livePayments: number): string | null {
  if (!REVERTABLE_STATUSES.includes(status)) {
    return `Only SENT, VIEWED, or OVERDUE invoices with no payments can be reverted to Draft. Current status: ${status}`;
  }
  return livePayments > 0
    ? "Cannot revert to Draft: this invoice has payments recorded. Void it instead."
    : null;
}
