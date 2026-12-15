/**
 * W-1985: the customer's collector as a staff-only invoice-list field and filter. It rides the list's own customer read
 * (no extra call), so the collection-state column is read only under collections/. A buyer's list never includes it.
 */
export const COLLECTOR_CUSTOMER_SELECT = {
  collectionState: { select: { collectorUserId: true } },
} as const;

/** The Prisma where for `collector` ("me", "unassigned" or a user id); null when no filter was asked for. */
export function collectorWhere(collector: string | undefined, me: string | undefined) {
  if (!collector) return null;
  if (collector === "unassigned")
    return {
      customer: { OR: [{ collectionState: null }, { collectionState: { collectorUserId: null } }] },
    };
  return {
    customer: { collectionState: { collectorUserId: collector === "me" ? (me ?? "") : collector } },
  };
}
