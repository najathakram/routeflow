import { toPieces } from "@routeflow/pricing";
import type { RouteFillRateFigure } from "@routeflow/types";
import { addCalendarDays, tenantPeriod, tenantTodayDay } from "../common/calendar-date";
import type { PrismaService } from "../prisma/prisma.service";

// A runtime import from @routeflow/types would die at boot (no-runtime-types-import.spec); pinned to the shared const in the spec.
export const FILL_RATE_WINDOW_DAYS = 30;

type Db = ReturnType<PrismaService["forTenant"]>;

/**
 * W-1980: how much of what route customers ordered was delivered, in pieces. Only DELIVERED orders on a run (SHIP, pickup,
 * counter and off-run hand-overs stamp deliveredQty = qty, so they would always read 100%) whose run day is in the last
 * 30 tenant days. Cancelled lines are out; delivered is capped at ordered (legacy rows, B1050). REFUSED orders sit beside the ratio.
 */
export async function readRouteFillRate(
  db: Db,
  zone: string | null,
  now: Date = new Date(),
): Promise<RouteFillRateFigure> {
  const toDay = tenantTodayDay(zone, now);
  const fromDay = addCalendarDays(new Date(`${toDay}T00:00:00.000Z`), 1 - FILL_RATE_WINDOW_DAYS)
    .toISOString()
    .slice(0, 10);
  const onRun = {
    routeRunId: { not: null },
    fulfillPath: "ROUTE" as const,
    counterSale: false,
    routeRun: { scheduledDate: tenantPeriod({ fromDay, toDay }, zone, now).days },
  };
  const [orders, refused] = await Promise.all([
    db.order.findMany({
      where: { ...onRun, status: "DELIVERED" },
      select: {
        lineItems: {
          where: { status: { not: "CANCELLED" } },
          select: {
            qty: true,
            deliveredQty: true,
            boxes: true,
            pieces: true,
            unitsPerBox: true,
            unitLabel: true,
            product: { select: { unitsPerBox: true } },
          },
        },
      },
    }),
    db.order.count({ where: { ...onRun, status: "REFUSED" } }),
  ]);

  let ordersCounted = 0;
  let ordersInFull = 0;
  let orderedAll = 0;
  let deliveredAll = 0;
  for (const o of orders) {
    let ordered = 0;
    let delivered = 0;
    for (const li of o.lineItems) {
      const pack = li.product?.unitsPerBox;
      const q = toPieces(li, li.qty, pack);
      ordered += q;
      delivered += Math.min(toPieces(li, li.deliveredQty, pack), q);
    }
    if (ordered <= 0) continue;
    ordersCounted++;
    if (delivered >= ordered) ordersInFull++;
    orderedAll += ordered;
    deliveredAll += delivered;
  }
  return {
    ordersInFull,
    ordersCounted,
    ordersShort: ordersCounted - ordersInFull,
    refused,
    itemsPercent: orderedAll > 0 ? Math.round((deliveredAll / orderedAll) * 1000) / 10 : null,
  };
}
