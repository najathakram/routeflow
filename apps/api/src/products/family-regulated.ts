import type { Product } from "@prisma/client";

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
