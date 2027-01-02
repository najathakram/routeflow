import { NotFoundException } from "@nestjs/common";
import { VendorBillStatus } from "@prisma/client";
import { reconcilePoLines } from "@routeflow/pricing";
import type { PurchaseOrderReconciliation } from "@routeflow/types";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * W-1477 three-way match read: the PO (ordered, received) against its live linked bills (billed).
 * Every figure comes from `reconcilePoLines`; this file only loads and maps rows. Both reads go
 * through `forTenant()`, so another tenant's PO is a 404 and its bill rows can never reach the totals.
 */
export async function loadPoReconciliation(
  prisma: Pick<PrismaService, "forTenant">,
  poId: string,
): Promise<PurchaseOrderReconciliation> {
  const db = prisma.forTenant();
  const po = await db.purchaseOrder.findFirst({
    where: { id: poId },
    select: {
      id: true,
      poNumber: true,
      items: {
        orderBy: { id: "asc" },
        select: {
          productId: true,
          qtyOrdered: true,
          qtyReceived: true,
          unitCost: true,
          totalCost: true,
          packSize: true,
        },
      },
    },
  });
  if (!po) throw new NotFoundException("Purchase order not found");

  const live = await db.vendorBill.findMany({
    where: { purchaseOrderId: po.id, status: { not: VendorBillStatus.VOID } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true,
      billNumber: true,
      status: true,
      taxAmount: true,
      items: {
        orderBy: { id: "asc" },
        select: { productId: true, qty: true, unitCost: true, packSize: true, unitLabel: true },
      },
    },
  });
  const { rows, notOnPo, totals } = reconcilePoLines(
    po.items.map((i) => ({
      productId: i.productId,
      qtyOrdered: i.qtyOrdered.toString(),
      qtyReceived: i.qtyReceived.toString(),
      unitCost: i.unitCost.toString(),
      totalCost: i.totalCost.toString(),
      packSize: i.packSize,
    })),
    // no live bill (none, or VOID): reconcile the PO lines against nothing, so received-not-billed shows
    live
      .flatMap((b) => b.items)
      .map((i) => ({
        productId: i.productId,
        qty: i.qty.toString(),
        unitCost: i.unitCost.toString(),
        packSize: i.packSize,
        unitLabel: i.unitLabel,
      })),
  );
  const bills = live.map((b) => ({
    id: b.id,
    billNumber: b.billNumber,
    status: b.status,
    taxAmount: b.taxAmount == null ? null : Number(b.taxAmount),
  }));
  return {
    poId: po.id,
    poNumber: po.poNumber,
    bill: bills[0] ?? null,
    bills,
    rows,
    notOnPo,
    totals,
  };
}
