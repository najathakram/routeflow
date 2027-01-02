import { ConflictException } from "@nestjs/common";
import { AdjustmentReason, CostingMethod, MovementType, Prisma } from "@prisma/client";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { advisoryXactLock } from "../common/db-locks";
import { lockProductsForStock } from "../common/product-locks";
import {
  productInOpenCount,
  STOCK_COUNT_PRODUCT_LOCK_FAMILY,
} from "../inventory/stock-count-commit";
import { findOpenCountConflicts } from "../inventory/stock-count-seed";
import { needsLivePack, STOCK_LINE_UNIT_SELECT } from "../orders/order-stock";
import { CANCEL_CREDITS_FROM } from "../orders/order-status-transitions";
import { auditIdentity, requestAuditActor } from "../audit/request-actor";
import { currentRequestRole } from "../tenant/impersonation-context";
import { writeCostChanged } from "./cost-audit";
import { applyStockMovements, type StockMovementRow } from "../inventory/stock-movements";
import {
  holdsStockOrCost,
  isPackIntroduction,
  packConversionTooLargeError,
  packCostPin,
  packIntroChanges,
  packReadingRequiredError,
  type PackReading,
} from "./pack-intro";
import { billsCountedPieces } from "./pack-went-out";
import { recordBoxSize } from "./price-reading";

const TYPED_WINS = ["reorderPoint", "reorderQty", "standardCost"] as const;

/**
 * SA-1093 Rule 6: a line with its own unit or box split never reads the live pack, so a cancel after the answer would credit
 * the old unit into converted stock, and a stored line is never rewritten. Read under the stock lock, so a sale that holds it
 * has committed. From Order, because a child row's tenant may be null.
 */
async function refuseOpenOwnUnitLines(
  tx: Prisma.TransactionClient,
  tenantId: string,
  productId: string,
): Promise<void> {
  const orders = await tx.order.findMany({
    where: {
      tenantId,
      status: { in: CANCEL_CREDITS_FROM },
      lineItems: {
        some: {
          productId,
          status: { not: "CANCELLED" },
          OR: [
            { unitLabel: { not: null } },
            { boxes: { not: null } },
            { pieces: { not: null } },
            { unitsPerBox: { not: null } },
          ],
        },
      },
    },
    select: {
      id: true,
      orderNumber: true,
      lineItems: {
        where: { productId, status: { not: "CANCELLED" } },
        select: STOCK_LINE_UNIT_SELECT,
      },
    },
    orderBy: { createdAt: "asc" },
  });
  const held = orders.find((o) => o.lineItems.some((li) => !needsLivePack(li)));
  if (!held) return;
  throw new ConflictException({
    code: API_ERROR_CODES.PACK_OPEN_LINES,
    orderId: held.id,
    orderNumber: held.orderNumber,
    message: `Order ${held.orderNumber ?? ""} has a line in its own unit. Finish or cancel the order first, or choose pieces.`,
  });
}

/**
 * W-1999: a first pack set where nobody is asked about stock and cost (the variants table, Import's Finish setup). Both stay as
 * they are, so a line from before it keeps its count and its cost. "kept", never "piece": no person said what older lines
 * count in, so a return of one still asks. W-3965: every change of the size leaves its mark too. Call it under the product's row lock.
 */
export async function recordKeptPack(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    productId: string;
    from: number | null | undefined;
    to: number | null | undefined;
  },
): Promise<void> {
  const { tenantId, productId, from, to } = input;
  await recordBoxSize(tx, input, requestAuditActor());
  if (!isPackIntroduction(from, to)) return;
  const { userId, impersonatedBy } = requestAuditActor();
  await tx.auditLog.create({
    data: {
      tenantId,
      userId,
      impersonatedBy,
      action: AUDIT_ACTIONS.PRODUCT_PACK_INTRODUCED,
      entityType: "Product",
      entityId: productId,
      meta: { from: from ?? null, to, reading: "kept" },
    },
  });
}

/**
 * SA-946 MUST 2: a product's first pack, in `update()`'s transaction. Takes the stock lock, so the caller has already
 * taken its code locks. With no answer and stock or cost held, 409 before any write. The box answer writes through the
 * one stock writer: one adjustment for the stock, and one COST_BASIS row so the ledger's fold (and a later cost recompute)
 * lands on the new cost too. History is never rewritten. A reorder level or standard cost typed in the same save stays
 * as typed; the rest go into the caller's `data`. Prices are never touched (L-332). One audit row either way.
 */
