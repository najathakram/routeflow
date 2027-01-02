import type { Product } from "@prisma/client";
import type { CatalogTx } from "./product-catalog-sync";

/** The regulated mark of a product: the tobacco flag and the regulated type. */
export type FamilyMark = Pick<Product, "isTobacco" | "trackedCategoryId">;

/** The mark all of them share, null = they differ. One type is one mark: the flag is on when any of them has it on. */
export function sharedMark(rows: readonly FamilyMark[]): FamilyMark | null {
  const isTobacco = rows.some((r) => r.isTobacco);
  const trackedCategoryId = rows[0]?.trackedCategoryId ?? null;
  const isShared = rows.every(
    (r) =>
      (r.trackedCategoryId ?? null) === trackedCategoryId &&
      (trackedCategoryId || !!r.isTobacco === isTobacco),
  );
  return isShared ? { isTobacco, trackedCategoryId } : null;
}

/** The main product's own mark (a person gave it), else the one its active variants share; null = they differ. */
export const familyMark = (main: FamilyMark, variants: readonly FamilyMark[]) =>
  main.isTobacco || main.trackedCategoryId ? main : sharedMark(variants);

/**
 * W-4043, the one rule on every road: a new variant takes familyMark(), else none. `planned`: an import worked it out for
 * the whole file, so the database isn't asked. Nothing here writes a mark on a main.
 */
export async function withFamilyMark<F extends FamilyMark & { id: string }>(
  db: Pick<CatalogTx, "product">,
  tenantId: string | null,
  main: F,
  planned?: FamilyMark | null,
): Promise<F> {
  if (planned) return { ...main, ...planned };
  if (main.isTobacco || main.trackedCategoryId) return main;
  const variants = await db.product.findMany({
    where: { tenantId, parentProductId: main.id, isActive: true },
    select: { isTobacco: true, trackedCategoryId: true },
  });
  return { ...main, ...sharedMark(variants) };
}
