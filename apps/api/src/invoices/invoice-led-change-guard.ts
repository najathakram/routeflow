import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { ACTIVE_ORDER_STATUSES } from "../common/terminal-order-statuses";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "./invoice-led";

/**
 * W-2589 (decision 2026-12-22 R2b): the check before the invoice switch. A business is not moved to selling from
 * invoices while it has open orders or repeating invoices that sell products, unless the admin says so. Turning it
 * off is never refused. Shaped like `orders/carrier-in-transit-guard.ts`.
 */
export interface InvoiceLedOpenWork {
  openOrders: number;
  repeatingInvoices: number;
}

type OpenWorkCounter = {
  order: { count(args: any): Promise<number> };
  recurringInvoice: { count(args: any): Promise<number> };
};

export const isInvoiceSwitch = (key: string): boolean => key === INVOICE_EDIT_MOVES_STOCK_KEY;

// "invoices_only" is not offered yet (W-2545 R7a adds the value).
const sellsFromInvoices = (mode: string): boolean => mode === "on" || mode === "invoices_only";

/**
 * What is open for a change from `from` to `to`; no query when nothing changes. From "on" to "invoices_only" the
 * repeating invoices already take stock, so only orders matter. A failed read throws: never read as zero.
 */
export async function invoiceLedOpenWork(
  db: OpenWorkCounter,
  tenantId: string,
  from: string,
  to: string,
): Promise<InvoiceLedOpenWork> {
  if (from === to) return { openOrders: 0, repeatingInvoices: 0 };
  const [openOrders, repeatingInvoices] = await Promise.all([
    db.order.count({ where: { tenantId, status: { in: [...ACTIVE_ORDER_STATUSES] } } }),
    from === "on" && to === "invoices_only"
      ? 0
      : db.recurringInvoice.count({
          where: { tenantId, isActive: true, items: { some: { productId: { not: null } } } },
        }),
  ]);
  return { openOrders, repeatingInvoices };
}

/** The counts that stand in the way of this change, or null. Turning off is never in the way, and is not counted. */
export async function invoiceLedBlockers(
  db: OpenWorkCounter,
  tenantId: string,
  from: string,
  to: string,
): Promise<InvoiceLedOpenWork | null> {
  if (!sellsFromInvoices(to)) return null;
  const work = await invoiceLedOpenWork(db, tenantId, from, to);
  return work.openOrders || work.repeatingInvoices ? work : null;
}

/**
 * W-3162: this business's returns still open by status (to approve, receive or credit; REFUNDED, REJECTED, CANCELLED and
 * the legacy PROCESSED are done). Only named in the 409: a waiting return alone is never in the way.
 */
export const waitingReturnCount = (
  db: { return: { count(args: any): Promise<number> } },
  tenantId: string,
): Promise<number> =>
  db.return.count({
    where: { tenantId, status: { in: ["PENDING", "APPROVED", "IN_TRANSIT", "RECEIVED"] } },
  });

/** The 409 for an unacknowledged change with open work. */
export function invoiceLedConflict(
  key: string,
  mode: string,
  work: InvoiceLedOpenWork,
  waitingReturns: number,
): ConflictException {
  return new ConflictException({
    statusCode: 409,
    code: API_ERROR_CODES.INVOICE_SWITCH_OPEN_WORK,
    message:
      "This business has open orders or repeating invoices. Confirm to turn this on. Nothing was saved.",
    key,
    mode,
    ...work,
    waitingReturns,
  });
}
