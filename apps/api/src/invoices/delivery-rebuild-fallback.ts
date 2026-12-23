import { Logger } from "@nestjs/common";
import { judgeOrderForIssue } from "./out-of-step-finder";
import {
  DRAFT_NOT_RESTATED_KIND,
  flagUnplacedLines,
  invoicesNeedReview,
} from "./invoice-partition";

const logger = new Logger("DeliveryRebuild");

/**
 * W-2757: a rebuild that only a typed charge or returned-check fee newly reaches must never stop what worked before it
 * (no new restrictions, 2026-12-23). It is undone, leaving the drafts as they were and the order flagged, when it
 * throws, when it leaves the order refused for Send or further billing and it was not before, or when a line leaves one
 * of several drafts for none. `quiet`: an Undo, where nothing is delivered, so there is nothing to flag.
 */
export async function keepDraftsIfItWouldStop<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the caller's tenant transaction
  db: any,
  input: { tenantId: string; orderId: string; draftCount: number; quiet: boolean },
  rebuild: () => Promise<T>,
): Promise<T | null> {
  const { tenantId, orderId, draftCount, quiet } = input;
  const state = async () => {
    const lines: Array<{ id: string }> = await db.orderItem.findMany({
      where: { orderId, status: { not: "CANCELLED" } },
      select: { id: true },
    });
    const billed: Array<{ orderItemId: string }> = await db.invoiceItem.findMany({
      where: {
        orderItemId: { in: lines.map((l) => l.id) },
        invoice: { status: { not: "VOID" } },
      },
      select: { orderItemId: true },
    });
    return {
      offInvoice: lines.length - new Set(billed.map((b) => b.orderItemId)).size,
      refused:
        !!(await judgeOrderForIssue(db, tenantId, orderId)) ||
        (await invoicesNeedReview(db, orderId, { onlyWhenRemainder: true })),
    };
  };
  const before = await state();
  await db.$executeRaw`SAVEPOINT delivery_rebuild`;
  try {
    const out = await rebuild();
    const after = await state();
    if (
      (after.refused && !before.refused) ||
      (draftCount > 1 && after.offInvoice > before.offInvoice)
    )
      throw new Error("the restated drafts would block the next step");
    await db.$executeRaw`RELEASE SAVEPOINT delivery_rebuild`;
    return out;
  } catch (err) {
    await db.$executeRaw`ROLLBACK TO SAVEPOINT delivery_rebuild`;
    logger.warn(`Order ${orderId}: drafts left as they were (${(err as Error)?.message})`);
    if (!quiet) await flagUnplacedLines(db, orderId, DRAFT_NOT_RESTATED_KIND);
    return null;
  }
}
