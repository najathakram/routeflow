import { ConflictException } from "@nestjs/common";
import { AdjustmentReason, CostingMethod, MovementType, Prisma } from "@prisma/client";
import { round4, toPieces } from "@routeflow/pricing";
import type { PackReadings } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { permissionDeniedException } from "../auth/permissions/permission-errors";
import { advisoryXactLock } from "../common/db-locks";
import { lockProductsForStock } from "../common/product-locks";
import {
  OPEN_COUNT_STATUSES,
  productInOpenCount,
  STOCK_COUNT_PRODUCT_LOCK_FAMILY,
  stockCountReference,
} from "../inventory/stock-count-commit";
import { findOpenCountConflicts } from "../inventory/stock-count-seed";
import { needsLivePack, STOCK_LINE_UNIT_SELECT } from "../orders/order-stock";
import { CANCEL_CREDITS_FROM } from "../orders/order-status-transitions";
import { auditIdentity } from "../audit/request-actor";
import { currentRequestRole } from "../tenant/impersonation-context";
import { writeCostChanged } from "./cost-audit";
import { applyStockMovements, type StockMovementRow } from "../inventory/stock-movements";
import {
  holdsStockOrCost,
  MAX_DECIMAL_10_3,
  packConversionTooLargeError,
  packReadingRequiredError,
  type PackReading,
} from "./pack-intro";
import {
  carryCount,
  convertPack,
  hadSize,
  packAsk,
  readSources,
  wholeStock,
  type Sources,
} from "./pack-intro-sources";
import { packIntrosOf } from "./pack-intro-undo";

const TYPED_WINS = ["reorderPoint", "reorderQty", "standardCost"] as const;

/**
 * SA-1093 Rule 6: a line with its own unit or box split never reads the live pack, so a cancel after the answer would credit
 * the old unit into converted stock, and a stored line is never rewritten. Read under the stock lock, so a sale that holds it
 * has committed. From Order, because a child row's tenant may be null. W-2213: with an answer for each source those lines
 * keep their own pieces, so nothing refuses, and closed orders are read too.
 */
async function ordersOf(
  tx: Prisma.TransactionClient,
  tenantId: string,
  productId: string,
  { perSource, refuse }: { perSource: boolean; refuse: boolean },
) {
  const orders = await tx.order.findMany({
    where: {
      tenantId,
      status: perSource ? { notIn: ["DRAFT", "CANCELLED"] } : { in: CANCEL_CREDITS_FROM },
      lineItems: { some: { productId, status: { not: "CANCELLED" } } },
    },
    select: {
      id: true,
      orderNumber: true,
      status: true,
      lineItems: {
        where: { productId, status: { not: "CANCELLED" } },
        select: { ...STOCK_LINE_UNIT_SELECT, qty: true, deliveredQty: true, unitPrice: true },
      },
    },
    orderBy: { createdAt: "asc" },
  });
  const read = orders.map((o) => {
    const plain = o.lineItems.filter(needsLivePack);
    const lines = o.lineItems.filter((li) => !needsLivePack(li));
    // Delivered goods stay booked when their line is cut.
    const booked = (li: (typeof lines)[number]) =>
      toPieces(li, Math.max(Number(li.qty), Number(li.deliveredQty)), null);
    const own = lines.length > 0 ? lines.reduce((t, li) => t + booked(li), 0) : null;
    const said = plain.reduce((t, li) => t + Number(li.qty), own ?? 0);
    return { ...o, own, said, prices: plain.map((li) => Number(li.unitPrice)) };
  });
  const held = refuse && read.find((o) => o.own != null);
  if (!held) return read;
  throw new ConflictException({
    code: API_ERROR_CODES.PACK_OPEN_LINES,
    orderId: held.id,
    orderNumber: held.orderNumber,
    message: `Order ${held.orderNumber ?? ""} has a line in its own unit. Finish or cancel the order first, or choose pieces.`,
  });
}
type ReadOrder = Awaited<ReturnType<typeof ordersOf>>[number];
const ownPieces = (orders: ReadOrder[]) =>
  new Map(orders.flatMap((o) => (o.own == null ? [] : [[o.id, o.own] as const])));

/** The product's lines on open counts (one, bar legacy overlaps), without a line its count has posted already. */
async function openCountLines(tx: Prisma.TransactionClient, productId: string) {
  const lines = await tx.stockCountLine.findMany({
    where: { productId, session: { status: { in: [...OPEN_COUNT_STATUSES] } } },
    orderBy: { id: "asc" },
  });
  const posted = await tx.stockMovement.findMany({
    where: { productId, reference: { in: lines.map((l) => stockCountReference(l.sessionId)) } },
    select: { reference: true },
  });
  return lines.filter((l) => !posted.some((m) => m.reference === stockCountReference(l.sessionId)));
}

/** W-2213: the open count takes the change along, so posting it later still gives what was counted. */
async function carryOpenCounts(
  tx: Prisma.TransactionClient,
  productId: string,
  src: Sources,
  read: PackReadings,
): Promise<void> {
  // An edit of the line holds its row lock: wait for it, then read what it wrote.
  await tx.$queryRaw`SELECT "id" FROM "StockCountLine" WHERE "productId" = ${productId} ORDER BY "id" FOR UPDATE`;
  const f = read.hand === "box" ? src.n : 1;
  for (const line of await openCountLines(tx, productId)) {
    const { counted, expected } = carryCount(src, read, {
      counted: Number(line.countedQty),
      expected: Number(line.expectedQty),
    });
    if (Math.max(Math.abs(counted), Math.abs(expected)) > MAX_DECIMAL_10_3) {
      throw packConversionTooLargeError();
    }
    await tx.stockCountLine.update({
      where: { id: line.id },
      data: {
        countedQty: counted,
        expectedQty: expected,
        ...(f > 1 ? { boxes: null, pieces: null } : {}),
        ...(f > 1 && line.unitCostOverride != null
          ? { unitCostOverride: round4(Number(line.unitCostOverride) / f) }
          : {}),
      },
    });
  }
}

