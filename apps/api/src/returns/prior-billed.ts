/**
 * R-738 MINOR 1 (IF-1S PR 2 fix round): what the order's EARLIER live STANDARD returns already took of the BILLED pieces, for the
 * never-invoiced refund branch of `priceReturn`.
 *
 * With no invoice row there is no credit headroom to gate a refund, so each return was priced alone, capped only at the line's
 * qty. Amendment 1 raised the create cap to what left (`max(qty, deliveredQty)`), so on {qty 2, delivered 4} two office returns
 * of 2 each priced 10.00: 20.00 against a 10.00 line. The pricer now caps each line at `line.qty` minus what earlier returns took
 * of it, and each product at its pooled qty minus what they took of the product.
 *
 * Counted in the line's OWN unit (the branch's axis: `line.qty`, the STANDARD item's stored qty). A prior item counts its BILLED
 * part only (`billedPart`: qty - neverBilledQty), so a truck return's frozen never-billed pieces leave the billed pieces to a later
 * return. A return not yet received has no split frozen, so all of its qty counts: it reserves its pieces (fails closed).
 * REJECTED / CANCELLED returns count nothing (`DEAD_RETURN_STATUSES`, the create cap's rule). INLINE rows are not read: they are
 * captured against invoice lines, so an order with no invoice has none on this branch.
 *
 * Only returns created BEFORE the priced one count (`priorBilledOnOrder`). The mint reads this under its locks (the claim
 * transaction's client), the detail estimate on the plain client.
 */
import { billedPart } from "./never-billed-split";
import { DEAD_RETURN_STATUSES } from "./return-statuses";

export interface PriorBilled {
  /** Billed qty already taken per order line (items that name their line), in the line's own unit. */
  byLine: ReadonlyMap<string, number>;
  /** Billed qty already taken per product (every item of the product, line-named or pooled), in line units. */
  byProduct: ReadonlyMap<string, number>;
}

export const NO_PRIOR_BILLED: PriorBilled = { byLine: new Map(), byProduct: new Map() };

/** Minimal client shape: the plain tenant client or the claim transaction. */
export interface PriorBilledDb {
  return: { findMany: (args: any) => Promise<any[]> };
}

/**
 * The returns that came BEFORE `ownReturnId` on the order (created earlier; the same instant breaks on id), never every other
 * one: with "every other", two received returns of 2 on {qty 2, delivered 4} would each count the other's 2 billed pieces and
 * both refund 0.00. Earlier-first is the create cap's own order (a return is capped at create by the ones that exist then).
 * `ownReturnId` absent or not live: every live return counts (fails closed).
 */
export async function priorBilledOnOrder(
  db: PriorBilledDb,
  orderId: string,
  ownReturnId?: string,
): Promise<PriorBilled> {
  const rets: Array<{ id: string; createdAt: Date; items?: any[] }> = await db.return.findMany({
    where: { orderId, kind: "STANDARD", status: { notIn: DEAD_RETURN_STATUSES } },
    select: {
      id: true,
      createdAt: true,
      items: {
        select: { productId: true, sourceOrderItemId: true, qty: true, neverBilledQty: true },
      },
    },
  });
  const own = ownReturnId ? rets.find((r) => r.id === ownReturnId) : undefined;
  const before = (r: { id: string; createdAt: Date }) =>
    !own ||
    r.createdAt.getTime() < own.createdAt.getTime() ||
    (r.createdAt.getTime() === own.createdAt.getTime() && r.id < own.id);
  return sumPriorBilled(
    rets.filter((r) => r.id !== ownReturnId && before(r)).flatMap((r) => r.items ?? []),
  );
}

/** Pure half of `priorBilledOnOrder`: sums the billed part of each prior item per line and per product. */
export function sumPriorBilled(
  rows: ReadonlyArray<{
    productId: string | null;
    sourceOrderItemId?: string | null;
    qty: unknown;
    neverBilledQty?: unknown;
  }>,
): PriorBilled {
  const byLine = new Map<string, number>();
  const byProduct = new Map<string, number>();
  for (const row of rows) {
    if (!row.productId) continue;
    const q = Number(billedPart(row).qty ?? 0);
    if (!(q > 0)) continue;
    byProduct.set(row.productId, (byProduct.get(row.productId) ?? 0) + q);
    if (row.sourceOrderItemId)
      byLine.set(row.sourceOrderItemId, (byLine.get(row.sourceOrderItemId) ?? 0) + q);
  }
  return { byLine, byProduct };
}
