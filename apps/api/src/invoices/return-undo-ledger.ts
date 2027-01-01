import { InvoiceStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { syncLedgerAfterPriceChange } from "./price-adjustment-ledger";

/**
 * W-3907: a return gives its goods back at the price they were billed at when they came back. Undone after a price
 * change, they count at the new price: the lines they were booked on are brought to the invoice's own figures. Only a
 * line the price change left to do, so any other undo writes what it always did. A draft is re-synced by its own save.
 */
export async function syncLedgerAfterReturnUndo(
  ledger: Pick<RegulatedLedgerService, "correctSaleForPriceChange">,
  invoiceIds: string[],
  returnId: string,
  tx: any,
): Promise<void> {
  if (invoiceIds.length === 0) return; // not regulated
  const rows: any[] = await tx.regulatedSalesLedger.findMany({
    where: { invoiceId: { in: invoiceIds } },
  });
  const invoices: any[] = await tx.invoice.findMany({
    where: {
      // discount-source: exempt (reads the lines' stored quantity, amount and category tax; no discount mode)
      id: { in: invoiceIds },
      status: { notIn: [InvoiceStatus.VOID, InvoiceStatus.DRAFT] },
    },
    include: { items: true },
  });
  const deps = {
    ledger: {
      correctSaleForPriceChange: (p: Parameters<typeof ledger.correctSaleForPriceChange>[0]) =>
        ledger.correctSaleForPriceChange({ ...p, db: tx, besideMemos: true }),
    },
    resync: async () => undefined,
  };
  for (const inv of invoices) {
    const due = inv.items.filter((li: any) =>
      repricedWhileBack(
        li,
        rows.filter((r) => r.invoiceItemId === li.id),
        returnId,
      ),
    );
    await syncLedgerAfterPriceChange(deps, inv, due, new Set(due.map((li: any) => li.id)), tx);
  }
}

/** Whether the line got a new price while this return's goods were back: its sale rows miss it, or it wrote none. */
function repricedWhileBack(line: any, rows: any[], returnId: string): boolean {
  const own = rows.filter((r) => r.returnId === returnId);
  if (own.length === 0) return false;
  const sale = rows.filter((r) => !r.returnId && !r.creditNoteId);
  const sum = (of: any[], field: string) =>
    roundMoney(of.reduce((n, r) => n + Number(r[field]), 0));
  if (
    sum(sale, "netSales") === roundMoney(Number(line.subtotal)) &&
    sum(sale, "categoryTax") === roundMoney(Number(line.categoryTaxAmount ?? 0))
  )
    return false;
  const cameBack = Math.min(...own.map((r) => +r.createdAt));
  if (sale.some((r) => r.correctsEntryId && +r.createdAt > cameBack)) return true;
  // "Adjust prices" writes no row for a line with nothing left.
  const before = rows.filter((r) => !(r.returnId === returnId && r.correctsEntryId));
  return before.reduce((n, r) => n + Number(r.qty), 0) < 0.0005;
}
