import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * B1607: the ONE rule for "a write-off has closed these invoices". A WRITTEN_OFF invoice is never restated: while it is
 * WRITTEN_OFF its write-off events must sum to its confirmed balance (invoice-write-off.ts `appendWriteOffEvent`), so a
 * rewrite of its lines leaves the ledger booking a bad debt the invoice no longer owes (or short of one it does).
 *
 * Pure, over invoice facts the caller already read (a sale group's live read, invoices/correction/sibling-group.ts), or
 * through `writtenOffInvoiceOf` below. Returns the first written-off invoice in the caller's order (callers read
 * id-ascending), so a refusal names the same invoice every time.
 */
export function firstWrittenOff<T extends { status?: string | null }>(
  live: readonly T[],
): T | undefined {
  return live.find((i) => i.status === InvoiceStatus.WRITTEN_OFF);
}

/**
 * B1607: the order's first WRITTEN_OFF invoice (id-ascending, VOID excluded), read on the caller's client or transaction.
 * Read by the order edit's refusal (orders/edit-overpay-judge.ts `assertNoWrittenOffInvoice`, under the Order lock) and by
 * the in-place rebuild's own guard (`bailOnWrittenOff` below).
 */
export async function writtenOffInvoiceOf(
  db: any,
  orderId: string,
): Promise<{ id: string; status: string; invoiceNumber: string } | undefined> {
  const live: Array<{ id: string; status: string; invoiceNumber: string }> =
    await db.invoice.findMany({
      where: { orderId, status: { not: InvoiceStatus.VOID } },
      select: { id: true, status: true, invoiceNumber: true },
      orderBy: { id: "asc" },
    });
  return firstWrittenOff(live);
}

/**
 * B1607 follow-up (r2-b MINOR on #4938): the in-place rebuild's guard (invoices.service.ts `resyncOrderInvoicesForEdit`,
 * under the billing lock). True when the order has a WRITTEN_OFF invoice: the rebuild bails and writes nothing. The bail
 * is logged so support can see why an order's lines differ from its written-off invoice. Ids only: never the invoice
 * number, a name or an amount. Runs inside the caller's transaction, so a retried attempt may log twice (accepted).
 */
export async function bailOnWrittenOff(
  db: any,
  orderId: string,
  logger: { warn(message: string): unknown },
): Promise<boolean> {
  const off = await writtenOffInvoiceOf(db, orderId);
  if (!off) return false;
  logger.warn(
    `B1607: the in-place invoice rebuild skipped order ${orderId}: its invoice ${off.id} is WRITTEN_OFF and is never restated`,
  );
  return true;
}

/**
 * W-1797: every door that moves money on, or restates, a WRITTEN_OFF invoice. One key per door; the sentence the server
 * sends for it is in WRITTEN_OFF_DOOR_COPY. Mirrored by `WrittenOffDoor` in packages/types/api/error-codes.ts.
 */
export const WRITTEN_OFF_DOORS = [
  "invoice-void",
  "payment-void",
  "payment-delete",
  "payment-edit",
  "bounce",
  "bounce-fee",
  "remove-credit",
  "credit-note-void",
  "order-cancel",
  "reopen-stop",
  "counter-void",
  "return-cancel",
  "unvoid",
  "order-edit",
] as const;
export type WrittenOffDoor = (typeof WRITTEN_OFF_DOORS)[number];

/** W-3625: the way out every refusal ends with. Pinned to `TAKE_BACK_WRITE_OFF_FIRST` in packages/types/payment-refusal-copy.ts. */
export const TAKE_BACK_FIRST = "To change that, take the write-off back on the invoice first.";

/**
 * The one copy table (owner box 2, approved as written). `next` is the way out (W-3625); no sentence says Reinstate,
 * "yet" or "record a return".
 */
export const WRITTEN_OFF_DOOR_COPY: Record<
  WrittenOffDoor,
  { sentence: (invoiceNumber: string) => string; next: string }
