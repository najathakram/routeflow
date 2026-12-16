import { BadRequestException } from "@nestjs/common";
import { billLinePieceView } from "@routeflow/pricing";
import type { LastBilledUnit } from "@routeflow/types";
import type { PrismaService } from "../prisma/prisma.service";

export const LAST_UNITS_MAX_PRODUCTS = 200;

/**
 * W-2213: the unit a supplier last billed each product in, read from bills, never stored (no writer,
 * so a reverted or void bill drops out by construction). One query for the whole page. Only a line
 * that says its unit counts (Box of N: no label, pack above 1; Piece: a label, no pack), received
 * (or from before per-line tracking) on a bill that is not void; lots and split children are skipped.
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
  const rows = await prisma.forTenant().vendorBillItem.findMany({
    where: {
      productId: { in: ids },
      familyGroupId: null,
      vendorBill: { supplierId, status: { not: "VOID" }, receivedDate: { not: null } },
      AND: [
        { OR: [{ qtyReceived: { gt: 0 } }, { qtyReceived: null }] },
        {
          OR: [
            { unitLabel: null, packSize: { gt: 1 } },
            { unitLabel: { not: null }, OR: [{ packSize: null }, { packSize: { lte: 1 } }] },
          ],
        },
      ],
    },
    orderBy: [{ vendorBill: { receivedDate: "desc" } }, { createdAt: "desc" }],
    distinct: ["productId"],
    select: { productId: true, packSize: true, unitLabel: true, unitCost: true },
  });
  return rows.map((r) => ({
    productId: r.productId as string,
    packSize: r.packSize,
    unitLabel: r.unitLabel,
    pieceCost: billLinePieceView({ qty: 1, ...r, unitCost: Number(r.unitCost) }).pieceCost,
  }));
}
