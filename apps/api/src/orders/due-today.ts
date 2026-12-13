import type { DueTodayFigure } from "@routeflow/types";
import { tenantPeriod } from "../common/calendar-date";
import type { PrismaService } from "../prisma/prisma.service";

type Db = ReturnType<PrismaService["forTenant"]>;

/**
 * W-1980: orders due out on the tenant's today. The day is the run's `scheduledDate` when the order is on a run, else
 * `requestedDeliveryDate` (both calendar stamps, so no zone shift). No day, no count. Counter and pickup orders are left out.
 */
export async function readDueToday(
  db: Db,
  zone: string | null,
  now: Date = new Date(),
): Promise<DueTodayFigure> {
  const day = tenantPeriod("today", zone, now).days;
  const rows = await db.order.findMany({
    where: {
      counterSale: false,
      fulfillPath: { in: ["ROUTE", "SHIP"] },
      status: { notIn: ["DRAFT", "CANCELLED"] },
      OR: [{ routeRun: { scheduledDate: day } }, { routeRunId: null, requestedDeliveryDate: day }],
    },
    select: { status: true, fulfillPath: true, shippedAt: true },
  });
  const refused = rows.filter((o) => o.status === "REFUSED").length;
  const done = rows.filter(
    (o) =>
      o.status === "DELIVERED" ||
      // currently with the carrier: an unmarked order goes back to CONFIRMED and keeps shippedAt
      (o.fulfillPath === "SHIP" && o.status === "OUT_FOR_DELIVERY" && o.shippedAt != null),
  ).length;
  return { due: rows.length, done, refused, toGo: rows.length - done - refused };
}