> = {
  "invoice-void": {
    sentence: (n) => `Invoice ${n} was written off, so it can't be voided.`,
    next: TAKE_BACK_FIRST,
  },
  "payment-void": {
    sentence: (n) =>
      `This payment is on invoice ${n}, which was written off, so it can't be voided. The payment stays as recorded.`,
    next: TAKE_BACK_FIRST,
  },
  "payment-delete": {
    sentence: (n) =>
      `This payment is on invoice ${n}, which was written off, so it can't be removed. The payment stays as recorded.`,
    next: TAKE_BACK_FIRST,
  },
  "payment-edit": {
    sentence: (n) => `Invoice ${n} was written off, so its payments can't be changed.`,
    next: TAKE_BACK_FIRST,
  },
  bounce: {
    sentence: (n) =>
      `Invoice ${n} was written off, so this check can't be marked bounced here. It stays recorded as received.`,
    next: TAKE_BACK_FIRST,
  },
  "bounce-fee": {
    sentence: (n) => `Invoice ${n} was written off, so a bank fee can't be added to it.`,
    next: TAKE_BACK_FIRST,
  },
  "remove-credit": {
    sentence: (n) =>
      `Invoice ${n} was written off, so its credit stays on it and can't be removed.`,
    next: TAKE_BACK_FIRST,
  },
  "credit-note-void": {
    sentence: (n) =>
      `This credit paid invoice ${n}, which was written off, so the credit memo can't be voided.`,
    next: TAKE_BACK_FIRST,
  },
  "order-cancel": {
    sentence: (n) =>
      `Invoice ${n} was written off, so this order can't be cancelled. Add anything missed on a new order.`,
    next: TAKE_BACK_FIRST,
  },
  "reopen-stop": {
    sentence: (n) =>
      `Invoice ${n} for this stop was written off, so the stop can't be reopened. Add anything missed on a new order.`,
    next: TAKE_BACK_FIRST,
  },
  "counter-void": {
    sentence: (n) =>
      `Sale ${n} was written off, so it can't be voided. Ring up anything new as a new sale.`,
    next: TAKE_BACK_FIRST,
  },
  "return-cancel": {
    sentence: (n) =>
      `This return's credit paid invoice ${n}, which was written off, so the return can't be cancelled.`,
    next: TAKE_BACK_FIRST,
  },
  unvoid: {
    sentence: (n) => `Invoice ${n} was written off before it was voided, so it can't be restored.`,
    next: "", // that invoice is void now: there is no write-off on it to take back
  },
  "order-edit": {
    sentence: (n) =>
      `Invoice ${n} was written off, so this order is closed. Add anything missed on a new order.`,
    next: TAKE_BACK_FIRST,
  },
};

/** The body of the 409: `{ code, message, door, invoiceNumber }` (+ `amount` on the acknowledgeable bank-fact doors). */
export interface WrittenOffRefusalBody {
  code: string;
  message: string;
  door: WrittenOffDoor;
  invoiceNumber: string;
  amount?: number;
}

/** Non-throwing: the refusal body for a door, for callers that report it (previews) or throw it themselves. */
export function writtenOffRefusal(
  door: WrittenOffDoor,
  invoiceNumber: string | null | undefined,
  extra: { amount?: number } = {},
): WrittenOffRefusalBody {
  const number = invoiceNumber ?? "";
  const { sentence, next } = WRITTEN_OFF_DOOR_COPY[door];
  return {
    code: API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED,
    message: next ? `${sentence(number)} ${next}` : sentence(number),
    door,
    invoiceNumber: number,
    ...(extra.amount != null ? { amount: extra.amount } : {}),
  };
}

/** The coded 409 itself. */
export function writtenOffLocked(
  door: WrittenOffDoor,
  invoiceNumber: string | null | undefined,
  extra: { amount?: number } = {},
): ConflictException {
  return new ConflictException(writtenOffRefusal(door, invoiceNumber, extra));
}

/** Throws the coded 409 when the row under the caller's lock is WRITTEN_OFF. Reads only the status. */
export function assertNotWrittenOff(
  status: string | null | undefined,
  door: WrittenOffDoor,
  invoiceNumber: string | null | undefined,
): void {
  if (status === InvoiceStatus.WRITTEN_OFF) throw writtenOffLocked(door, invoiceNumber);
}

/**
 * W-1797 (unvoid): a VOID invoice whose write-off events still net to a non-zero amount was written off before it was
 * voided; restoring it would reopen an invoice the ledger already booked as bad debt. Net, not history, so a
 * reinstated-then-voided row can still be restored. Call under the invoice lock, before any unvoid write.
 */
export async function assertNoNetWriteOff(
  db: any,
  invoiceId: string,
  invoiceNumber: string | null,
) {
  const agg = await db.invoiceWriteOffEvent.aggregate({
    where: { invoiceId },
    _sum: { amount: true },
  });
  if (Math.abs(Number(agg?._sum?.amount ?? 0)) > 0.001)
    throw writtenOffLocked("unvoid", invoiceNumber);
}

/** W-1797 box 1 (a): the request carries this to confirm that returned money joins the write-off. */
export interface WriteOffGrowAck {
  ackWriteOffGrow?: boolean;
}
