import { deliveredBasisByLine, type DeliveredBasis } from "../invoices/delivered-basis-by-line";

type CountLine = { id: string; status?: unknown; qty?: unknown; deliveredQty?: unknown };
const EPS = 0.0005;

/**
 * W-2598: the ONE rule for a line's delivered figure on an invoice-led sale. The count on record (the column or the line's
 * delivery rows, the larger) when there is one; else, on a DELIVERED order, the billed quantity, marked `countFromInvoice`.
 * A line whose rows say 0 (refused at the door) has a count. The caller has already asked whether the sale is invoice-led.
 */
export function withDeliveredCounts<T extends CountLine>(
  lines: readonly T[],
  basis: DeliveredBasis,
  status: string,
): Array<T & { countFromInvoice?: true }> {
  return lines.map((l) => {
    const own = basis.byLineId.get(l.id);
    const count = Math.max(Number(l.deliveredQty ?? 0), own ?? 0);
    const live = l.status !== "CANCELLED" && Number(l.qty) > EPS;
    if (status !== "DELIVERED" || count > EPS || own !== undefined || !live)
      return { ...l, deliveredQty: count };
    const from = basis.raisedFrom?.get(l.id) ?? Infinity; // W-3234: raised after delivery: what left before the raise
    return { ...l, deliveredQty: Math.min(Number(l.qty), from), countFromInvoice: true as const };
  });
}

/** The order edit's use of the rule (the translator, the engine, the order page): only a line with no count on an invoice-led DELIVERED sale changes. */
export async function heldWithCounts<T extends CountLine>(
  db: Parameters<typeof deliveredBasisByLine>[0],
  order: { id: string; status: string },
  held: readonly T[],
  invoiceLed: () => Promise<boolean>,
): Promise<Array<T & { countFromInvoice?: true }>> {
  const uncounted = (l: T) => l.status !== "CANCELLED" && !(Number(l.deliveredQty ?? 0) > 0);
  if (order.status !== "DELIVERED" || !held.some(uncounted) || !(await invoiceLed()))
    return [...held];
  const counted = withDeliveredCounts(held, await deliveredBasisByLine(db, order.id), order.status);
  return held.map((l, n) => (uncounted(l) ? counted[n] : l));
}
