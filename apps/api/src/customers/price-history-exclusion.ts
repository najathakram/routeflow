import type { PriceHistoryDb } from "../orders/customer-price-history-query";

/** What a price-history read leaves out: invoices by id, and orders (their own lines and their invoices). */
export interface HistoryExclusion {
  invoiceIds: string[];
  orderIds: string[];
}

/** Only the one read this helper makes, so a unit spec can fake it. */
export type HistoryExclusionDb = Pick<PriceHistoryDb, "invoice">;

/**
 * W-1870: the invoice being edited is not its own price history. The server resolves the id, so the
 * client never composes an order id for an invoice: the invoice's own id is dropped from every invoice
 * read, and its order (if any) joins the order exclusion, which also covers the open-order rows (a
 * reverted DRAFT whose order is DELIVERED would otherwise show its own price).
 *
 * `tenantId` is required (L-429). An unknown or other-tenant invoice id excludes nothing, so the answer
 * is the same as sending no parameter and never says whether the id exists. Sibling invoices of the
 * same order go with it: the same sale, accepted.
 */
export async function resolveHistoryExclusion(
  db: HistoryExclusionDb,
  tenantId: string,
  opts: { excludeOrderId?: string | null; excludeInvoiceId?: string | null },
): Promise<HistoryExclusion> {
  const invoiceIds: string[] = [];
  const orderIds: string[] = opts.excludeOrderId ? [opts.excludeOrderId] : [];
  if (opts.excludeInvoiceId) {
    const inv = await db.invoice.findFirst({
      where: { id: opts.excludeInvoiceId, tenantId },
      select: { id: true, orderId: true },
    });
    if (inv) {
      invoiceIds.push(inv.id);
      if (inv.orderId && !orderIds.includes(inv.orderId)) orderIds.push(inv.orderId);
    }
  }
  return { invoiceIds, orderIds };
}

/** The invoice read's exclusion: the invoice ids, and the invoices of excluded orders (an order-less invoice stays). */
export function invoiceExclusionWhere(ex: HistoryExclusion) {
  return {
    ...(ex.invoiceIds.length ? { id: { notIn: ex.invoiceIds } } : {}),
    ...(ex.orderIds.length
      ? {
          OR: [
            { orderId: null },
            {
              orderId: ex.orderIds.length === 1 ? { not: ex.orderIds[0] } : { notIn: ex.orderIds },
            },
          ],
        }
      : {}),
  };
}
