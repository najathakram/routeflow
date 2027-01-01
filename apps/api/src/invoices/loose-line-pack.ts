import { orderStockReference } from "../orders/order-stock";
import { pricedAtOf } from "../orders/priced-at";
import { packIntrosByProduct } from "../products/pack-intro-undo";

/** A line that says only how many: no unit label, no boxes, no pieces. */
export const isBareCount = (l: any): boolean =>
  !l.unitLabel?.trim() && l.boxes == null && l.pieces == null;

/** W-3985: a bare count billed in single pieces. Its stored 1 says how it was counted; it is no box size. */
export const countsSingles = (l: any): boolean => isBareCount(l) && Number(l.unitsPerBox) === 1;

const sum = (rows: any[], of: (r: any) => unknown) => rows.reduce((n, r) => n + Number(of(r)), 0);

/**
 * W-3985: a line sold as a bare count, and priced, before its product's first box size still counts single pieces: it is
 * billed at 1, never at the size set since. Today's size, as before: a Boxes answer, no answer on record, or an order
 * whose own stock rows do not show pieces (at least twice the count left: boxes, of a size cleared since; or no rows).
 */
export async function withLoosePacks(db: any, order: any): Promise<any> {
  const idsOf = (lines: any[]) => [...new Set<string>(lines.map((l) => l.productId))];
  const bare = (order?.lineItems ?? []).filter(
    (l: any) =>
      l.productId && isBareCount(l) && l.unitsPerBox == null && Number(l.product?.unitsPerBox) > 1,
  );
  if (!bare.length) return order;
  const answers = await packIntrosByProduct(db, idsOf(bare));
  const since = (l: any) => (answers.get(l.productId) ?? []).filter((a) => a.at > pricedAtOf(l)!);
  const loose = bare.filter(
    (l: any) => since(l).length && since(l).every((a) => a.reading !== "box"),
  );
  if (!loose.length) return order;
  const left = await db.stockMovement.findMany({
    where: {
      reference: orderStockReference(order.id),
      productId: { in: idsOf(loose) },
      quantity: { lt: 0 },
    },
    select: { productId: true, quantity: true, createdAt: true },
  });
  for (const line of loose) {
    const same = (r: any) => r.productId === line.productId;
    const before = left.filter((m: any) => same(m) && m.createdAt <= since(line)[0].at);
    const pieces = -sum(before, (m) => m.quantity);
    // a copy: two lines may share one product row
    if (pieces > 0 && pieces < 2 * sum(loose.filter(same), (l) => l.qty))
      line.product = { ...line.product, unitsPerBox: 1 };
  }
  return order;
}
