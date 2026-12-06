/**
 * Row 562 (specs/inventory-reset/PLAN.md §2.1): the ONE resolver of a reset's scope into a product `where`. The preview
 * (S2a) and the apply (S2b) both call it, so a scope the preview refuses, the apply refuses the same way (L-167).
 *
 * All = every product of the tenant. Chosen = the effective categories, "No category", and the chosen products, where a
 * chosen family brings its variants. A chosen id that is not a product of THIS tenant refuses the whole reset with
 * 400 RESET_UNKNOWN_PRODUCTS: a missing id and another tenant's id get the same code and message, so the answer never
 * tells them apart. A chosen product that exists here but is inactive or a FAMILY is not "unknown": it stays in the
 * scope and is left out by `resetEligibility` with its own reason.
 */
import { BadRequestException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { StockResetScope } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { effectiveCategoryWhere, uncategorizedWhere } from "../products/effective-category-where";

export const RESET_UNKNOWN_PRODUCTS_MESSAGE =
  "Some chosen products were not found. Refresh and choose again.";

/** The tenant-scoped client the resolver needs: pass `prisma.forTenant()` (or the apply's tx), never a bare client. */
export interface ResetScopeDb {
  product: { count: (args: { where: Prisma.ProductWhereInput }) => Promise<number> };
}

export async function resetScopeWhere(
  db: ResetScopeDb,
  scope: StockResetScope,
  tenantId: string,
): Promise<Prisma.ProductWhereInput> {
  if (scope.kind === "all") return { tenantId };
  const ids = [...new Set(scope.productIds ?? [])];
  if (ids.length) {
    const found = await db.product.count({ where: { tenantId, id: { in: ids } } });
    if (found !== ids.length) {
      throw new BadRequestException({
        code: API_ERROR_CODES.RESET_UNKNOWN_PRODUCTS,
        message: RESET_UNKNOWN_PRODUCTS_MESSAGE,
      });
    }
  }
  const arms: Prisma.ProductWhereInput[] = [
    ...(scope.categories ?? []).map(
      (c) => effectiveCategoryWhere(c, tenantId) as Prisma.ProductWhereInput,
    ),
    ...(scope.includeUncategorized
      ? [uncategorizedWhere(tenantId) as Prisma.ProductWhereInput]
      : []),
    ...(ids.length ? [{ id: { in: ids } }, { parentProductId: { in: ids } }] : []),
  ];
  // Nothing chosen: an empty scope, never "everything".
  return arms.length ? { tenantId, OR: arms } : { tenantId, id: { in: [] } };
}
