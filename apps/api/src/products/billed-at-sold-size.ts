import {
  firstChangeAfter,
  historyOfPlain,
  isPlainLine,
  ownPackAt,
  ownPacksOf,
} from "./pack-history";

type BilledRow = {
  id?: string;
  orderItemId?: string | null;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
};

/**
 * A full-list save writes its order lines again: until it is saved the bill rows name none, so their sizes are read before.
 * W-3068: `billedAtSoldSize` itself says them, for every row, so the two can't differ.
 */
const replaced = new WeakMap<object, Map<string, number>>();
export async function keepSoldSizes(tx: any, lines: any[]): Promise<void> {
  const changed = await ownPacksOf(tx, lines);
  if (changed.size === 0) return;
  const rows: any[] = await tx.invoiceItem.findMany({
    where: { orderItemId: { in: [...changed.keys()].map((li) => li.id) }, boxes: null },
    select: { id: true, orderItemId: true, unitsPerBox: true },
  });
  const stored = new Map(rows.map((r) => [r.id, r.unitsPerBox]));
  await billedAtSoldSize(tx, rows);
  const sized = rows.filter((r) => r.unitsPerBox !== stored.get(r.id));
  replaced.set(tx, new Map(sized.map((r) => [r.id, r.unitsPerBox])));
}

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
  const kept = replaced.get(db);
  for (const r of rows) r.unitsPerBox = kept?.get(r.id!) ?? r.unitsPerBox;
  const packed = rows.filter((r) => r.orderItemId && r.boxes == null);
  if (packed.length === 0) return;
  const lines: any[] = await db.orderItem.findMany({
    where: { id: { in: packed.map((r) => r.orderItemId) }, unitsPerBox: null, boxes: null },
    select: {
      id: true,
      orderId: true,
      productId: true,
      createdAt: true,
      boxes: true,
      pieces: true,
      unitsPerBox: true,
      unitLabel: true,
    },
  });
  for (const [li, changes] of await historyOfPlain(db, lines, isPlainLine, true)) {
    const first = changes[firstChangeAfter(changes, li.createdAt)];
    if (!first) continue;
    const packNow = changes[changes.length - 1].to > 1;
    const emptied = changes.some((c) => c.to === 1);
    const mine = packed.filter((row) => row.orderItemId === li.id);
    const own = ownPackAt(changes, li.createdAt)!;
    // billed with the pack empty, after a line of the order sold in another size: a pack is no single then
    const { orderId, productId } = li;
    const beside: any[] =
      own > 1 && !packNow && mine.some((r) => r.unitsPerBox == null)
        ? await db.orderItem.findMany({
            where: {
              orderId,
              productId,
              unitsPerBox: null,
              boxes: null,
              createdAt: { lt: li.createdAt },
            },
            select: { createdAt: true },
          })
        : [];
    const twoSizes = beside.some((l) => (ownPackAt(changes, l.createdAt) ?? 1) !== own);
    for (const r of mine) {
      const stored = r.unitsPerBox;
      const follows =
        stored == null
          ? packNow || twoSizes
          : stored > 1 || first.from === 1 || (packNow && emptied);
      if (follows) r.unitsPerBox = own;
    }
  }
}
