import { basisFromRows, type DeliveredBasis } from "../invoices/delivered-basis-by-line";
import { saleRowsByProduct } from "../invoices/correction/sale-revision";
import { loadLiveUnitsPerBoxByProduct } from "./live-pack-map";
import { bookedPieces, type StockLineUnits } from "./order-stock";

type CountLine = { id: string; status?: unknown; qty?: unknown; deliveredQty?: unknown };
type PackedLine = CountLine & StockLineUnits & { productId?: string | null };
const EPS = 0.0005;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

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
    const live = status === "DELIVERED" && l.status !== "CANCELLED" && Number(l.qty) > EPS;
    if (count > EPS || own !== undefined || !live) return { ...l, deliveredQty: count };
    return { ...l, deliveredQty: Number(l.qty), countFromInvoice: true as const };
  });
}

/** The order edit's use of the rule (the translator, the engine, the order page): only a line with no count on an invoice-led DELIVERED sale changes. */
export async function heldWithCounts<T extends CountLine>(
  db: { deliveryMutation: { findMany(args: any): Promise<any[]> } },
  order: { id: string; status: string },
  held: readonly T[],
  invoiceLed: () => Promise<boolean>,
): Promise<Array<T & { countFromInvoice?: true }>> {
  const uncounted = (l: T) => l.status !== "CANCELLED" && !(Number(l.deliveredQty ?? 0) > 0);
  if (order.status !== "DELIVERED" || !held.some(uncounted) || !(await invoiceLed()))
    return [...held];
  const rows = await db.deliveryMutation.findMany({
    where: { orderId: order.id },
    select: { orderItemId: true, type: true, quantityDelivered: true },
  });
  const counted = withDeliveredCounts(held, basisFromRows(rows), order.status);
  return held.map((l, n) => (uncounted(l) ? counted[n] : l));
}

/**
 * W-2598: goods go back only up to what the sale's stock rows took. Per product, the pieces the live lines book beyond those
 * rows (an imported sale: all of them) stay off the shelf first. The answer keeps that much of one line's credit, in the
 * line's own unit, and is 0 for every sale whose rows match its lines.
 */
export async function untakenKeeper(tx: any, orderId: string, held: readonly PackedLine[]) {
  const taken = await saleRowsByProduct(tx, orderId);
  const live = held.filter((l) => l.productId && l.status !== "CANCELLED");
  const packs = await loadLiveUnitsPerBoxByProduct(
    tx,
    live.map((l) => l.productId!),
  );
  const booked = (l: PackedLine) => bookedPieces([l as any], [], packs.get(l.productId!)).before;
  const untaken = new Map(taken);
  for (const l of live) untaken.set(l.productId!, (untaken.get(l.productId!) ?? 0) + booked(l));
  return (l: PackedLine, credit = booked(l)): number => {
    const left = untaken.get(l.productId ?? "") ?? 0;
    const keep = Math.min(credit, left);
    if (keep <= EPS) return 0;
    untaken.set(l.productId!, left - keep);
    return r3((keep * Math.max(Number(l.qty), Number(l.deliveredQty ?? 0))) / booked(l));
  };
}
