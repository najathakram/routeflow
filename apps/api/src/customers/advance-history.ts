import { loadAdvanceSpendability, type AvailableCreditDb } from "./available-credit";

/**
 * B1397: the staff advance HISTORY lists every advance, spent or not, including one whose source payment is DRAFT,
 * PENDING or VOID, with an `available` flag, so a row never vanishes from the history. The apply/offer list stays filtered
 * (`filterAvailableAdvances`); the flag and the reason both come from `loadAdvanceSpendability`, never a second rule.
 */

export async function loadAdvanceHistory(
  db: Pick<AvailableCreditDb, "advancePayment" | "invoicePayment">,
  customerId: string,
) {
  const advances = await db.advancePayment.findMany({
    where: { customerId },
    orderBy: { receivedAt: "desc" },
  });
  const { spendable, reasonOf } = await loadAdvanceSpendability(db, advances);
  return advances.map((a) => ({ ...a, available: spendable(a), unavailableReason: reasonOf(a) }));
}