/**
 * SA-946 MUST 2: a product's first pack, in `update()`'s transaction. Takes the stock lock, so the caller has already
 * taken its code locks. With no answer and stock or cost held, 409 before any write. The box answer writes through the
 * one stock writer: one adjustment for the stock, and one COST_BASIS row so the ledger's fold (and a later cost recompute)
 * lands on the new cost too. History is never rewritten. A reorder level or standard cost typed in the same save stays
 * as typed; the rest go into the caller's `data`. Prices are never touched (L-332). One audit row either way.
 * W-2213: `reading` is what was sold; `receivedReading` and `handReading` answer for the rest. A caller that sends only
 * `reading` keeps the one answer for everything, its refusals included.
 */
export async function applyPackIntroduction(
  tx: Prisma.TransactionClient,
  input: {
    tenantId: string;
    productId: string;
    from: number | null | undefined;
    to: number;
    reading: PackReading | undefined;
    receivedReading?: PackReadings["received"];
    handReading?: PackReading;
    /** W-2159: what the cost was entered for; a differing answer writes one hand-set COST_BASIS. */
    costAnswer?: PackReading;
    /** Whether the caller may see cost (the one rule, maySeeCost); a pinning costAnswer is refused without it. */
    mayPinCost?: boolean;
    data: Record<string, unknown>;
    actorId: string | null | undefined;
    impersonatedBy?: string | null;
  },
): Promise<void> {
  const { tenantId, productId, from, to, data } = input;
  const reading = input.reading ?? "piece";
  const read: PackReadings = {
    received: input.receivedReading ?? reading,
    sold: reading,
    hand: input.handReading ?? reading,
    cost: input.costAnswer,
  };
  const anyBoxes = [read.received, read.sold, read.hand].some((r) => r !== "piece");
  if (anyBoxes) {
    // SA-1093 Rule 5: a count's lines are in the old unit. The count's own lock, before the stock lock, as a seed takes it.
    await advisoryXactLock(tx, STOCK_COUNT_PRODUCT_LOCK_FAMILY, `${tenantId}:${productId}`);
    const taken = input.handReading ? [] : await findOpenCountConflicts(tx, [productId]);
    if (taken.length > 0) throw productInOpenCount(taken);
  }
  await lockProductsForStock(tx, tenantId, [productId], { forUpdate: true });
  const stored = await tx.product.findUniqueOrThrow({
    where: { id: productId },
    select: {
      currentStock: true,
      reorderPoint: true,
      reorderQty: true,
      averageCost: true,
      standardCost: true,
      costingMethod: true,
      pricePerUnit: true,
    },
  });
  const stockLots = await tx.stockLot.findMany({
    where: { productId, remainingQty: { gt: 0 } },
    select: { id: true, qty: true, remainingQty: true, unitCost: true, reference: true },
  });
  const held = { ...stored, unitsPerBox: from, stockLots };
  const asks = !input.reading && holdsStockOrCost(held);

  // Asked before, or one answer for everything: the whole stock as one figure, bar the open lines already in pieces.
  const perSource = asks || !!input.receivedReading;
  const orders = await ordersOf(tx, tenantId, productId, {
    perSource,
    refuse: reading === "box" && !perSource,
  });
  const boxPrice = Number(data.pricePerUnit ?? stored.pricePerUnit);
  const known = { stock: Number(stored.currentStock), n: to, boxPrice };
  const every = ownPieces(orders);
  const split = perSource
    ? await readSources(tx, { id: productId, ...stored }, every, known)
    : null;
  const answered =
    (await packIntrosOf(tx, productId)).length > 0 ||
    (!!split && hadSize(split, new Map(orders.map((o) => [o.id, o.said]))));
  const own = answered
    ? ownPieces(orders.filter((o) => CANCEL_CREDITS_FROM.some((s) => s === o.status)))
    : every;
  const src = split && !answered ? split : wholeStock(perSource ? own : new Map(), known);
  if (asks) {
    const [open] = await openCountLines(tx, productId);
    const prices = orders.flatMap((o) => o.prices);
    throw packReadingRequiredError(
      packAsk(src, {
        held,
        answered,
        seesCost: !!input.mayPinCost,
        priceTyped: boxPrice !== Number(stored.pricePerUnit),
        sale: { min: Math.min(...prices), max: Math.max(...prices) },
        openCount: open && Number(open.countedQty),
      }),
    );
  }

  const { changes, pin, boxRows, movesCost } = convertPack(src, held, read);
  if (changes && changes.overflow.length > 0) throw packConversionTooLargeError();

  // W-2159: the customer's own cost answer, judged on the cost read under the lock; refused before any write.
  if (movesCost && !input.mayPinCost) throw permissionDeniedException(["PRICING"]);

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
  if (anyBoxes) await carryOpenCounts(tx, productId, src, read);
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
        ...(input.receivedReading
          ? { receivedReading: read.received, ownOrders: [...own.keys()] }
          : {}),
        ...(input.handReading ? { handReading: read.hand } : {}),
        ...(input.receivedReading && !answered ? { boxRows } : {}),
        stockBefore,
        stockAfter,
        costBefore,
        costAfter,
        ...(input.costAnswer ? { costAnswer: input.costAnswer, costPinned: pin } : {}),
      },
    },
  });
}
