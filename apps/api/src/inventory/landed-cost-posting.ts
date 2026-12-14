import { randomUUID } from "crypto";
import { ConflictException, NotFoundException } from "@nestjs/common";
import { MovementType, Prisma, type PurchaseOrderChargePostingMode } from "@prisma/client";
import {
  MoneyInvariantError,
  floorLandedReversal,
  splitLandedShare,
  roundMoney,
  toPieces,
} from "@routeflow/pricing";
import { writeAuditEvent } from "../audit/audit-event";
import { requestAuditActor } from "../audit/request-actor";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { startOfCalendarDay } from "../common/calendar-date";
import { REAL_INVOICE_STATUSES } from "../common/invoiced-sales";
import { lockProductsForStock, setStockLockTimeout } from "../common/product-locks";
import { stockOwnerFor } from "../invoices/correction/correction-plan";
import { orderStockReference } from "../orders/order-stock";
import { applyStockMovements } from "./stock-movements";
import { documentStockDate } from "./stock-write-date";

/**
 * W-1483 P4b-2 (SA-1540 §3.5, A1 §9.2, A3 D1-D8): the landed-cost posting core. No route here: P4b-3 adds Post and
 * void-with-reversal, holding VendorBill -> PurchaseOrder locks, then calling `sameDayReceipt`, `assertLandedPeriodOpen`
 * and `postLandedProduct` once per product (chunks by product, never by line). Money: @routeflow/pricing only.
 * Pieces are 3-dp numbers; the integer-weight helpers take them x1000 (same ratios, so the same cents).
 */
type Tx = Prisma.TransactionClient;
// orderStockReference is called at use, never at module load: order-stock imports back into inventory (a cycle).
const w = (pieces: number): number => Math.round(pieces * 1000);
const p3 = (n: number): number => Math.round(n * 1000) / 1000;
const dollars = (cents: number): number => cents / 100 + 0;
/** Signed whole cents (pricing's toCents refuses a negative; a reversal is one). */
const cents = (x: number): number => Math.round(roundMoney(x) * 100);

export interface LandedBoundary {
  /** E: the LANDED_COST row's effectiveAt and the instant every read is "as of". */
  ledgerAt: Date;
  /** S: the posting row's effectiveAt, the stamp an invoice created now would get. */
  calendarDay: Date;
}

/** A1 §9.2 rule 2: S = the tenant's calendar stamp for now; E = the earlier of S and now. */
export function landedPostingBoundary(now: Date, zone: string | null | undefined): LandedBoundary {
  const calendarDay = startOfCalendarDay(now, zone);
  return { ledgerAt: calendarDay < now ? calendarDay : now, calendarDay };
}

/**
 * A3 D2, owner's option (B) (box 2026-12-13, "Post now, small gap"): a product with any PURCHASE row in (E, now] reads
 * and posts at now. Stated miss: p per piece of it invoiced later the same local day (its stamp is before the row).
 */
export async function sameDayReceipt(
  tx: Pick<Tx, "stockMovement">,
  tenantId: string,
  productIds: string[],
  ledgerAt: Date,
  now: Date,
): Promise<Map<string, Date>> {
  const out = new Map(productIds.map((id) => [id, ledgerAt]));
  if (ledgerAt >= now) return out;
  const hits = await tx.stockMovement.groupBy({
    by: ["productId"],
    where: {
      tenantId,
      productId: { in: productIds },
      type: MovementType.PURCHASE,
      effectiveAt: { gt: ledgerAt, lte: now },
    },
  });
  for (const h of hits) out.set(h.productId, now);
  return out;
}

const filedRefusal = (reverse: boolean) =>
  new ConflictException({
    code: API_ERROR_CODES.STOCK_DATE_IN_FILED_PERIOD,
    message: reverse
      ? "This period is already filed. This charge can't be voided in a filed period."
      : "This period is already filed. Post this charge after midnight UTC.",
  });

