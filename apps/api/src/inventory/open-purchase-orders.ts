import type { OpenPurchaseOrdersFigure } from "@routeflow/types";
import { tenantPeriod } from "../common/calendar-date";
import type { PrismaService } from "../prisma/prisma.service";

type Db = ReturnType<PrismaService["forTenant"]>;

/** W-1980: counts only, never amounts. Open = SENT + PARTIAL; late = open with `expectedDate` (a calendar stamp) before the tenant's today. */
export async function readOpenPurchaseOrders(
  db: Db,
  zone: string | null,
  now: Date = new Date(),
): Promise<OpenPurchaseOrdersFigure> {
  const open = { status: { in: ["SENT", "PARTIAL"] as ("SENT" | "PARTIAL")[] } };
  const todayStamp = tenantPeriod("today", zone, now).days.gte;
  const [openCount, late, drafts] = await Promise.all([
    db.purchaseOrder.count({ where: open }),
    db.purchaseOrder.count({ where: { ...open, expectedDate: { lt: todayStamp } } }),
    db.purchaseOrder.count({ where: { status: "DRAFT" } }),
  ]);
  return { open: openCount, late, drafts };
}
