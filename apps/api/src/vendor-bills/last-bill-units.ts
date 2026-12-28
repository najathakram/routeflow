import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { billLinePieceView } from "@routeflow/pricing";
import type { LastBilledPrice, LastBilledUnit } from "@routeflow/types";
import { tenantTimeZone } from "../common/tenant-time-zone";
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
  const received = receivedLines(prisma, supplierId);
  const rows = await prisma.$queryRaw<
    { productId: string; packSize: number | null; unitLabel: string | null; unitCost: unknown }[]
  >(Prisma.sql`
    SELECT DISTINCT ON (i."productId") i."productId", i."packSize", i."unitLabel", i."unitCost"
    FROM "VendorBillItem" i
    JOIN "VendorBill" b ON b."id" = i."vendorBillId"
    WHERE ${received}
      AND i."productId" IN (${Prisma.join(ids)})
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

/**
 * W-3053: what this supplier last charged per product and case size, exactly as billed. "Last" is by the bill's date,
 * never later than the business's day of its receipt, so an old paper entered late or a wrong year does not win; on
 * one bill, the larger quantity. Free, discount and lot lines do not count.
 */
export async function lastBilledPrices(
  prisma: PrismaService,
  supplierId: string,
): Promise<LastBilledPrice[]> {
  if (!supplierId) throw new BadRequestException("supplierId is required.");
  const received = receivedLines(prisma, supplierId);
  const zone = (await tenantTimeZone(prisma)) ?? "UTC";
  const rows = await prisma.$queryRaw<
    { productId: string; packSize: number | null; unitCost: unknown; billedOn: Date }[]
  >(Prisma.sql`
    SELECT DISTINCT ON (i."productId", k.pack) i."productId", k.pack AS "packSize", i."unitCost",
      LEAST(b."billDate", date_trunc('day', b."receivedDate" AT TIME ZONE 'UTC' AT TIME ZONE ${zone}::text)) AS "billedOn"
    FROM "VendorBillItem" i
    JOIN "VendorBill" b ON b."id" = i."vendorBillId"
    CROSS JOIN LATERAL (
      SELECT CASE WHEN i."packSize" >= 1 THEN i."packSize" WHEN i."unitLabel" IS NOT NULL THEN 1 END AS pack
    ) k
    WHERE ${received}
      AND i."productId" IS NOT NULL
      AND i."unitCost" > 0
      AND i."qty" > 0
      AND NOT (i."unitLabel" IS NOT NULL AND COALESCE(i."packSize", 0) > 1)
    ORDER BY i."productId", k.pack, "billedOn" DESC, b."receivedDate" DESC, i."qty" DESC, i."id" DESC
  `);
  return rows.map((r) => ({
    ...r,
    unitCost: Number(r.unitCost),
    billedOn: r.billedOn.toISOString(),
  }));
}

/** The lines `i` of bills `b` both reads count: this tenant's and supplier's, received, not void, no split line. */
function receivedLines(prisma: PrismaService, supplierId: string) {
  const tenantId = prisma.getTenantId();
  if (!tenantId) throw new BadRequestException("No tenant in this request.");
  return Prisma.sql`
      b."tenantId" = ${tenantId}
      AND b."supplierId" = ${supplierId}
      AND b."status" <> 'VOID'
      AND b."receivedDate" IS NOT NULL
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
  `;
}
