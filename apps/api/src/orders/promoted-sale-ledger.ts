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
 * transaction. A still-DRAFT invoice with no record yet moves to the same day, so the two never differ. The settle
 * writes only what changed: a draft that already holds its record gets no second one.
 */
export async function bookPromotedSale(
  tx: Prisma.TransactionClient,
  ledger: Pick<RegulatedLedgerService, "settleRegulatedLedger">,
  order: Pick<Order, "id" | "orderDate" | "tenantId">,
): Promise<void> {
  const { id: orderId, tenantId } = order;
  const invoices = await tx.invoice.findMany({
    where: {
      orderId,
      status: { not: InvoiceStatus.VOID },
      items: { some: { trackedCategoryId: { not: null } } },
    },
    include: { items: true },
    orderBy: { id: "asc" },
  });
  if (invoices.length === 0 || !tenantId) return;
  const { zone } = await resolveZone(tx, { tenantId });
  const issueDay = orderInvoiceIssueDate(order.orderDate, zone, new Date());
  const packs = await packAtSaleByProduct(
    tx,
    invoices.flatMap((i) => i.items),
  );
  for (const { items, ...invoice } of invoices) {
    const invoiceId = invoice.id;
    const patch = restampPatch(invoice, issueDay);
    const where = { invoiceId, entryType: "SALE" as const };
    if (patch && (await tx.regulatedSalesLedger.count({ where })) === 0)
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
      soldAt: issueDay,
    });
  }
}
