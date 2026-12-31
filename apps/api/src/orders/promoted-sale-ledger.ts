import { InvoiceStatus, type Order, type Prisma } from "@prisma/client";
import { isoFromCalendarDate } from "../common/calendar-date";
import { resolveZone } from "../common/tenant-time-zone";
import { orderInvoiceIssueDate } from "../invoices/invoice-issue-date";
import { packAtSaleByProduct, toSaleLedgerLines } from "../invoices/pack-at-sale";
import type { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { restampPatch } from "./invoice-first-terms";

const stored = (day?: string) => (day ? new Date(isoFromCalendarDate(day)) : undefined);

/**
 * W-3776: a draft order writes no category-tax record; its promote is the sale and books it, in the promote's own
 * transaction, on the invoice's own date; a still-DRAFT invoice moves to the promote's day first. An invoice that
 * already holds its record keeps its date: the settle books only what changed, today.
 */
export async function bookPromotedSale(
  tx: Prisma.TransactionClient,
  ledger: Pick<RegulatedLedgerService, "settleRegulatedLedger">,
  order: Pick<Order, "id" | "orderDate" | "tenantId">,
): Promise<void> {
  const { id: orderId, tenantId } = order;
  if (!tenantId) return;
  // A bill saved while this promote waited is not in its snapshot; it changed these lines, so the lock retries (40001).
  await tx.$executeRaw`SELECT id FROM "OrderItem" WHERE "orderId" = ${orderId} AND ("tenantId" IS NULL OR "tenantId" = ${tenantId}) ORDER BY id FOR UPDATE`;
  const invoices = await tx.invoice.findMany({
    where: {
      orderId,
      status: { not: InvoiceStatus.VOID },
      items: { some: { trackedCategoryId: { not: null } } },
    },
    include: { items: true },
    orderBy: { id: "asc" },
  });
  if (invoices.length === 0) return;
  const { zone } = await resolveZone(tx, { tenantId });
  const issueDay = orderInvoiceIssueDate(order.orderDate, zone, new Date());
  const packs = await packAtSaleByProduct(
    tx,
    invoices.flatMap((i) => i.items),
  );
  for (const { items, ...invoice } of invoices) {
    const invoiceId = invoice.id;
    const booked = await tx.regulatedSalesLedger.count({ where: { invoiceId, entryType: "SALE" } });
    const patch = booked ? null : restampPatch(invoice, issueDay);
    if (patch)
      await tx.invoice.update({
        where: { id: invoiceId },
        data: {
          issueDate: stored(patch.issueDate),
          dueDate: stored(patch.dueDate),
          depositDueDate: stored(patch.depositDueDate),
        },
      });
    await ledger.settleRegulatedLedger(tx, {
      kind: "INVOICE_BILLED",
      invoiceId,
      orderId,
      tenantId,
      lines: toSaleLedgerLines(items, packs),
      soldAt: booked ? undefined : patch ? issueDay : invoice.issueDate,
    });
  }
}
