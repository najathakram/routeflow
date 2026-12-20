import { loadAdvanceSpendability, type AvailableCreditDb } from "./available-credit";
import { onlineAdvanceIds } from "../payment-requests/online-payment-kind";
import { refundHistoryOf } from "../refunds/refund-reader";
import { creditUsesOf, toCreditUseLines } from "./credit-uses";
import {
  isBounceableKeptWholeCheck,
  isFrozenByBouncedCheck,
  isReversedAdvance,
} from "./advance-balance-write";

/**
 * B1397: the staff advance HISTORY lists every advance, spent or not, including one whose source payment is DRAFT,
 * PENDING or VOID, with an `available` flag, so a row never vanishes from the history. The apply/offer list stays filtered
 * (`filterAvailableAdvances`); the flag and the reason both come from `loadAdvanceSpendability`, never a second rule.
 * SA-1552 PR5: each row also carries `refunds`, one line per refund of that advance (owner Q4).
 */

// With `uses: true` every row carries both keys (a shape that depends on the data is a trap for readers).
const usesFields = (rows: Parameters<typeof toCreditUseLines>[0]) => {
  const { lines, more } = toCreditUseLines(rows);
  return { uses: lines, usesMore: more };
};

export async function loadAdvanceHistory(
  db: Pick<AvailableCreditDb, "advancePayment" | "invoicePayment"> & Record<string, any>,
  customerId: string,
  opts: { uses?: boolean } = {},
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
  // W-1649: `checkBounced` is the one reader (a bounced payment's credit, or a kept-whole check marked bounced);
  // `bounceable` offers the staff action on a kept-whole check that is still live.
  // W-1473 U1: only the staff history card asks for each advance's uses (the other readers' rows stay as they were).
  const uses = opts.uses
    ? await creditUsesOf(db as any, { advanceIds: advances.map((a) => a.id) })
    : null;
  const bounced = await Promise.all(advances.map((a) => isFrozenByBouncedCheck(db as any, a)));
  const online = await onlineAdvanceIds(db as any, advances); // W-2128: the excess of a settled card request
  return advances.map((a, i) => ({
    ...a,
    paidOnline: online.has(a.id),
    available: spendable(a),
    unavailableReason: reasonOf(a),
    refunds: refunds.get(a.id) ?? [],
    ...(uses ? usesFields(uses.get(a.id)) : {}),
    checkBounced: bounced[i],
    bounceable: isBounceableKeptWholeCheck(a) && !isReversedAdvance(a),
  }));
}
