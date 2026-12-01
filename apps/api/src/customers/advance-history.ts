import type { PaymentStatus } from "@prisma/client";
import {
  isAdvanceAvailable,
  loadAdvanceSourceStatuses,
  type AvailableCreditDb,
} from "./available-credit";

/**
 * B1397: the staff advance HISTORY lists every advance, spent or not, including one whose source payment is DRAFT,
 * PENDING or VOID, with an `available` flag, so a row never vanishes from the history. The apply/offer list stays filtered
 * (`filterAvailableAdvances`); the flag comes from the same `isAdvanceAvailable` rule, never a second one.
 *
 * SA-C 7316766137: an unavailable row also says WHY, so the card never tells staff to wait for a payment that will not
 * clear. `pending`: the source is DRAFT or PENDING and can still clear. `void`: anything else (VOID, which a bounced
 * check also becomes, or a source row that is gone). `null` when the advance is available.
 */
export type AdvanceUnavailableReason = "pending" | "void";

/** Can a source payment in this status still clear? A status this build does not know never promises it. */
const STILL_CLEARS: Record<PaymentStatus, boolean> = {
  DRAFT: true,
  PENDING: true,
  PAID: false,
  VOID: false,
};

function unavailableReason(sourceStatus: string | undefined): AdvanceUnavailableReason {
  const clears = (STILL_CLEARS as Partial<Record<string, boolean>>)[sourceStatus ?? ""] === true;
  return clears ? "pending" : "void";
}

export async function loadAdvanceHistory(
  db: Pick<AvailableCreditDb, "advancePayment" | "invoicePayment">,
  customerId: string,
) {
  const advances = await db.advancePayment.findMany({
    where: { customerId },
    orderBy: { receivedAt: "desc" },
  });
  const statuses = await loadAdvanceSourceStatuses(db, advances);
  return advances.map((a) => {
    const status = a.sourcePaymentId ? statuses.get(a.sourcePaymentId) : undefined;
    const available = isAdvanceAvailable(a, status);
    return {
      ...a,
      available,
      unavailableReason: available ? null : unavailableReason(status),
    };
  });
}
