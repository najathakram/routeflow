import { loadAdvanceSpendability, type AvailableCreditDb } from "./available-credit";
import { refundHistoryOf } from "../refunds/refund-reader";

/**
 * B1397: the staff advance HISTORY lists every advance, spent or not, including one whose source payment is DRAFT,
 * PENDING or VOID, with an `available` flag, so a row never vanishes from the history. The apply/offer list stays filtered
 * (`filterAvailableAdvances`); the flag and the reason both come from `loadAdvanceSpendability`, never a second rule.
 * SA-1552 PR5: each row also carries `refunds`, one line per refund of that advance (owner Q4).
 */

export async function loadAdvanceHistory(
  db: Pick<AvailableCreditDb, "advancePayment" | "invoicePayment"> & Record<string, any>,
  customerId: string,
) {
  const advances = await db.advancePayment.findMany({
    where: { customerId },
    orderBy: { receivedAt: "desc" },
  });
  const { spendable, reasonOf } = await loadAdvanceSpendability(db, advances);
  const tenantId = advances[0]?.tenantId;
  const refunds = tenantId
    ? await refundHistoryOf(db, tenantId, { advanceIds: advances.map((a) => a.id) }, true)
    : new Map();
  return advances.map((a) => ({
    ...a,
    available: spendable(a),
    unavailableReason: reasonOf(a),
    refunds: refunds.get(a.id) ?? [],
  }));
}
