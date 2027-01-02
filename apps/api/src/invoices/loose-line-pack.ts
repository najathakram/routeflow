import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { pricedAtOf } from "../orders/priced-at";

/** A line that says only how many: no unit label, no boxes, no pieces. */
export const isBareCount = (l: any): boolean =>
  !l.unitLabel?.trim() && l.boxes == null && l.pieces == null;

/** W-3985: a bare count billed in single pieces. Its stored 1 says how it was counted; it is no box size. */
export const countsSingles = (l: any): boolean => isBareCount(l) && Number(l.unitsPerBox) === 1;

/** Live since then: every change of a box size has its row (W-3965), a size typed as 1 too. Older lines stay as they were. */
export const SIZES_MARKED_SINCE = new Date("2027-01-03T00:00:00Z");

const { PRODUCT_PACK_INTRODUCED, PRODUCT_BOX_SIZE_ONE, ...ACTIONS } = AUDIT_ACTIONS;
const SIZES: string[] = [ACTIONS.PRODUCT_BOX_SIZE_CHANGED, ACTIONS.PRODUCT_PRICES_PER_PIECE];
const isIntro = (r: any) => r.action === PRODUCT_PACK_INTRODUCED;
const marked = (l: any) =>
  l.createdAt >= SIZES_MARKED_SINCE && pricedAtOf(l)! >= SIZES_MARKED_SINCE;

/**
 * The size rows and first-size answers of a line's product, oldest first, in one query. None when it once had a size of 1:
 * those bills store a 1 without this rule too, so nothing tells whose it is.
 */
async function sizeRowsOf(db: any, lines: any[]): Promise<(l: any) => any[] | undefined> {
  const rows: any[] = await db.auditLog.findMany({
    where: {
      entityType: "Product",
      entityId: { in: [...new Set(lines.map((l) => l.productId))] },
      action: { in: [PRODUCT_PACK_INTRODUCED, PRODUCT_BOX_SIZE_ONE, ...SIZES] },
    },
    orderBy: { createdAt: "asc" },
    select: { entityId: true, action: true, createdAt: true, meta: true },
  });
  const wasOne = (r: any) => r.action === PRODUCT_BOX_SIZE_ONE || (isIntro(r) && r.meta.from === 1);
  return (l) => {
    const own = rows.filter((r) => r.entityId === l.productId);
    return own.some(wasOne) ? undefined : own;
  };
}

/** W-4009: the order lines among these whose count is in single pieces. */
export async function countedInPieces(db: any, where: object): Promise<string[]> {
  const include = { product: { select: { unitsPerBox: true } } };
  const lineItems: any[] = await db.orderItem.findMany({ where, include });
  await withLoosePacks(db, { lineItems });
  return lineItems.flatMap((l) => (l.sizeKnown && l.product.unitsPerBox === 1 ? l.id : []));
}

/** The bill lines whose stored 1 is this rule's own, before an invoice save. */
export async function ownSingles(db: any, rows: any[]): Promise<Set<string>> {
  const ones = rows.filter((r) => r.productId && countsSingles(r) && marked(r));
  const of = ones.length ? await sizeRowsOf(db, ones) : () => undefined;
  return new Set(ones.filter(of).map((r) => r.id));
}

/** Staff read: the size such a line takes once its price changes, so the edit page shows the tax the save will store. */
export async function stampNewPricePack(db: any, rows: any[]): Promise<void> {
  const ones = await ownSingles(db, rows);
  for (const r of rows) if (ones.has(r.id)) r.packAtNewPrice = r.product?.unitsPerBox ?? null;
}

/** Billed in single pieces at this price: a later Boxes answer doesn't turn a bill's pieces into boxes. */
const billedSingle = (db: any, l: any) =>
  db.invoiceItem.findFirst({
    where: {
      ...{ orderItemId: l.id, unitPrice: l.unitPrice, unitLabel: null, boxes: null, pieces: null },
      ...{ unitsPerBox: 1, invoice: { status: { not: "VOID" } } },
    },
    select: { id: true },
  });

/**
 * W-3985: a count is in the unit its price was chosen for. A bare count priced while its product had no box size is billed in
 * single pieces (1), whatever size came later. Today's size, as before: a size that was there, a Boxes answer, no answer, a line
 * from before the size rows, a product once stored with a size of 1. `sizeKnown`: a 1 on the bill is judged again, never kept.
 */
export async function withLoosePacks(db: any, order: any): Promise<any> {
  const sized = (l: any) => l.unitsPerBox == null && Number(l.product?.unitsPerBox) > 1;
  const lines = (order?.lineItems ?? []).filter(
    (l: any) => l.productId && isBareCount(l) && sized(l) && marked(l),
  );
  if (!lines.length) return order;
  const of = await sizeRowsOf(db, lines);
  for (const line of lines) {
    const since = of(line)?.filter((r) => r.createdAt > pricedAtOf(line)!);
    if (!since) continue;
    if (since.some((r) => r.meta.reading === "box") && !(await billedSingle(db, line))) continue;
    line.sizeKnown = true;
    const first = since.find((r) => SIZES.includes(r.action));
    const single = first?.meta.from === 1 && first.meta.prices !== "box" && since.some(isIntro);
    if (single) line.product = { ...line.product, unitsPerBox: 1 }; // a copy: two lines may share one product row
  }
  return order;
}

/** The order lines with that 1 as their own size: what their tax counts, and what the order pages show and send. */
export async function withOwnSingles<T>(db: any, lines: T[] = []): Promise<T[]> {
  const { lineItems } = await withLoosePacks(db, { lineItems: lines.map((l) => ({ ...l })) });
  return lines.map((l, i) =>
    lineItems[i].sizeKnown && lineItems[i].product.unitsPerBox === 1 ? { ...l, unitsPerBox: 1 } : l,
  );
}
