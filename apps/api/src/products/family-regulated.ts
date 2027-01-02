import type { Product } from "@prisma/client";
import { isTobaccoCategoryName } from "../common/tobacco-category";
import type { CatalogTx } from "./product-catalog-sync";

/** The regulated mark of a product: the tobacco flag and the regulated type. */
export type FamilyMark = Pick<Product, "isTobacco" | "trackedCategoryId">;

/** The mark all of them have; null = they differ. */
export function sharedMark(rows: readonly Partial<FamilyMark>[]): FamilyMark | null {
  const [first, ...rest] = rows.map((r) => ({
    isTobacco: !!r.isTobacco,
    trackedCategoryId: r.trackedCategoryId ?? null,
  }));
  const isSame = (r: FamilyMark) =>
    r.isTobacco === first.isTobacco && r.trackedCategoryId === first.trackedCategoryId;
  return rest.every(isSame) ? first : null;
}

/** The regulated type and report fields a new variant takes over from its family. */
export const familyRegulated = (family: Partial<Product>) => ({
  trackedCategoryId: family.trackedCategoryId ?? null,
  trackedSubcategoryId: family.trackedSubcategoryId ?? null,
  regItemType: family.regItemType ?? null,
  regUomCase: family.regUomCase ?? null,
  regUomUnit: family.regUomUnit ?? null,
});

/**
 * The family as a new variant takes it over: with the mark its active variants share; with none, or when they differ,
 * the main's own. The flag follows the type; subcategory and report fields come along only with the main's own type.
 */
export async function asTakenOver<F extends Partial<Product>>(
  db: CatalogTx,
  tenantId: string | null,
  main: F & { id: string },
): Promise<F> {
  const variants: FamilyMark[] = await db.product.findMany({
    where: { tenantId, parentProductId: main.id, isActive: true },
    select: { isTobacco: true, trackedCategoryId: true },
  });
  const mark = (variants.length > 0 && sharedMark(variants)) || sharedMark([main])!;
  const id = mark.trackedCategoryId;
  const type =
    id && (await db.trackedCategory.findFirst({ where: { id, tenantId }, select: { name: true } }));
  const isTobacco = type ? isTobaccoCategoryName(type.name) : mark.isTobacco;
  const fields = familyRegulated(id === (main.trackedCategoryId ?? null) ? main : {});
  return { ...main, ...fields, isTobacco, trackedCategoryId: id };
}
