import { firstChangeAfter, historyOfPlain, type DatedLine } from "./pack-history";

/**
 * W-3068: the pack a regulated PLAIN line was SOLD in, for its tax per piece and its row in the state report. It is the pack
 * from before the first recorded change after the line. Not `ownPack` (pack-history.ts): that one also counts a later "these
 * were boxes" answer, which moves the shelf and not what the customer was charged for. It travels as `soldPack`, never as
 * `unitsPerBox`, so nothing reads it as a pack the line stored. No recorded change: unset, today's pack.
 * Every caller reads today's pack BEFORE this (pack-history.ts says why).
 */
type SoldLine = DatedLine & { trackedCategoryId?: string | null; soldPack?: number };

/** Puts `soldPack` on the order lines whose pack changed since. In place; returns the same lines. */
export async function markSoldPack<L extends SoldLine>(db: any, lines: L[]): Promise<L[]> {
  const taxed = lines.filter((li) => li.trackedCategoryId);
  for (const [li, changes] of await historyOfPlain(db, taxed))
    li.soldPack = changes[firstChangeAfter(changes, li.createdAt!)]?.from;
  return lines;
}

/**
 * The same for stored invoice lines without a pack of their own: sold when their order line was. A line with no order line is
 * sold on its own date, held against the change's: `linesUntil` is the newest ORDER line's.
 */
export async function markInvoiceSoldPack<I extends SoldLine & { orderItemId?: string | null }>(
  db: any,
  items: I[],
): Promise<I[]> {
  const found = await historyOfPlain(
    db,
    items.filter((it) => it.trackedCategoryId),
  );
  const ids = found.flatMap(([it]) => (it.orderItemId ? [it.orderItemId] : []));
  const orderLines: { id: string; createdAt: Date }[] = ids.length
    ? await db.orderItem.findMany({
        where: { id: { in: ids } },
        select: { id: true, createdAt: true },
      })
    : [];
  const soldAt = new Map(orderLines.map((l) => [l.id, l.createdAt]));
  for (const [it, all] of found) {
    const at = soldAt.get(it.orderItemId ?? "");
    const changes = at ? all : all.map((c) => ({ ...c, linesUntil: null }));
    it.soldPack = changes[firstChangeAfter(changes, at ?? it.createdAt!)]?.from;
  }
  return items;
}
