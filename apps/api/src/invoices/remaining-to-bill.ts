import { attachToShare } from "../orders/line-discounts";
import { BadRequestException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { isInvoiceLed, type InvoiceLedConfig } from "./invoice-led";
import type { TxOrClient } from "../prisma/prisma.service";
import {
  basisFromRows,
  billableQtyFromBasis,
  deliveredBasisByLine,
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

/** W-2938, switch on: nothing left on any line because of what was delivered: one plain sentence, not a per-line one. */
export async function assertDeliveryLeft(
  { lineItems: lines, tenantId }: { lineItems: any[]; tenantId: string | null },
  basis: DeliveredBasis,
  featureConfig: InvoiceLedConfig,
): Promise<void> {
  if (lines.some((li) => remainingToBill(li, basis, "evidence") > 0.001)) return;
  const short = lines.some((li) => billableQtyFromBasis(li, basis) < Number(li.qty));
  if (short && (await isInvoiceLed(featureConfig, tenantId)))
    throw new BadRequestException({
      code: API_ERROR_CODES.ORDER_DELIVERED_ALL_INVOICED,
      message: "Everything delivered on this order is already invoiced.",
    });
}

/** W-2938, switch on: each billed line's delivered-capped remaining, so Split is offered only when it would work. One read for all `orders`, of one business. */
export async function attachToBill(
  db: TxOrClient,
  orders: any[],
  role: string,
  featureConfig: InvoiceLedConfig,
): Promise<void> {
  if (role === "CUSTOMER") return;
  const billed = orders.filter((o) => o.lineItems?.some((li: any) => Number(li.invoicedQty) > 0));
  if (!billed.length) return;
  await attachToShare(
    db,
    billed.flatMap((o) => o.lineItems),
  ); // W-3647
  if (!(await isInvoiceLed(featureConfig, billed[0].tenantId))) return;
  const basis = await deliveredBasisByLine(db, { in: billed.map((o) => o.id) });
  for (const o of billed)
    for (const li of o.lineItems) li.toBill = remainingToBill(li, basis, "evidence");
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
