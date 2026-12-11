/**
 * Row 562: the reads the stock reset PREVIEW and the APPLY share, so both judge the same products and compute the same
 * preview token. One module, so a change to what a reset covers changes both.
 */
import { BadRequestException } from "@nestjs/common";
import { StockCountStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { resetScopeWhere } from "./stock-reset-resolver";
import { STOCK_RESET_LIMITS } from "./stock-reset-scope";
import type { StockResetScope } from "@routeflow/types";
import type { PrismaService } from "../prisma/prisma.service";

/** The tenant-scoped client (`forTenant()`): every read below goes through it. */
type TenantDb = ReturnType<PrismaService["forTenant"]>;

/** `{ a: true, b: true }` for the named columns. */
const columns = <N extends string>(...names: N[]) =>
  Object.fromEntries(names.map((n) => [n, true])) as { [K in N]: true };
const PRODUCT_COLUMNS = columns(
  "id",
  "name",
  "kind",
  "isActive",
  "isTobacco",
  "trackedCategoryId",
  "currentStock",
  "averageCost",
  "standardCost",
  "costingMethod",
  "unitsPerBox",
  "unit",
  "packLabel",
  "baseUnitLabel",
);
const tenantRelations = (tenantId: string) => ({
  units: { where: { tenantId }, select: { label: true, factorToBase: true } },
  variants: { where: { tenantId, isActive: true }, select: { id: true }, take: 1 },
});

/** The products in the scope (id order), or 400 RESET_TOO_MANY_PRODUCTS above the cap. Every relation is pinned to the tenant. */
export async function readResetProducts(db: TenantDb, tenantId: string, scope: StockResetScope) {
  const where = await resetScopeWhere(db, scope, tenantId);
  const inScope = await db.product.count({ where });
  if (inScope > STOCK_RESET_LIMITS.maxProducts) {
    throw new BadRequestException({
      code: API_ERROR_CODES.RESET_TOO_MANY_PRODUCTS,
      message: `This reset covers ${inScope} products. Reset up to ${STOCK_RESET_LIMITS.maxProducts} at a time, by category.`,
    });
  }
  return db.product.findMany({
    where,
    orderBy: { id: "asc" },
    select: { ...PRODUCT_COLUMNS, ...tenantRelations(tenantId) },
  });
}

/** The open counts (OPEN / REVIEW) that hold some of `productIds`: the held product ids and, per count, its name and products. */
export async function readOpenCountHolds(db: TenantDb, tenantId: string, productIds: string[]) {
  const openLines: Array<{
    productId: string;
    sessionId: string;
    session: { name: string | null };
  }> = productIds.length
    ? await db.stockCountLine.findMany({
        where: {
          productId: { in: productIds },
          session: { tenantId, status: { in: [StockCountStatus.OPEN, StockCountStatus.REVIEW] } },
        },
        select: { productId: true, sessionId: true, session: { select: { name: true } } },
      })
    : [];
  const held = new Set<string>();
  const bySession = new Map<string, { name: string | null; products: Set<string> }>();
  for (const l of openLines) {
    held.add(l.productId);
    const s = bySession.get(l.sessionId) ?? { name: l.session.name, products: new Set<string>() };
    s.products.add(l.productId);
    bySession.set(l.sessionId, s);
  }
  return { held, bySession };
}
