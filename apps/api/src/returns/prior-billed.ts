/**
 * Amendment 2 (IF-1S decision record, "the never-invoiced prior-billed pool", 12-02; replaces the R-738 fix round): the order's
 * earlier REFUNDS, in refund order, each as its billed items, for the never-invoiced branch of `priceReturn`, which replays them
 * through the one pool engine (`never-invoiced-pool.ts`) before it prices the own return.
 *
 * What counts (rule 2, the SA-628a rule of `credit-notes/line-credit-headroom.ts`: keyed on the evidence, not the status, because
 * legacy PROCESSED rows exist): the order's STANDARD returns with `status = REFUNDED`, OR a credit note link, OR `refundedAt`.
 * PENDING, APPROVED, IN_TRANSIT and RECEIVED returns, and a PROCESSED row with no evidence, reserve nothing. REJECTED and
 * CANCELLED never count. INLINE rows are not read (they are captured against invoice lines; this branch has none).
 *
 * The order (rule 3): `refundedAt` ascending with nulls first, then `createdAt`, then `id`. A prior counts its BILLED items only
 * (`splitReturnItems(..).billed`): a truck return's never-billed pieces, frozen at receive, consume nothing. The own return never
 * counts itself; when it is already refunded (the detail view), only the refunds ordered before it count.
 *
 * One query: the evidence-bearing returns of the order with their items. The mint reads it under the claim transaction, after the
 * Order row lock the claim already takes; the detail estimate on the plain client; the list passes NO_PRIOR_BILLED.
 */
import type { PoolItem } from "./never-invoiced-pool";
import { splitReturnItems } from "./never-billed-split";
import { DEAD_RETURN_STATUSES } from "./return-statuses";

export interface PriorBilled {
  /** The earlier refunds in refund order, each one's billed items. */
  refunded: ReadonlyArray<ReadonlyArray<PoolItem>>;
}

export const NO_PRIOR_BILLED: PriorBilled = { refunded: [] };

/** Minimal client shape: the plain tenant client or the claim transaction. */
export interface PriorBilledDb {
  return: { findMany: (args: any) => Promise<any[]> };
}

interface RefundRow {
  id: string;
  createdAt: Date;
  refundedAt: Date | null;
  items?: any[];
}

/** Rule 3's refund order: refundedAt ascending (nulls first), then createdAt, then id. */
export function refundOrder(a: RefundRow, b: RefundRow): number {
  const ra = a.refundedAt ? new Date(a.refundedAt).getTime() : null;
  const rb = b.refundedAt ? new Date(b.refundedAt).getTime() : null;
  if (ra !== rb) {
    if (ra === null) return -1;
    if (rb === null) return 1;
    return ra - rb;
  }
  const ca = new Date(a.createdAt).getTime();
  const cb = new Date(b.createdAt).getTime();
  if (ca !== cb) return ca - cb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export async function priorBilledOnOrder(
  db: PriorBilledDb,
  orderId: string,
  ownReturnId?: string,
): Promise<PriorBilled> {
  const rows: RefundRow[] = await db.return.findMany({
    where: {
      orderId,
      kind: "STANDARD",
      status: { notIn: DEAD_RETURN_STATUSES },
      OR: [{ status: "REFUNDED" }, { creditNoteId: { not: null } }, { refundedAt: { not: null } }],
    },
    select: {
      id: true,
      createdAt: true,
      refundedAt: true,
      items: {
        select: { productId: true, sourceOrderItemId: true, qty: true, neverBilledQty: true },
      },
    },
  });
  const sorted = [...rows].sort(refundOrder);
  const own = ownReturnId ? sorted.find((r) => r.id === ownReturnId) : undefined;
  const before = own ? sorted.filter((r) => refundOrder(r, own) < 0) : sorted;
  return {
    refunded: before
      .filter((r) => r.id !== ownReturnId)
      .map((r) => splitReturnItems(r.items ?? []).billed as PoolItem[]),
  };
}
