import { ConflictException } from "@nestjs/common";
import { OrderStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { lookForInvoice } from "../invoices/billed-meanwhile";
import {
  isCutOff,
  saleInvoiceFailed,
  sendCommitted,
  withKeptOrder,
} from "../invoices/send-after-commit";

/** An order a replay may resume: PENDING, DELIVERED, or DRAFT (IF-1S.7: an invoice-first sale not yet finalized). */
const RESUMABLE: ReadonlySet<string> = new Set([
  OrderStatus.PENDING,
  OrderStatus.DELIVERED,
  OrderStatus.DRAFT,
]);
const isResumable = (status: string) => RESUMABLE.has(status);

/** What a stored counter sale is, judged from its order status and its invoices' statuses (ALL of them, voided included). */
export type StoredSaleState = "live" | "incomplete" | "voided" | "changed";

/**
 * The ONE rule for "is this stored sale still a sale?" (SA-672c/d), used by GET .../by-key (all four answers) and by
 * createSale's replay guard (which separates a moved order BEFORE asking, see assertSaleReplayable):
 *  - voided: the order is CANCELLED, or there is at least one invoice and EVERY one is VOID / WRITTEN_OFF;
 *  - incomplete: a PENDING, DELIVERED or DRAFT (IF-1S.7: an invoice-first sale not yet finalized) order with NO invoice rows at all, OR whose live invoice is still a DRAFT
 *    (createSale sends every invoice before the tender, so a DRAFT means the send step never finished, or the office
 *    pulled the invoice back to draft). A re-POST with the same key finishes it; by-key must say so, never "done";
 *  - changed: an order in any OTHER status (CONFIRMED, OUT_FOR_DELIVERY, PARTIALLY_DELIVERED, ...) with NO invoice
 *    rows: staff moved it on and nothing can be read back;
 *  - live: anything else, which includes a PAID sale that staff moved to CONFIRMED or PARTIALLY_DELIVERED (a live
 *    invoice exists), so the clerk never rings it again and charges the customer twice.
 * A re-POST of a VOIDED sale must never invoice, send, charge or write a status again.
 */
export function storedSaleState(
  orderStatus: string,
  invoiceStatuses: readonly string[],
): StoredSaleState {
  if (orderStatus === "CANCELLED") return "voided";
  if (invoiceStatuses.length === 0) {
    return isResumable(orderStatus) ? "incomplete" : "changed";
  }
  if (invoiceStatuses.every((s) => s === "VOID" || s === "WRITTEN_OFF")) return "voided";
  // Row 383: a half sale (order + DRAFT invoice, send failed) is not a finished sale. Only a PENDING / DELIVERED order
  // is judged this way: an order staff moved on stays "live" (never rung twice).
  if (isResumable(orderStatus) && invoiceStatuses.some((s) => s === "DRAFT")) {
    return "incomplete";
  }
  return "live";
}

export const saleChangedConflict = () =>
  new ConflictException({
    code: API_ERROR_CODES.COUNTER_SALE_CHANGED,
    message: "This sale was changed after it was rung — check with the office.",
  });

/** The sale's order moved on to a status the till cannot resume (or a cancel won a race): 409, one owner (R-2413/R-2414). */
export const saleOrderChangedConflict = () =>
  new ConflictException({
    code: API_ERROR_CODES.COUNTER_SALE_ORDER_CHANGED,
    message: "This sale's order was changed after it was created",
  });

export const saleVoidedConflict = () =>
  new ConflictException({
    code: API_ERROR_CODES.COUNTER_SALE_VOIDED,
    message: "This sale was voided after it was rung — start a new sale.",
  });

/**
 * createSale's replay guard, run BEFORE anything is re-written. A replayed order that was CANCELLED, or whose
 * invoices are all VOID / WRITTEN_OFF, is VOIDED (definitive: start a new sale). Any OTHER status than PENDING,
 * DELIVERED or CANCELLED (CONFIRMED, OUT_FOR_DELIVERY, PARTIALLY_DELIVERED, ...) stays the unknown-outcome
 * COUNTER_SALE_ORDER_CHANGED: the sale exists and the till cannot tell what became of it.
 */
export async function assertSaleReplayable(
  db: { invoice: { findMany(args: any): Promise<Array<{ status: string }>> } },
  order: { id: string; status: string; orderNumber?: string | null },
): Promise<void> {
  if (order.status === "CANCELLED") throw saleVoidedConflict();
  if (!isResumable(order.status)) {
    // W-2934: the order moved on since the sale. It is named under `recorded`, not `orderId`: a page still open from
    // before must not read this as "Try again finishes it".
    const conflict = saleOrderChangedConflict();
    Object.assign(conflict.getResponse(), {
      recorded: { orderId: order.id, orderNumber: order.orderNumber ?? null },
    });
    throw conflict;
  }
  const rows = await db.invoice.findMany({
    where: { orderId: order.id },
    select: { status: true },
  });
  if (
    storedSaleState(
      order.status,
      rows.map((r) => r.status),
    ) === "voided"
  )
    throw saleVoidedConflict();
}

/**
 * createSale's per-invoice send. A replay keeps an invoice that is already past DRAFT as it is
 * (nothing to resend); otherwise the send runs with the committed invoice and order ids attached to
 * any failure (row 466), so the client opens what exists instead of retrying into a duplicate.
 */
export async function sendSale<A extends unknown[], T>(
  invoices: { send(id: string, ...opts: A): Promise<T> },
  inv: { id: string; status?: string | null },
  orderId: string,
  replay: boolean,
  ...opts: A
): Promise<T | typeof inv> {
  if (replay && inv.status && inv.status !== "DRAFT") return inv;
  return sendCommitted(invoices, inv.id, orderId, ...opts);
}

/**
 * createSale's invoice step, awaited here so a failure can carry the order. The order is already
 * committed, so any failure (or an empty result) carries `orderId` and the client opens the order
 * rather than retrying into a duplicate sale (row 466).
 */
export async function keepOrderOnInvoiceFailure<I extends readonly unknown[] | null | undefined>(
  orderId: string,
  invoicing: Promise<I>,
  kept: {
    db?: unknown;
    order?: { orderNumber?: string | null; status?: string };
    draftId?: string;
  } = {},
): Promise<NonNullable<I>> {
  const look = () =>
    lookForInvoice(
      kept.db,
      { id: orderId, orderNumber: kept.order?.orderNumber },
      kept.order?.status === "DRAFT" ? "draft" : undefined,
    );
  let created: I;
  try {
    created = await invoicing;
  } catch (err) {
    const fact = isCutOff(err) && !kept.draftId ? await look() : undefined;
    throw withKeptOrder(err, orderId, { fact, draftId: kept.draftId });
  }
  // Unreachable for a freshly-created order (nothing is invoiced yet), but keep the order intact.
  if (!created || created.length === 0) throw saleInvoiceFailed(orderId, undefined, await look());
  return created as NonNullable<I>;
}
