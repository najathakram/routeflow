import { Logger } from "@nestjs/common";
import { txConflictState } from "../common/tx-retry";
import { DRAFT_NOT_RESTATED_KIND, flagUnplacedLines } from "./invoice-partition";

const logger = new Logger("DeliveryRebuild");

/**
 * W-2757: a rebuild that only a typed charge or returned-check fee newly reaches must never stop what worked before it
 * (no new restrictions, 2026-12-23). It is undone, leaving the drafts as they were and the order flagged, when it
 * throws, when it leaves no order line on any draft (a refused visit: later edits would read the charge-only draft as
 * the whole order), or when a sale with several invoices or invoice groups would bill less of a line than before (the
 * rest, delivered later, would block Send; W-2834 takes this out). A transaction conflict is not such a failure: it goes
 * up, and the whole tx runs again.
 */
export async function keepDraftsIfItWouldStop<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the caller's tenant transaction
  db: any,
  input: { orderId: string; parts: number }, // live invoices or invoice groups, the larger
  rebuild: () => Promise<T>,
): Promise<T | null> {
  const { orderId, parts } = input;
  const state = async () => {
    const lines: Array<{ id: string }> = await db.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
      select: { id: true },
    });
    const billed: Array<{ orderItemId: string; qty: unknown; invoice: { status: string } }> =
      await db.invoiceItem.findMany({
        where: {
          orderItemId: { in: lines.map((l) => l.id) },
          invoice: { status: { not: "VOID" } },
        },
        select: { orderItemId: true, qty: true, invoice: { select: { status: true } } },
      });
    return {
      onDraft: billed.some((x) => x.invoice.status === "DRAFT"),
      qtyOf: (id: string) =>
        billed.reduce((n, x) => (x.orderItemId === id ? n + Number(x.qty) : n), 0),
      ids: lines.map((l) => l.id),
    };
  };
  const before = await state();
  await db.$executeRaw`SAVEPOINT delivery_rebuild`;
  try {
    const out = await rebuild();
    const after = await state();
    if (
      (before.onDraft && !after.onDraft) ||
      (parts > 1 && before.ids.some((id) => after.qtyOf(id) < before.qtyOf(id) - 0.001))
    )
      throw new Error("the restated drafts would block or empty what follows");
    await db.$executeRaw`RELEASE SAVEPOINT delivery_rebuild`;
    return out;
  } catch (err) {
    if (txConflictState(err)) throw err; // a deadlock or serialization failure: the whole tx is run again
    await db.$executeRaw`ROLLBACK TO SAVEPOINT delivery_rebuild`;
    logger.warn(`Order ${orderId}: drafts left as they were (${(err as Error)?.message})`);
    await flagUnplacedLines(db, orderId, DRAFT_NOT_RESTATED_KIND);
    return null;
  }
}