/** A3 D8: a moved date or a thrown one is the rule-5 409 for the whole charge; nothing is written. */
export async function assertLandedPeriodOpen(
  tx: Tx,
  tenantId: string,
  at: Map<string, Date>,
  now: Date,
  reverse = false,
): Promise<void> {
  const byDate = new Map<number, string[]>();
  for (const [id, d] of at) byDate.set(d.getTime(), [...(byDate.get(d.getTime()) ?? []), id]);
  for (const [time, productIds] of byDate) {
    const dated = await documentStockDate(tx as never, {
      tenantId,
      productIds,
      documentDate: new Date(time),
      now,
    }).catch((e: unknown) => {
      throw e instanceof ConflictException ? filedRefusal(reverse) : e;
    });
    if ([...dated.values()].some((d) => d.movedFromPeriod != null)) throw filedRefusal(reverse);
  }
}

/** The PurchaseOrder row lock (re-entrant in one tx); always before any product lock. */
async function lockPo(tx: Tx, tenantId: string, poId: string): Promise<void> {
  await setStockLockTimeout(tx);
  await tx.$executeRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${poId} AND "tenantId" = ${tenantId} FOR UPDATE`;
}

/**
 * A3 D4: under the PO lock, a PO with a live (forward, unreversed) posting refuses edits that move its stock.
 * W-2109: with `lineIds` it asks about those lines instead, and ANY posting on them (a reversed one too: the row
 * restricts the line's delete) refuses their removal.
 */
export async function assertPoHasNoPostedCharges(
  tx: Tx,
  tenantId: string,
  poId: string,
  lineIds?: string[],
): Promise<void> {
  await lockPo(tx, tenantId, poId);
  const live = await tx.purchaseOrderChargePosting.count({
    where: lineIds
      ? { tenantId, chargeAllocation: { purchaseOrderItemId: { in: lineIds } } }
      : {
          tenantId,
          reversesPostingId: null,
          reversedBy: null,
          chargeAllocation: { charge: { poId } },
        },
  });
  if (live > 0) {
    throw new ConflictException({
      code: API_ERROR_CODES.PO_HAS_POSTED_CHARGES,
      message: lineIds
        ? "Freight or duty on this line is already in stock cost, so the line cannot be removed."
        : "Freight or duty on this purchase order is already in stock cost. Void the charge first.",
    });
  }
}

export interface PlanFacts {
  /** Stock of the product at E. */
  inStock: number;
  /** D1: pieces in stock at E already on a live invoice stamped before E (order-linked only). */
  k: number;
  openOrderPieces: number;
  standard: boolean;
  ledgerGap: boolean;
}
export interface PlanLine {
  allocationId: string;
  /** Signed whole-cent dollars: negative = a reversal. */
  allocated: number;
  qtyReceived: number;
  /** D5: arriving minus damaged. */
  accepted: number;
  /** PURCHASE pieces of the product from other sources after this line's receipt, up to E. */
  laterPieces: number;
}
export interface PlannedLine {
  allocationId: string;
  allocated: number;
  toStock: number;
  toOpenOrders: number;
  toCogs: number;
  mode: PurchaseOrderChargePostingMode;
  received: number;
  alreadyInvoiced: number;
}

/**
 * §3.5 with A3 D1 and D5, pure. `lines` are one product's lines, NEWEST receipt first. A waterfall hands the
 * not-yet-costed pieces (stock − k + open orders) to lines newest first, each capped by its accepted pieces after the
 * later receipts. Damaged pieces stay in the line's costed weight (toCogs). D1 ledger value, once per product (R-3310
 * M1): every piece in stock at E rises by p = toStock / (stock − k), so the row carries toStock × stock / (stock − k).
 */
export function planLandedProduct(
  f: PlanFacts,
  lines: PlanLine[],
): { lines: PlannedLine[]; costValue: number } {
  const stock = Math.max(0, f.inStock);
  const nycTotal = Math.max(0, stock - f.k) + f.openOrderPieces;
  let nycTaken = 0;
  let toStockCents = 0;
  const planned = lines.map((l) => {
    const nyc = p3(Math.min(Math.max(nycTotal - l.laterPieces - nycTaken, 0), l.accepted));
    nycTaken += nyc;
    const split = splitLandedShare({
      allocated: l.allocated,
      notYetCostedPieces: w(nyc),
      alreadyCostedPieces: w(Math.max(0, l.qtyReceived - nyc)),
      productInStock: w(Math.max(0, stock - f.k)),
      productOpenOrderPieces: w(f.openOrderPieces),
      standard: f.standard,
      ledgerGap: f.ledgerGap,
    });
    toStockCents += cents(split.toStock);
    return {
      allocationId: l.allocationId,
      allocated: l.allocated,
      ...split,
      received: l.accepted,
      alreadyInvoiced: p3(Math.max(0, l.accepted - nyc)),
    };
  });
  const free = Math.max(0, stock - f.k);
  const toStock = dollars(toStockCents);
  const costValue = free > 0 && f.k > 0 ? roundMoney((toStock * stock) / free) : toStock;
  return { lines: planned, costValue: costValue + 0 };
}

/**
 * A3 D3 floor, read UNDER the product lock: a reversal never takes the stock value below 0. Stock is floored to WHOLE
 * pieces (stock is 3 dp; fewer pieces only lower the floor, so the average stays >= 0); the excess goes to toCogs.
 */
export function landedLedgerValue(
  value: number,
  lockedStock: Prisma.Decimal,
  lockedAverage: Prisma.Decimal | null,
): { ledger: number; toCogs: number } {
  return floorLandedReversal({
    value,
    productInStock: Math.max(0, Math.floor(Number(lockedStock))),
    averageCost: lockedAverage == null ? null : Number(lockedAverage),
  });
}

/** The reads as of `at` for one product, taken under its lock (D1 k and open orders, D5 accepted pieces). */
async function readAt(
  tx: Tx,
  tenantId: string,
  po: { id: string; poNumber: string },
  productId: string,
  at: Date,
) {
  const product = await tx.product.findFirstOrThrow({
    where: { id: productId, tenantId },
    select: { currentStock: true, costingMethod: true },
  });
  const sum = async (where: Prisma.StockMovementWhereInput) =>
    Number(
      (
        await tx.stockMovement.aggregate({
          where: { tenantId, productId, ...where },
          _sum: { quantity: true },
        })
      )._sum.quantity ?? 0,
    );
  const inStock = await sum({ effectiveAt: { lte: at } });
  const ledgerGap = !new Prisma.Decimal(product.currentStock).eq(await sum({}));

  // The product's order SALE rows, grouped per order: pieces out up to `at`, and (any time) which orders have any.
  // R-3311 M1: an order with no ORDER: row (before B562) never moved stock on the ledger, so it is never k.
  const saleGroups = (effectiveAt?: { lte: Date }) =>
    tx.stockMovement.groupBy({
      by: ["reference"],
      where: {
        tenantId,
        productId,
        type: MovementType.SALE,
        reference: { startsWith: orderStockReference("") },
        ...(effectiveAt ? { effectiveAt } : {}),
      },
      _sum: { quantity: true },
    });
  const orderOf = (ref: string | null) => String(ref).slice(orderStockReference("").length);
  const outByOrder = new Map(
    (await saleGroups({ lte: at })).map((s) => [
      orderOf(s.reference),
      Math.max(0, -Number(s._sum.quantity ?? 0)),
    ]),
  );
  const ledgerOrders = new Set((await saleGroups()).map((s) => orderOf(s.reference)));
  // census: N/A (pieces of the product on live invoices before E; reads qty, no money)
  const invoices = await tx.invoice.findMany({
    where: {
      tenantId,
      status: REAL_INVOICE_STATUSES,
      issueDate: { lt: at },
      orderId: { not: null },
      items: { some: { productId } },
    },
    select: {
      orderId: true,
      items: {
        where: { productId },
        select: {
          qty: true,
          boxes: true,
          pieces: true,
          unitsPerBox: true,
          unitLabel: true,
          product: { select: { unitsPerBox: true } },
        },
      },
    },
  });
  const invoiced = new Map<string, number>();
  for (const inv of invoices) {
    if (stockOwnerFor(inv) !== "order" || !inv.orderId) continue; // order-less: k = 0 (A3 Settled 1)
    const pcs = inv.items.reduce((a, i) => a + toPieces(i, i.qty, i.product?.unitsPerBox), 0);
    invoiced.set(inv.orderId, (invoiced.get(inv.orderId) ?? 0) + pcs);
  }
  let k = 0;
  for (const [orderId, pcs] of invoiced)
    if (ledgerOrders.has(orderId)) k += Math.max(0, pcs - (outByOrder.get(orderId) ?? 0));
  // R-3310 S3: an order's pieces out but not invoiced before E are open, once, whether or not part is invoiced.
  let openOrderPieces = 0;
  for (const [orderId, out] of outByOrder)
    openOrderPieces += Math.max(0, out - (invoiced.get(orderId) ?? 0));

  const items = await tx.purchaseOrderItem.findMany({
    where: { tenantId, poId: po.id, productId },
    select: {
      id: true,
      qtyReceived: true,
      receiptLines: {
        select: { qtyArriving: true, qtyDamaged: true, receipt: { select: { receivedAt: true } } },
      },
    },
  });
  if (!items.length)
    throw new Error("postLandedProduct: the product has no line on this purchase order");
  // R-3311 M2: a line received before PO receipts existed (2026-11-24, no backfill) dates from this PO's own PURCHASE rows.
  const ownLast = items.some((i) => !i.receiptLines.length)
    ? (
        await tx.stockMovement.aggregate({
          where: {
            tenantId,
            productId,
            type: MovementType.PURCHASE,
            reference: po.poNumber,
            quantity: { gt: 0 },
            effectiveAt: { lte: at },
          },
          _max: { effectiveAt: true },
        })
      )._max.effectiveAt
    : null;
  const lines = items.map((i) => {
    const rl = i.receiptLines;
    const last = rl
      .filter((r) => Number(r.qtyArriving) > 0)
      .map((r) => r.receipt.receivedAt.getTime());
    return {
      id: i.id,
      qtyReceived: Number(i.qtyReceived),
      accepted: rl.length
        ? p3(rl.reduce((a, r) => a + Number(r.qtyArriving) - Number(r.qtyDamaged), 0))
        : Number(i.qtyReceived),
      lastAt: last.length ? Math.max(...last) : (ownLast?.getTime() ?? 0),
    };
  });
  const others = await tx.stockMovement.findMany({
    where: {
      tenantId,
      productId,
      type: MovementType.PURCHASE,
      effectiveAt: { lte: at, gt: new Date(Math.min(...lines.map((l) => l.lastAt))) },
      OR: [{ reference: null }, { reference: { not: po.poNumber } }],
    },
    select: { quantity: true, effectiveAt: true },
  });
  const laterOf = (lastAt: number) =>
    p3(others.reduce((a, m) => a + (m.effectiveAt.getTime() > lastAt ? Number(m.quantity) : 0), 0));
  return {
    facts: {
      inStock,
      k: p3(Math.min(k, Math.max(0, inStock))),
      openOrderPieces: p3(openOrderPieces),
      standard: product.costingMethod === "STANDARD",
      ledgerGap,
    },
    lines: lines
      .sort((a, b) => b.lastAt - a.lastAt)
      .map((l) => ({ ...l, laterPieces: laterOf(l.lastAt) })),
  };
}

/**
 * The ONE write per product, in the caller's tx after VendorBill -> PurchaseOrder locks: product lock, reads as of `at`,
 * the split, at most one LANDED_COST row (through `applyStockMovements`), one posting row per allocation, then the
 * caller's back-dated replay. `reverses` maps an allocation to the posting it reverses (amounts then negative).
 * Locks: the PO row (re-entrant, R-3311 S1), then the chunk's products in rank order in ONE statement (S2: P4b-3 passes
 * `chunkProductIds`, so a chunk never locks product by product). A forward value that stock on hand cannot take (no
 * stock now, or no known average; R-3310 M2) writes no ledger row: its toStock goes to toCogs in the same posting.
 * An allocation that already has its posting (or its reversal) is skipped, so a second call writes nothing.
 */
export async function postLandedProduct(
  tx: Tx,
  p: {
    tenantId: string;
    po: { id: string; poNumber: string };
    productId: string;
    allocations: { id: string; purchaseOrderItemId: string; amount: number }[];
    at: Date;
    calendarDay: Date;
    userId: string | null;
    reverses?: Map<string, string>;
    chunkProductIds?: string[];
    replay: (tx: Tx, productId: string) => Promise<unknown>;
  },
) {
  const { tenantId, productId, at } = p;
  await lockPo(tx, tenantId, p.po.id);
  await lockProductsForStock(tx, tenantId, [productId, ...(p.chunkProductIds ?? [])]);
  const done = await tx.purchaseOrderChargePosting.findMany({
    where: p.reverses
      ? { tenantId, reversesPostingId: { in: [...p.reverses.values()] } }
      : {
          tenantId,
          chargeAllocationId: { in: p.allocations.map((a) => a.id) },
          reversesPostingId: null,
        },
    select: { chargeAllocationId: true },
  });
  const skip = new Set(done.map((d) => d.chargeAllocationId));
  const todo = p.allocations.filter((a) => !skip.has(a.id));
  if (!todo.length) return [];

  const { facts, lines } = await readAt(tx, tenantId, p.po, productId, at);
  const sign = p.reverses ? -1 : 1;
  const plan = planLandedProduct(
    facts,
    lines.flatMap((l) =>
      todo
        .filter((a) => a.purchaseOrderItemId === l.id)
        .map((a) => ({ ...l, allocationId: a.id, allocated: sign * a.amount + 0 })),
    ),
  );

  let excess = 0;
  const [row] = await applyStockMovements(
    tx,
    tenantId,
    (locked) => {
      const lk = locked.get(productId);
      const v =
        plan.costValue === 0 || !lk
          ? { ledger: 0, toCogs: 0 }
          : plan.costValue > 0 && (lk.currentStock.lte(0) || lk.averageCost == null)
            ? { ledger: 0, toCogs: plan.costValue }
            : landedLedgerValue(plan.costValue, lk.currentStock, lk.averageCost);
      excess = v.toCogs;
      if (v.ledger === 0) return [];
      return [
        {
          productId,
          type: MovementType.LANDED_COST,
          quantity: 0,
          costValue: new Prisma.Decimal(v.ledger),
          effectiveAt: at,
          reference: p.po.poNumber,
          performedById: p.userId,
          ...(v.ledger < 0 ? { landedReversal: true as const } : {}),
        },
      ];
    },
    { productIds: [productId] },
  );

  // The ledger part not placed (a floored reversal, or M2) moves its toStock share, toStock x excess / value, to toCogs,
  // line by line. The rest of the excess is the k gross-up, not money. Each line still sums to allocated. With NO row
  // (M2, or a reversal floored to 0) no average moves, so toOpenOrders goes to toCogs too: R8, as splitLandedShare (N1).
  const totalToStock = plan.lines.reduce((a, l) => a + cents(l.toStock), 0);
  let left =
    excess === 0 ? 0 : cents(roundMoney((dollars(totalToStock) * excess) / plan.costValue));
  const data = plan.lines.map((l) => {
    const own = cents(l.toStock);
    const moved = left < 0 ? Math.max(left, Math.min(0, own)) : Math.min(left, Math.max(0, own));
    left -= moved;
    const openMoved = row ? 0 : cents(l.toOpenOrders);
    return {
      id: randomUUID(),
      tenantId,
      chargeAllocationId: l.allocationId,
      productId,
      allocated: l.allocated,
      toStock: dollars(cents(l.toStock) - moved),
      toOpenOrders: dollars(cents(l.toOpenOrders) - openMoved),
      toCogs: dollars(cents(l.toCogs) + moved + openMoved),
      received: l.received,
      inStock: facts.inStock,
      openOrderPieces: facts.openOrderPieces,
      alreadyInvoiced: l.alreadyInvoiced,
      mode: !row && l.mode === "CAPITALISED" ? ("EXPENSED_NO_STOCK" as const) : l.mode,
      stockMovementId: row && l.mode === "CAPITALISED" ? row.id : null,
      reversesPostingId: p.reverses?.get(l.allocationId) ?? null,
      effectiveAt: p.calendarDay,
      createdById: p.userId,
    };
  });
  if (left !== 0) throw new MoneyInvariantError(`landed posting left ${left} cents unplaced`);
  await tx.purchaseOrderChargePosting.createMany({ data });
  if (row) await p.replay(tx, productId);
  return data;
}

/**
 * W-1483 P4b-3 (SA-1540 A3.4): Post (`reverse` false) or reverse every allocation of one charge in the caller's ONE tx,
 * after VendorBill -> PurchaseOrder. Products go through `postLandedProduct` with the whole `chunkProductIds`. Post twice
 * is a no-op (`postedAt`); a reversal only reaches allocations with a live posting; ONE audit row per charge.
 */
export async function settleLandedCharge(
  tx: Tx,
  p: {
    tenantId: string;
    poId: string;
    chargeId: string;
    userId: string | null;
    now: Date;
    zone: string | null | undefined;
    reverse: boolean;
    replay: (tx: Tx, productId: string) => Promise<unknown>;
  },
) {
  const { tenantId, now, reverse } = p;
  await lockPo(tx, tenantId, p.poId);
  const charge = await tx.purchaseOrderCharge.findFirst({
    where: { id: p.chargeId, poId: p.poId, tenantId },
    include: {
      po: { select: { poNumber: true } },
      allocations: {
        include: {
          purchaseOrderItem: { select: { productId: true } },
          postings: {
            select: { id: true, reversesPostingId: true, reversedBy: { select: { id: true } } },
          },
        },
      },
    },
  });
  if (!charge) throw new NotFoundException("Charge not found");
  if (!reverse) {
    if (charge.voidedAt) throw new ConflictException("A voided charge cannot be posted.");
    if (!charge.vendorBillId)
      throw new ConflictException("Only a charge backed by a bill goes into stock cost.");
    if (charge.postedAt) return charge; // twice: the first post stands
  }
  const live = (a: (typeof charge.allocations)[number]) =>
    a.postings.find((x) => !x.reversesPostingId && !x.reversedBy);
  const todo = charge.allocations.filter((a) =>
    reverse ? live(a) : Number(a.amount) > 0 && !a.postings.length,
  );
  const byProduct = new Map<string, typeof todo>();
  for (const a of todo) {
    const id = a.purchaseOrderItem.productId;
    byProduct.set(id, [...(byProduct.get(id) ?? []), a]);
  }
  const productIds = [...byProduct.keys()];
  // R-3317: the chunk's products lock (rank order, one statement) BEFORE any stock or Product read below.
  await lockProductsForStock(tx, tenantId, productIds);
  const bound = landedPostingBoundary(now, p.zone);
  const at = await sameDayReceipt(tx, tenantId, productIds, bound.ledgerAt, now);
  await assertLandedPeriodOpen(tx, tenantId, at, now, reverse);
  const rows: Awaited<ReturnType<typeof postLandedProduct>> = [];
  for (const [productId, as] of byProduct) {
    try {
      rows.push(
        ...(await postLandedProduct(tx, {
          tenantId,
          po: { id: p.poId, poNumber: charge.po.poNumber },
          productId,
          allocations: as.map((a) => ({
            id: a.id,
            purchaseOrderItemId: a.purchaseOrderItemId,
            amount: Number(a.amount),
          })),
          at: at.get(productId) as Date,
          calendarDay: bound.calendarDay,
          userId: p.userId,
          reverses: reverse
            ? new Map(as.map((a) => [a.id, (live(a) as { id: string }).id]))
            : undefined,
          chunkProductIds: productIds,
          replay: p.replay,
        })),
      );
    } catch (e) {
      if (e instanceof MoneyInvariantError)
        throw new ConflictException(
          reverse
            ? "This line has no pieces left; the charge cannot be reversed."
            : "This line has no pieces left. Void and re-enter the charge.",
        );
      throw e;
    }
  }
  const sum = (k: "toStock" | "toOpenOrders" | "toCogs") =>
    roundMoney(rows.reduce((a, r) => a + Number(r[k]), 0));
  await writeAuditEvent(tx, {
    tenantId,
    action: reverse ? "po-charge.reversed" : "po-charge.posted",
    entity: { type: "VendorBill", id: charge.vendorBillId as string },
    actor: requestAuditActor(),
    before: { posted: reverse },
    after: {
      posted: !reverse,
      toStock: sum("toStock"),
      toOpenOrders: sum("toOpenOrders"),
      toCogs: sum("toCogs"),
    },
    refs: [{ type: "PurchaseOrder", id: p.poId, label: charge.po.poNumber }],
  });
  if (reverse) return charge;
  return tx.purchaseOrderCharge.update({
    where: { id: charge.id },
    data: { postRequestedAt: now, postedAt: now },
  });
}
