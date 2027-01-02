import { sameAnyCase } from "../common/any-case";
/**
 * Row 562 S2a (PLAN §2.1): a product's EFFECTIVE category is its own, else (when its own is null or blank) its
 * family's, compared case-insensitively. It is the buyer catalog's rule (`buyerCategoryWhere`,
 * buyer/buyer-catalog-where.ts:24) with two things that rule does not spell out:
 *   - a blank own category ("") counts as none, like null (categories are stored as typed, never normalised);
 *   - the family is followed only inside `tenantId` (B1211: a parent from another tenant is never read).
 * The buyer rule is left as it is (changing it changes the buyer catalog); this one serves the stock reset.
 * A stored category with leading or trailing spaces is NOT trimmed here: Prisma cannot trim inside a `where`, and the
 * catalog, filters and buyer screens all treat " Snacks" as its own category too. The picker lists stored values as
 * they are, so choosing it matches it exactly (case-insensitive); normalising stored values is a catalog change.
 *
 * L-302: the NULL arms are spelled out, because `category: { not: "x" }` and `equals` never match NULL in SQL.
 */
const NO_CATEGORY = [{ category: null }, { category: "" }];

export function effectiveCategoryWhere(
  category: string,
  tenantId: string,
): Record<string, unknown> {
  const eq = sameAnyCase(category);
  return {
    OR: [{ category: eq }, { AND: [{ OR: NO_CATEGORY }, { parent: { tenantId, category: eq } }] }],
  };
}

/** "No category": the product's own category is null or blank, and so is its family's (or it has no family). */
export function uncategorizedWhere(tenantId: string): Record<string, unknown> {
  return {
    AND: [
      { OR: NO_CATEGORY },
      { OR: [{ parentProductId: null }, { parent: { tenantId, OR: NO_CATEGORY } }] },
    ],
  };
}
