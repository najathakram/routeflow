/**
 * B1659 (PR-C1 F1, moved here for the owner report): THE one rule that pairs an invoice line to a live order line. The
 * "Update from order" plan, its sibling-line check and the read-only owner report all use it, so a plain-node script can
 * import it from the package (the orderLineTest precedent). PURE: no reads, no writes.
 *
 * A live link first; else exactly one live order line of the same product, or for a product-less line exactly one live
 * custom line of the same name (`lineNameKey`). Two or more hits are `ambiguous` (never attributed); an NSF line
 * pairs with nothing.
 */

import { lineNameKey } from "./order-line-test";

export interface PairInvoiceLine {
  productId?: string | null;
  description?: string | null;
  orderItemId?: string | null;
  nsf?: boolean;
}

export interface PairOrderLine {
  id: string;
  productId?: string | null;
  /** A custom line's name (product-less order line). */
  name?: string | null;
}

/** The live order lines an unlinked invoice line could be: the same product, or for a product-less line the same custom name. */
export function candidatesOf<T extends PairOrderLine>(
  it: Pick<PairInvoiceLine, "productId" | "description">,
  order: ReadonlyArray<T>,
): T[] {
  return it.productId
    ? order.filter((o) => o.productId === it.productId)
    : order.filter((o) => !o.productId && lineNameKey(o.name) === lineNameKey(it.description));
}

export function pairOf(
  it: Pick<PairInvoiceLine, "productId" | "description" | "orderItemId" | "nsf">,
  order: ReadonlyArray<PairOrderLine>,
  live: ReadonlySet<string>,
): { id: string | null; ambiguous: boolean } {
  if (it.nsf) return { id: null, ambiguous: false };
  if (it.orderItemId && live.has(it.orderItemId)) return { id: it.orderItemId, ambiguous: false };
  const hits = candidatesOf(it, order);
  return { id: hits.length === 1 ? hits[0].id : null, ambiguous: hits.length > 1 };
}

/** Same pack, where a missing pack on either side agrees with anything. */
export const samePack = (a: number | null | undefined, b: number | null | undefined): boolean =>
  a == null || b == null || a === b;
