import { sumSignedMoney } from "@routeflow/pricing";
import { PrismaService } from "../prisma/prisma.service";

/**
 * W-1483 P5 (SA-1540 3.7): the landed-cost true-up for units already invoiced. COGS is an estimate read at report
 * time (invoice line x avgCostAfter); `PurchaseOrderChargePosting.toCogs` is the part of a later charge that belongs
 * to stock already sold. `effectiveAt` is a calendar stamp like a defaulted invoice issueDate, so callers pass the
 * SAME fromDate/toDate they give the invoice issueDate filter. Reversals are negative rows: the sum is signed.
 * Empty until the posting writer lands, so with no postings this is 0 and the report is unchanged. W-2036: `productId`
 * narrows it to one product (the product page), on the same window and clock.
 */
export async function landedCostTrueUp(
  db: ReturnType<PrismaService["forTenant"]>,
  {
    from,
    to,
    excludeTobacco = false,
    productId,
  }: { from: Date; to: Date; excludeTobacco?: boolean; productId?: string },
): Promise<number> {
  const rows = await db.purchaseOrderChargePosting.findMany({
    where: {
      effectiveAt: { gte: from, lte: to },
      ...(productId ? { productId } : {}),
      ...(excludeTobacco ? { product: { isTobacco: false } } : {}),
    },
    select: { toCogs: true },
  });
  return sumSignedMoney(rows.map((r) => Number(r.toCogs)));
}
