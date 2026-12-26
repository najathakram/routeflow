import { isPlainLine, ownPacksOf } from "./pack-history";

type BilledRow = {
  id?: string;
  orderItemId?: string | null;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
};

/** A full-list save writes its order lines again: until it is saved the bill rows name none, so their sizes are read before. */
const replaced = new WeakMap<object, Map<string, number>>();
export async function keepSoldSizes(tx: any, lines: any[]): Promise<void> {
  const sizes = new Map([...(await ownPacksOf(tx, lines))].map(([li, size]) => [li.id, size]));
  if (sizes.size === 0) return;
  const where = { orderItemId: { in: [...sizes.keys()] }, boxes: null, unitsPerBox: { gt: 1 } };
  const rows = await tx.invoiceItem.findMany({ where, select: { id: true, orderItemId: true } });
  replaced.set(tx, new Map(rows.map((r: any) => [r.id, sizes.get(r.orderItemId)!])));
}

/**
 * W-3008: an invoice row stores the pack its product had when it was BILLED. 4 singles, billed after the product became a pack
 * of 24, read as 96 pieces, so one piece back was credited 1/24 of its price. Here such a row gets the size its plain order line
 * was sold in (pack-history.ts), before a return counts or prices it. In place, in memory only. A row billed without a
 * pack, or with no order line, stays as it is.
 */
export async function billedAtSoldSize<R extends BilledRow>(
  db: any,
  rows: readonly R[],
): Promise<void> {
  const kept = replaced.get(db);
  for (const r of rows) r.unitsPerBox = kept?.get(r.id!) ?? r.unitsPerBox;
  const packed = rows.filter((r) => r.orderItemId && r.boxes == null && (r.unitsPerBox ?? 1) > 1);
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
  const sizes = new Map<string, number>();
  for (const [li, size] of await ownPacksOf(db, lines.filter(isPlainLine))) sizes.set(li.id, size);
  for (const r of packed) r.unitsPerBox = sizes.get(r.orderItemId!) ?? r.unitsPerBox;
}
