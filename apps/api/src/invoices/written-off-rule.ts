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
