import type { PrismaService } from "../prisma/prisma.service";

interface Candidate {
  id: string;
  status: string;
  receivedDate: Date | null;
  purchaseOrderId: string | null;
  items: ReadonlyArray<{ productId: string | null }>;
}

/**
 * W-3320: the bills whose goods left stock when they went back to draft and are still out: put back (the log row
 * says so), not received since, and able to move stock at all. One read, none when no bill can qualify.
 */
export async function takenOutOfStock(
  prisma: PrismaService,
  bills: ReadonlyArray<Candidate>,
): Promise<Set<string>> {
  const ids = bills
    .filter(
      (b) =>
        !b.receivedDate &&
        b.status !== "VOID" &&
        b.status !== "RECEIVED" &&
        !b.purchaseOrderId &&
        !!b.items?.some((i) => !!i.productId),
    )
    .map((b) => b.id);
  if (!ids.length) return new Set();
  const tenantId = prisma.getTenantId();
  if (!tenantId) return new Set();
  const rows = await prisma.auditLog.findMany({
    where: {
      tenantId,
      entityType: "VendorBill",
      entityId: { in: ids },
      action: "supplier-bill.reverted",
    },
    select: { entityId: true },
  });
  return new Set(rows.map((r) => r.entityId as string));
}

export const markTakenOut = <B extends { id: string }>(bill: B, out: ReadonlySet<string>) =>
  out.has(bill.id) ? { ...bill, takenOutOfStock: true } : bill;
