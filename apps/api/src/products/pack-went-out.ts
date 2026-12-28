import { MovementType, Prisma } from "@prisma/client";
import { billLineUnit, roundMoney } from "@routeflow/pricing";
import { billReceiptNote, billReversalTargetId } from "../inventory/bill-revert";
import { isReplayCorrection } from "../inventory/fold-ledger";

const LINE = { qty: true, packSize: true, unitLabel: true } as const;

/**
 * W-3356: what the bills say when a first pack of N is set: they already counted each case of N as N, and only bills and
 * order sales ever moved the stock. Null: they don't say. Words for the question only: it picks no answer and writes nothing.
 */
export async function billsCountedPieces(
  tx: Prisma.TransactionClient,
  input: { tenantId: string; productId: string; to: number; stock: Prisma.Decimal },
): Promise<{ cameIn: number; wentOut: number } | null> {
  const { tenantId, productId, to } = input;
  const rows = (await tx.stockMovement.findMany({ where: { tenantId, productId } })).filter(
    (r) => !isReplayCorrection(r),
  );
  if (rows.some((r) => r.type !== MovementType.PURCHASE && r.type !== MovementType.SALE))
    return null;
  const receipts = rows.filter((r) => r.type === MovementType.PURCHASE);
  const putBack = new Map(
    receipts
      .filter((r) => Number(r.quantity) < 0)
      .map((r) => [billReversalTargetId(r.notes), r.id]),
  );
  if (putBack.has(null)) return null;
  const gone = new Set<string | null>([...putBack.keys(), ...putBack.values()]);
  const live = receipts.filter((r) => !gone.has(r.id));
  const bills = await tx.vendorBill.findMany({
    where: { tenantId, billNumber: { in: live.map((r) => r.reference ?? "") } },
    select: { billNumber: true, items: { where: { productId }, select: LINE } },
  });
  const counted = (r: (typeof live)[number]) => {
    if (r.reference == null || r.notes !== billReceiptNote(r.reference)) return false;
    const lines = bills.filter((b) => b.billNumber === r.reference).flatMap((b) => b.items);
    // The bill says cases of N, and this receipt is one of its lines times N.
    if (
      lines.every((l) => billLineUnit(l).factor === to) &&
      lines.some((l) => new Prisma.Decimal(l.qty).mul(to).eq(r.quantity))
    )
      return true;
    // Or the bill was first received as 1/N of the count for the same money, and that receipt was put back.
    return receipts.some(
      (f) =>
        putBack.has(f.id) &&
        f.reference === r.reference &&
        new Prisma.Decimal(f.quantity).mul(to).eq(r.quantity) &&
        roundMoney(Number(f.quantity) * Number(f.unitCost)) ===
          roundMoney(Number(r.quantity) * Number(r.unitCost)),
    );
  };
  if (live.length === 0 || !live.every(counted)) return null;
  const sum = (of: typeof rows) => of.reduce((t, r) => t.add(r.quantity), new Prisma.Decimal(0));
  const cameIn = sum(receipts);
  if (!sum(rows).eq(input.stock)) return null;
  return { cameIn: cameIn.toNumber(), wentOut: cameIn.sub(input.stock).toNumber() };
}
