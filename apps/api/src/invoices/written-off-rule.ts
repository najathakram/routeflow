import { InvoiceStatus } from "@prisma/client";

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
 * the in-place rebuild's own guard (invoices.service.ts `resyncOrderInvoicesForEdit`, under the billing lock).
 */
export async function writtenOffInvoiceOf(
  db: any,
  orderId: string,
): Promise<{ status: string; invoiceNumber: string } | undefined> {
  const live: Array<{ status: string; invoiceNumber: string }> = await db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    select: { status: true, invoiceNumber: true },
    orderBy: { id: "asc" },
  });
  return firstWrittenOff(live);
}
