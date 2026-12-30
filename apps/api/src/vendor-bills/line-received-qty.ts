import { Prisma } from "@prisma/client";

/**
 * How much of a line has actually been received, in BILL denomination.
 * Null `qtyReceived` is ambiguous: on a bill received before per-line
 * tracking existed (receivedDate set, EVERY line null) it means fully
 * received; on a bill with tracking (any line non-null) it means that line
 * was never received. Receive, revert, void and the expense reports (W-3675)
 * all read through this one helper, so they agree on what came in.
 */
export function lineReceivedQty(
  bill: { receivedDate: Date | null; items: { qtyReceived: Prisma.Decimal | null }[] },
  item: { qty: Prisma.Decimal; qtyReceived: Prisma.Decimal | null },
): Prisma.Decimal {
  if (item.qtyReceived != null) return new Prisma.Decimal(item.qtyReceived);
  const tracked = bill.items.some((i) => i.qtyReceived != null);
  return bill.receivedDate != null && !tracked
    ? new Prisma.Decimal(item.qty)
    : new Prisma.Decimal(0);
}
