/**
 * Row 562 S2a (specs/inventory-reset/PLAN.md §1 step 3, §2, §3; SA-794): the stock reset PREVIEW. A pure read: it
 * resolves the scope, judges every product with `resetEligibility` and sums what a reset would change. It writes
 * nothing (`stock-reset-no-writer.spec.ts`). The apply (S2b) recomputes the same token from the same rules.
 *
 * Every read goes through `forTenant()`, and every relation it follows (a family, a ladder row, a variant) is pinned
 * to the same tenant (B1211).
 */
import { BadRequestException, Injectable } from "@nestjs/common";
import { OrderStatus, Prisma, StockAlertStatus, StockCountStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type {
  StockResetExcludeReason,
  StockResetPreview,
  StockResetScope,
  StockResetTarget,
} from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { maySeeCost } from "../common/cost-fields";
import { operatorDeniedGroups } from "../auth/permissions/operator-denied-groups";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { PrismaService } from "../prisma/prisma.service";
import { effectiveCategoryWhere, uncategorizedWhere } from "../products/effective-category-where";
import type { StockResetPreviewDto } from "./dto/stock-reset.dto";
import {
  STOCK_RESET_EXCLUDE_REASONS,
  STOCK_RESET_LIMITS,
  assertMayResetScope,
  resetEligibility,
  resetPreviewToken,
  resetTargetPieces,
  resetUnitLabels,
} from "./stock-reset-scope";

/** The audit action S2b writes when a reset commits (SA-794 CH2); the preview reads the latest one. */
export const STOCK_RESET_COMMITTED_ACTION = "stock-count.reset.committed";

const D = (v: Prisma.Decimal | number | string | null | undefined) => new Prisma.Decimal(v ?? 0);
const qty3 = (d: Prisma.Decimal) => d.toDecimalPlaces(3, Prisma.Decimal.ROUND_HALF_UP).toNumber();

@Injectable()
export class StockResetService {
  constructor(private readonly prisma: PrismaService) {}

  /** The scope and target as the rules read them, from the validated DTO. */
  static fromDto(dto: StockResetPreviewDto): {
    scope: StockResetScope;
    target: StockResetTarget;
    includeInactive: boolean;
  } {
    const scope: StockResetScope =
      dto.scope.kind === "all"
        ? { kind: "all" }
        : {
            kind: "chosen",
            categories: (dto.scope.categories ?? []).map((c) => c.trim()).filter(Boolean),
            includeUncategorized: dto.scope.includeUncategorized === true,
            productIds: [...new Set(dto.scope.productIds ?? [])],
          };
    const unitLabel = (dto.target.unitLabel ?? "").trim() || null;
    return {
      scope,
      target: { qty: dto.target.qty, unitLabel: dto.target.qty === 0 ? null : unitLabel },
      includeInactive: dto.includeInactive === true,
    };
  }

  async preview(viewer: JwtPayload, dto: StockResetPreviewDto): Promise<StockResetPreview> {
    const { scope, target, includeInactive } = StockResetService.fromDto(dto);
    assertMayResetScope(viewer.role, scope);
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new BadRequestException("A tenant context is required.");
    const db = this.prisma.forTenant();

    const where = await this.scopeWhere(scope, tenantId);
    const inScope = await db.product.count({ where });
    if (inScope > STOCK_RESET_LIMITS.maxProducts) {
      throw new BadRequestException({
        code: API_ERROR_CODES.RESET_TOO_MANY_PRODUCTS,
        message: `This reset covers ${inScope} products. Reset up to ${STOCK_RESET_LIMITS.maxProducts} at a time, by category.`,
      });
    }

    const products = await db.product.findMany({
      where,
      orderBy: { id: "asc" },
      select: {
        id: true,
        name: true,
        kind: true,
        isActive: true,
        isTobacco: true,
        currentStock: true,
        averageCost: true,
        standardCost: true,
        costingMethod: true,
        unitsPerBox: true,
        unit: true,
        packLabel: true,
        baseUnitLabel: true,
        units: { where: { tenantId }, select: { label: true, factorToBase: true } },
        variants: { where: { tenantId, isActive: true }, select: { id: true }, take: 1 },
      },
    });

    const openLines = products.length
      ? await db.stockCountLine.findMany({
          where: {
            productId: { in: products.map((p) => p.id) },
            session: { tenantId, status: { in: [StockCountStatus.OPEN, StockCountStatus.REVIEW] } },
          },
          select: { productId: true, sessionId: true, session: { select: { name: true } } },
        })
      : [];
    const openBySession = new Map<string, { name: string | null; products: Set<string> }>();
    const inOpenCount = new Set<string>();
    for (const l of openLines) {
      inOpenCount.add(l.productId);
      const s = openBySession.get(l.sessionId) ?? { name: l.session.name, products: new Set() };
      s.products.add(l.productId);
      openBySession.set(l.sessionId, s);
    }

    const excluded = Object.fromEntries(STOCK_RESET_EXCLUDE_REASONS.map((r) => [r, 0])) as Record<
      StockResetExcludeReason,
      number
    >;
    const unitCounts = new Map<string, { unitLabel: string; productCount: number }>();
    const eligible: Array<{
      id: string;
      name: string;
      current: Prisma.Decimal;
      target: number;
      cost: number | null;
      isTobacco: boolean;
    }> = [];
    let inactiveCount = 0;

    for (const p of products) {
      if (!p.isActive && p.kind !== "FAMILY") inactiveCount++;
      const candidate = {
        ...p,
        kind: String(p.kind),
        hasVariants: p.variants.length > 0,
        inOpenCount: inOpenCount.has(p.id),
      };
      if (p.kind !== "FAMILY") {
        for (const label of resetUnitLabels(candidate)) {
          const key = label.toLowerCase();
          const row = unitCounts.get(key) ?? { unitLabel: label, productCount: 0 };
          row.productCount++;
          unitCounts.set(key, row);
        }
      }
      const reason = resetEligibility(candidate, target, includeInactive);
      if (reason) {
        excluded[reason]++;
        continue;
      }
      const cost =
        p.costingMethod === "STANDARD" && p.standardCost != null
          ? Number(p.standardCost)
          : p.averageCost != null
            ? Number(p.averageCost)
            : null;
      eligible.push({
        id: p.id,
        name: p.name,
        current: D(p.currentStock),
        target: resetTargetPieces(candidate, target),
        cost,
        isTobacco: p.isTobacco,
      });
    }

    let added = D(0);
    let removed = D(0);
    let before = 0;
    let after = 0;
    let missingCostCount = 0;
    const goingOut: string[] = [];
    const backIn: string[] = [];
    for (const e of eligible) {
      const delta = D(e.target).minus(e.current);
      if (delta.gt(0)) added = added.plus(delta);
      else removed = removed.plus(delta.neg());
      if (e.cost == null) missingCostCount++;
      else {
        before += e.current.toNumber() * e.cost;
        after += e.target * e.cost;
      }
      if (e.current.gt(0) && e.target <= 0) goingOut.push(e.id);
      if (e.current.lte(0) && e.target > 0) backIn.push(e.id);
    }

    const eligibleIds = eligible.map((e) => e.id);
    const [openOrderCount, subscribers, lastReset, costVisible] = await Promise.all([
      eligibleIds.length
        ? db.order.count({
            where: {
              tenantId,
              status: { in: [OrderStatus.PENDING, OrderStatus.CONFIRMED] },
              lineItems: { some: { productId: { in: eligibleIds } } },
            },
          })
        : 0,
      backIn.length
        ? db.stockAlert.findMany({
            where: { tenantId, status: StockAlertStatus.PENDING, productId: { in: backIn } },
            select: { customerId: true },
            distinct: ["customerId"],
          })
        : [],
      this.lastReset(tenantId),
      this.costVisible(viewer),
    ]);

    const sample = eligible
      .map((e) => {
        const delta = qty3(D(e.target).minus(e.current));
        return { productId: e.id, name: e.name, current: qty3(e.current), target: e.target, delta };
      })
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || a.name.localeCompare(b.name))
      .slice(0, STOCK_RESET_LIMITS.previewSample);

    return {
      productCount: eligible.length,
      previewToken: resetPreviewToken({ scope, target, includeInactive, eligibleIds }),
      unitsAdded: qty3(added),
      unitsRemoved: qty3(removed),
      valueBefore: costVisible ? roundMoney(before) : null,
      valueAfter: costVisible ? roundMoney(after) : null,
      missingCostCount,
      goingOutOfStock: goingOut.length,
      backInStock: backIn.length,
      backInStockSubscribers: subscribers.length,
      regulatedCount: eligible.filter((e) => e.isTobacco).length,
      openOrderCount,
      inactiveCount,
      excluded,
      openCounts: [...openBySession.entries()].map(([sessionId, s]) => ({
        sessionId,
        sessionName: s.name,
        productCount: s.products.size,
      })),
      unitOptions: [...unitCounts.values()].sort(
        (a, b) => b.productCount - a.productCount || a.unitLabel.localeCompare(b.unitLabel),
      ),
      sample,
      lastReset,
    };
  }

  /**
   * PLAN §2.1: All = every product of the tenant. Chosen = the effective categories, "No category", and the chosen
   * products, where a chosen family brings its variants. A chosen id that is not a product of this tenant refuses the
   * whole preview (400): the reset never silently drops a pick, and never reads another tenant's product.
   */
  private async scopeWhere(
    scope: StockResetScope,
    tenantId: string,
  ): Promise<Prisma.ProductWhereInput> {
    if (scope.kind === "all") return { tenantId };
    const ids = scope.productIds ?? [];
    if (ids.length) {
      const found = await this.prisma
        .forTenant()
        .product.count({ where: { tenantId, id: { in: ids } } });
      if (found !== ids.length) {
        throw new BadRequestException({
          code: API_ERROR_CODES.RESET_UNKNOWN_PRODUCTS,
          message: "Some chosen products were not found. Refresh and choose again.",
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

  private async lastReset(tenantId: string): Promise<StockResetPreview["lastReset"]> {
    const row = await this.prisma.forTenant().auditLog.findFirst({
      where: { tenantId, action: STOCK_RESET_COMMITTED_ACTION },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, userId: true },
    });
    if (!row) return null;
    const user = row.userId
      ? await this.prisma
          .forTenant()
          .user.findFirst({ where: { id: row.userId }, select: { username: true } })
      : null;
    return { at: row.createdAt.toISOString(), byName: user?.username ?? null };
  }

  private async costVisible(viewer: JwtPayload): Promise<boolean> {
    return maySeeCost({
      role: viewer.role,
      deniedGroups: await operatorDeniedGroups(this.prisma, viewer),
    });
  }
}
