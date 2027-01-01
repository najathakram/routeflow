import { boxIntrosIn, packFactor, packIntrosByProduct } from "../products/pack-intro-undo";

/** A line that says only how many: no unit label, no boxes, no pieces. */
export const isBareCount = (l: any): boolean =>
  !l.unitLabel?.trim() && l.boxes == null && l.pieces == null;

/** W-3985: a bare count billed in single pieces. Its stored 1 says how it was counted; it is no box size. */
export const countsSingles = (l: any): boolean => isBareCount(l) && Number(l.unitsPerBox) === 1;

/**
 * W-3985: a line sold as a bare count, before its product's first box size, still counts what it counted that day. Its bill
 * takes the Boxes answers given after the line (none: 1, single pieces), never the size set since. The clock is the line's
 * own date. Only a Boxes answer, or no answer on record: today's size, as before. A size stored on the bill or on the order
 * line wins (`billPackOf`).
 */
export async function withLoosePacks(db: any, order: any): Promise<any> {
  const bare = (order?.lineItems ?? []).filter(
    (l: any) =>
      l.productId && isBareCount(l) && l.unitsPerBox == null && Number(l.product?.unitsPerBox) > 1,
  );
  if (!bare.length) return order;
  const answers = await packIntrosByProduct(db, [
    ...new Set<string>(bare.map((l: any) => l.productId)),
  ]);
  for (const line of bare) {
    const after = (answers.get(line.productId) ?? []).filter((a) => a.at > line.createdAt);
    if (after.every((a) => a.reading === "box")) continue;
    const size = packFactor(boxIntrosIn(after));
    // a live bill of the line without a size is read at today's: another size beside it would refuse a credited line's save
    const billedBare = ({ unitsPerBox, invoice }: any) =>
      unitsPerBox == null && invoice.status !== "VOID";
    if (size > 1 && line.invoiceItems?.some(billedBare)) continue;
    // a copy: two lines may share one product row
    line.product = { ...line.product, unitsPerBox: size };
  }
  return order;
}
