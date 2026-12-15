import {
  basisFromRows,
  billableQtyFromBasis,
  evidenceOrigin,
  type DeliveredBasis,
} from "./delivered-basis-by-line";

/** W-2168: the lines a driver wrote evidence for (the same set as orders/route-held-lines.ts). */
export function routeOriginLineIds(
  rows: ReadonlyArray<{
    orderItemId: string | null;
    type: string;
    quantityDelivered: unknown;
    routeRunStopId?: string | null;
    driverId?: string | null;
  }>,
): Set<string> {
  return new Set(
    rows
      .filter((m) => evidenceOrigin(m) === "route")
      .flatMap((m) => (m.orderItemId ? [m.orderItemId] : [])),
  );
}

/**
 * W-2168: what is still to bill on one order line, in ONE place. `evidence` = min(qty, delivered) on every evidenced
 * line (Generate Invoice, partial create). `routeHeld` = the same only where a driver wrote the figure (the office
 * "Delivered" keeps it, SA-978 §1); every other line bills `qty`. Both less what is already invoiced.
 */
export function remainingToBill(
  li: { id: string; qty: unknown; invoicedQty?: unknown },
  basis: DeliveredBasis,
  scope: "evidence" | "routeHeld",
  routeLines: ReadonlySet<string> = new Set(),
): number {
  const billable =
    scope === "evidence" || routeLines.has(li.id)
      ? billableQtyFromBasis(li, basis)
      : Number(li.qty ?? 0);
  return billable - Number(li.invoicedQty ?? 0);
}

/** The order's evidence rows folded once for the `routeHeld` scope (no read on the hand-over: it bills qty). */
export async function readRouteHeldBasis(
  db: { deliveryMutation: { findMany: (args: any) => Promise<any[]> } },
  orderId: string,
  tenantId: string | null,
  handOver = false,
): Promise<{ basis: DeliveredBasis; routeLines: Set<string> }> {
  const rows = handOver
    ? []
    : await db.deliveryMutation.findMany({
        where: { orderId, ...(tenantId ? { tenantId } : {}) },
        select: {
          orderItemId: true,
          type: true,
          quantityDelivered: true,
          routeRunStopId: true,
          driverId: true,
        },
      });
  return { basis: basisFromRows(rows), routeLines: routeOriginLineIds(rows) };
}