export async function applyPackIntroduction(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    productId: string;
    from: number | null | undefined;
    to: number;
    reading: PackReading | undefined;
    /** W-2159: what the cost was entered for; a differing answer writes one hand-set COST_BASIS. */
    costAnswer?: PackReading;
    /** Whether the caller may see cost (the one rule, maySeeCost); a pinning costAnswer is refused without it. */
    mayPinCost?: boolean;
    data: Record<string, unknown>;
    actorId: string | null | undefined;
    impersonatedBy?: string | null;
  },
): Promise<Date> {
  const { tenantId, productId, from, to, data } = input;
  if (input.reading === "box") {
    // SA-1093 Rule 5: a count's lines are in the old unit. The count's own lock, before the stock lock, as a seed takes it.
    await advisoryXactLock(tx, STOCK_COUNT_PRODUCT_LOCK_FAMILY, `${tenantId}:${productId}`);
    const taken = await findOpenCountConflicts(tx, [productId]);
    if (taken.length > 0) throw productInOpenCount(taken);
  }
  await lockProductsForStock(tx, tenantId, [productId], { forUpdate: true });
  if (input.reading === "box") await refuseOpenOwnUnitLines(tx, tenantId, productId);
  const stored = await tx.product.findUniqueOrThrow({
    where: { id: productId },
    select: {
      currentStock: true,
      reorderPoint: true,
      reorderQty: true,
      averageCost: true,
      standardCost: true,
      costingMethod: true,
      updatedAt: true,
    },
  });
  const stockLots = await tx.stockLot.findMany({
    where: { productId, remainingQty: { gt: 0 } },
    select: { id: true, qty: true, remainingQty: true, unitCost: true },
  });
  const held = { ...stored, unitsPerBox: from, stockLots };
  if (!input.reading && holdsStockOrCost(held))
    throw packReadingRequiredError(
      await billsCountedPieces(tx, { tenantId, productId, to, stock: stored.currentStock }),
    );

  const reading = input.reading ?? "piece";
  const changes = packIntroChanges(held, to, reading);
  if (changes && changes.overflow.length > 0) throw packConversionTooLargeError();

  // W-2159: the customer's own cost answer, judged on the cost read under the lock; refused before any write.
  const pin = packCostPin(stored, to, reading, input.costAnswer);
  if (pin !== null && !input.mayPinCost) throw permissionDeniedException(["PRICING"]);

  const stockBefore = Number(stored.currentStock);
  const costBefore = stored.averageCost == null ? null : Number(stored.averageCost);
  const stockAfter = changes?.product.currentStock ?? stockBefore;
  const costAfter = changes?.product.averageCost ?? costBefore;

  if (changes) {
    const note = `Units per box set to ${to}`;
    const rows: StockMovementRow[] = [
      {
        productId,
        type: MovementType.ADJUSTMENT,
        target: stockAfter,
        reason: AdjustmentReason.OTHER,
        reasonNote: note,
        performedById: input.actorId ?? null,
      },
    ];
    if (costAfter != null && costAfter !== costBefore) {
      const cost = new Prisma.Decimal(costAfter);
      rows.push({
        productId,
        type: MovementType.COST_BASIS,
        quantity: 0,
        unitCost: cost,
        average: { set: cost },
        notes: note,
        performedById: input.actorId ?? null,
      });
    }
    await applyStockMovements(tx, tenantId, rows);
    for (const { id, ...lot } of changes.lots) {
      await tx.stockLot.update({ where: { id }, data: lot });
    }
    for (const field of TYPED_WINS) {
      const scaled = changes.product[field];
      // A pinned STANDARD cost is written by the pin row below: the scaled figure must not overwrite it.
      if (
        field === "standardCost" &&
        pin !== null &&
        stored.costingMethod === CostingMethod.STANDARD
      )
        continue;
      if (scaled !== undefined && data[field] === undefined) data[field] = scaled;
    }
  }
  if (pin !== null) {
    const cost = new Prisma.Decimal(pin);
    // The shape setCostBasisInTx writes (inventory.service.ts): the customer's own hand-set cost, never "Units per box set to".
    await applyStockMovements(tx, tenantId, [
      {
        productId,
        type: MovementType.COST_BASIS,
        quantity: 0,
        unitCost: cost,
        average: { set: cost, standard: true },
        notes: `Cost per box entered at pack of ${to}`,
        performedById: input.actorId ?? null,
      },
    ]);
    if (stored.costingMethod === CostingMethod.STANDARD) {
      await writeCostChanged(tx, {
        tenantId,
        productId,
        before: stored.standardCost,
        after: cost,
        actor: {
          ...auditIdentity(
            input.actorId ?? null,
            currentRequestRole(),
            input.impersonatedBy ?? null,
          ),
          via: "STAFF",
        },
        packSave: true,
      });
    }
  }

  await tx.auditLog.create({
    data: {
      tenantId,
      userId: input.actorId ?? null,
      action: AUDIT_ACTIONS.PRODUCT_PACK_INTRODUCED,
      entityType: "Product",
      entityId: productId,
      meta: {
        from: from ?? null,
        to,
        reading,
        stockBefore,
        stockAfter,
        costBefore,
        costAfter,
        marksCost: true, // W-3902: this save marks the cost line it writes (oldCostToday)
        ...(input.costAnswer ? { costAnswer: input.costAnswer, costPinned: pin } : {}),
      },
    },
  });
  return stored.updatedAt; // W-3898: the product's time before this save, read under its lock
}
