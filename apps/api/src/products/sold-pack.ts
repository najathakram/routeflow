import {
  countsUnits,
  firstChangeAfter,
  historyOfPlain,
  isPlainLine,
  ownPackAt,
  type DatedLine,
  type PackChange,
} from "./pack-history";

/**
 * W-3068: the pack a regulated PLAIN line was SOLD in, for its tax per piece and its row in the state report. It is the pack
 * from before the first recorded change after the line. Not `ownPack` (pack-history.ts): that one also counts a later "these
 * were boxes" answer, which moves the shelf and not what the customer was charged for. It travels as `soldPack`, never as
 * `unitsPerBox`, so nothing reads it as a pack the line stored. No recorded change: unset, today's pack.
 * `shelfPack` beside it is that own pack: what an invoice row stores, and what returns and the stock count in.
 * Every caller reads today's pack BEFORE this (pack-history.ts says why).
 */
type SoldLine = DatedLine & {
  trackedCategoryId?: string | null;
  soldPack?: number;
  shelfPack?: number;
};

const SIZE_FIELDS = { unitsPerBox: true, boxes: true, pieces: true, unitLabel: true };

const mark = (li: SoldLine, changes: PackChange[], at: Date | string): void => {
  li.soldPack = changes[firstChangeAfter(changes, at)]?.from;
  li.shelfPack = ownPackAt(changes, at) ?? undefined;
};

/** Puts `soldPack` on the order lines whose pack changed since. In place; returns the same lines. */
export async function markSoldPack<L extends SoldLine>(db: any, lines: L[]): Promise<L[]> {
  const taxed = lines.filter((li) => li.trackedCategoryId);
  for (const [li, changes] of await historyOfPlain(db, taxed)) mark(li, changes, li.createdAt!);
  return lines;
}

/**
 * The same for stored invoice lines: sold when their order line was. A line with no order line is sold on its own date, held
 * against the change's: `linesUntil` is the newest ORDER line's. A line that stored a pack was sold in it, unless it is only
 * the shelf size of a plain order line (a "these were boxes" answer).
 */
export async function markInvoiceSoldPack<I extends SoldLine & { orderItemId?: string | null }>(
  db: any,
  items: I[],
): Promise<I[]> {
  const found = await historyOfPlain(
    db,
    items.filter((it) => it.trackedCategoryId),
    countsUnits,
  );
  const where = { id: { in: found.flatMap(([it]) => it.orderItemId ?? []) } };
  const select = { id: true, createdAt: true, ...SIZE_FIELDS };
  const orderLines: any[] = where.id.in.length
    ? await db.orderItem.findMany({ where, select })
    : [];
  const lineOf = new Map<string, any>(orderLines.map((l) => [l.id, l]));
  for (const [it, all] of found) {
    const line = lineOf.get(it.orderItemId ?? "");
    const changes = line ? all : all.map((c) => ({ ...c, linesUntil: null }));
    mark(it, changes, line?.createdAt ?? it.createdAt!);
    const onlyShelf = line && isPlainLine(line) && it.soldPack !== it.shelfPack;
    if (it.unitsPerBox != null && !onlyShelf) it.soldPack = it.shelfPack = undefined;
  }
  return items;
}

/**
 * After a "these were boxes" answer one piece in the state report is `shelfPack / soldPack` pieces on the shelf, which a
 * recorded return counts in. By sale row id, for the rows booked at the pack they were sold in (`shapes`: their stored lines).
 */
export async function shelfPiecesPerSold(
  db: any,
  sales: readonly any[],
  shapes: ReadonlyMap<string, { line: object | null; productId: string | null }>,
): Promise<Map<string, number>> {
  const lines = sales.flatMap((s) => {
    const shape = shapes.get(s.id);
    return shape?.line ? [{ ...s, ...shape.line, productId: shape.productId }] : [];
  });
  await markInvoiceSoldPack(db, lines);
  const atSold = lines.filter(
    (l) => l.shelfPack > l.soldPack && Number(l.unitBasisQty) === Number(l.qty) * l.soldPack,
  );
  return new Map(atSold.map((l) => [l.id, l.shelfPack / l.soldPack]));
}
