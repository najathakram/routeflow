import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { billLinePieceView } from "@routeflow/pricing";
import type { LastBilledUnit } from "@routeflow/types";
import type { PrismaService } from "../prisma/prisma.service";

export const LAST_UNITS_MAX_PRODUCTS = 200;

/**
 * W-2213: the unit a supplier last billed each product in, read from bills, never stored (no writer,
 * so a reverted or void bill drops out by construction). One bounded read for the whole page:
 * `DISTINCT ON ("productId")` newest first (bill received date, line createdAt, id), scoped by the
 * PARENT bill's tenant because `VendorBillItem.tenantId` is NULL on older rows. Only a line that says its
 * unit counts (Box of N: no label, pack above 1; Piece: a label, no pack) on a received, non-void bill;
 * lots and split children are skipped. A line counts as received when `qtyReceived` > 0, or when it is
 * NULL on a bill with no tracked line at all (received before per-line tracking, as `lineReceivedQty` reads
 * it); a never-received line of a partly received bill does not count. Indexes: VendorBillItem(productId),
 * VendorBill(supplierId) and (tenantId); no new index.
 */
export async function lastBilledUnits(
  prisma: PrismaService,
  supplierId: string,
  productIds: string[],
): Promise<LastBilledUnit[]> {
  const ids = [...new Set(productIds.filter(Boolean))];
  if (!supplierId || ids.length === 0) {
    throw new BadRequestException("supplierId and productIds are required.");
  }
  if (ids.length > LAST_UNITS_MAX_PRODUCTS) {
    throw new BadRequestException(`Ask for at most ${LAST_UNITS_MAX_PRODUCTS} products at a time.`);
  }
  const tenantId = prisma.getTenantId();
  if (!tenantId) throw new BadRequestException("No tenant in this request.");
  const rows = await prisma.$queryRaw<
    { productId: string; packSize: number | null; unitLabel: string | null; unitCost: unknown }[]
  >(Prisma.sql`
    SELECT DISTINCT ON (i."productId") i."productId", i."packSize", i."unitLabel", i."unitCost"
    FROM "VendorBillItem" i
    JOIN "VendorBill" b ON b."id" = i."vendorBillId"
    WHERE b."tenantId" = ${tenantId}
      AND b."supplierId" = ${supplierId}
      AND b."status" <> 'VOID'
      AND b."receivedDate" IS NOT NULL
      AND i."productId" IN (${Prisma.join(ids)})
      AND i."familyGroupId" IS NULL
      AND (
        i."qtyReceived" > 0
        OR (
          i."qtyReceived" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM "VendorBillItem" s
            WHERE s."vendorBillId" = b."id" AND s."qtyReceived" IS NOT NULL
          )
        )
      )
      AND (
        (i."unitLabel" IS NULL AND i."packSize" > 1)
        OR (i."unitLabel" IS NOT NULL AND (i."packSize" IS NULL OR i."packSize" <= 1))
      )
    ORDER BY i."productId", b."receivedDate" DESC, i."createdAt" DESC, i."id" DESC
  `);
  return rows.map((r) => ({
    productId: r.productId,
    packSize: r.packSize,
    unitLabel: r.unitLabel,
    pieceCost: billLinePieceView({ ...r, qty: 1, unitCost: Number(r.unitCost) }).pieceCost,
  }));
}
