import { firstChangeAfter, historyOfPlain, ownPackAt } from "./pack-history";

type BilledRow = {
  orderItemId?: string | null;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
};

/**
 * W-3008: an invoice row stores the pack its product had when it was BILLED. 4 singles, billed after the product became a pack
 * of 24, read as 96 pieces, so one piece back was credited 1/24 of its price. Here such a row gets the size its plain order line
 * was sold in (pack-history.ts), before a return counts or prices it. In place, in memory only. A row with no order line stays
 * as it is. W-3068: a stored 1 is a size too, when the history says so: after a "these were boxes" answer that one counts 24 on
 * the shelf. A row billed while the pack was empty takes the line's size once there is a pack again.
 */
export async function billedAtSoldSize<R extends BilledRow>(
  db: any,
  rows: readonly R[],
): Promise<void> {
  const packed = rows.filter((r) => r.orderItemId && r.boxes == null);
  if (packed.length === 0) return;
  const lines: any[] = await db.orderItem.findMany({
    where: { id: { in: packed.map((r) => r.orderItemId) }, unitsPerBox: null, boxes: null },
    select: {
      id: true,
      productId: true,
      createdAt: true,
      boxes: true,
      pieces: true,
      unitsPerBox: true,
      unitLabel: true,
    },
  });
  for (const [li, changes] of await historyOfPlain(db, lines)) {
    const first = changes[firstChangeAfter(changes, li.createdAt)];
    if (!first) continue;
    const packNow = changes[changes.length - 1].to > 1;
    const emptied = changes.some((c) => c.to === 1);
    for (const r of packed.filter((row) => row.orderItemId === li.id)) {
      const stored = r.unitsPerBox;
      const follows =
        stored == null ? packNow : stored > 1 || first.from === 1 || (packNow && emptied);
      if (follows) r.unitsPerBox = ownPackAt(changes, li.createdAt);
    }
  }
}
