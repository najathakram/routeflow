import {
  isAdvanceAvailable,
  loadAdvanceSourceStatuses,
  type AvailableCreditDb,
} from "./available-credit";

/**
 * B1397: the staff advance HISTORY lists every advance, spent or not, including one whose source payment is DRAFT,
 * PENDING or VOID, with an `available` flag, so a row never vanishes from the history. The apply/offer list stays filtered
 * (`filterAvailableAdvances`); the flag comes from the same `isAdvanceAvailable` rule, never a second one.
 */
export async function loadAdvanceHistory(
  db: Pick<AvailableCreditDb, "advancePayment" | "invoicePayment">,
  customerId: string,
) {
  const advances = await db.advancePayment.findMany({
    where: { customerId },
    orderBy: { receivedAt: "desc" },
  });
  const statuses = await loadAdvanceSourceStatuses(db, advances);
  return advances.map((a) => ({
    ...a,
    available: isAdvanceAvailable(
      a,
      a.sourcePaymentId ? statuses.get(a.sourcePaymentId) : undefined,
    ),
  }));
}
