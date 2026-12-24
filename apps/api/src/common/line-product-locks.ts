import { lockProductsForStock, PRODUCT_LOCK_RANK_SQL, setStockLockTimeout } from "./product-locks";

type LockTx = Parameters<typeof setStockLockTimeout>[0];

/**
 * W-2949: take it BEFORE a transaction writes order or invoice lines that name products. Writing a line locks its
 * product (the foreign-key check, FOR KEY SHARE) in LINE order, which deadlocks against `lockProductsForStock`; this
 * takes those same locks first, in that helper's order, so it blocks nothing the insert would not. A transaction that
 * moves stock after its lines passes `movesStock` and takes the stock lock itself: nothing is upgraded later.
 * No tenant or no product locks nothing: it never refuses.
 */
export async function lockLineProducts(
  tx: LockTx,
  tenantId: string | null | undefined,
  lines: ReadonlyArray<{ productId?: string | null }>,
  movesStock = false,
): Promise<void> {
  const ids = [...new Set(lines.flatMap((l) => l.productId || []))];
  if (!tenantId || ids.length === 0) return;
  if (movesStock) return lockProductsForStock(tx, tenantId, ids);
  await tx.$executeRaw`
    SELECT p.id FROM "Product" p
    WHERE p."tenantId" = ${tenantId} AND p.id = ANY(${ids}::text[])
    ORDER BY ${PRODUCT_LOCK_RANK_SQL}, p.id
    FOR KEY SHARE
  `;
}
