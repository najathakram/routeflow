import { retryStockTx } from "../common/tx-retry";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * W-3424: an invoice's lines, its order's lines and the stock are ONE save. `saveBill` and then `syncOrder` run in one
 * transaction, so a failed stock half leaves the bill as it was too.
 *
 * The bill locks the Order row first (`loadLockedInvoiceForEdit`); the back-sync locks that same row again and takes no
 * advisory lock (it would come after the row), as Update from order does: a concurrent back-sync waits on the row.
 *
 * A lost lock race runs both again from the start, so neither may do anything outside `tx`. The budget is the two old ones
 * together (5 s for the bill, 15 s for the order): a long invoice that saved before still does.
 */
export function saveWithOrder<T>(
  prisma: Pick<PrismaService, "tenantTransaction">,
  syncOrder: (tx: any) => Promise<unknown>,
  saveBill: (tx: any) => Promise<T>,
): Promise<T> {
  return retryStockTx("invoices.update", () =>
    prisma.tenantTransaction(
      async (tx: any) => {
        const saved = await saveBill(tx);
        await syncOrder(tx);
        return saved;
      },
      { timeout: 20_000 },
    ),
  );
}
