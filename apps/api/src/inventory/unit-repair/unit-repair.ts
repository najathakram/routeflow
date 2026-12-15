import { createHash } from "crypto";
import { CostingMethod, MovementType, Prisma } from "@prisma/client";
import {
  costPerSellingUnit,
  isCaseCostSuspect,
  pieceCostFromSellingUnit,
} from "@routeflow/pricing";
import { lockProductsForStock } from "../../common/product-locks";
import { effectiveCostingMethod } from "../costing-method-policy";
import { foldLedger, isReplayCorrection, type FoldRow } from "../fold-ledger";

/**
 * W-2135 PR 4 — the unit-repair runner, COST ONLY (panel decision 2026-12-15, section A). Owner-run through
 * `scripts/unit-repair-cost.mjs`; the d2 repair (b562-repair/) is its shape.
 *
 * The bug class: a bill line booked at a BOX price as if it were a PIECE price (stock is pieces, `averageCost` is per
 * piece), so the stored average is about unitsPerBox too high. Per boxed AVCO product the plan replays the real ledger
 * through THE fold (`foldLedger`) twice: as booked, and with every PURCHASE row read as a box cost (`isCaseCostSuspect`,
 * which carries `BOX_COST_SUSPECT_RATIO`) priced per piece (`pieceCostFromSellingUnit`). Quantities are never touched.
 * - HIGH confidence only is written: the as-booked replay must reproduce the counter and the stored average. LOW is listed.
 * - A hand-set cost (a Set cost the person typed) after a box-cost receipt, within 10% of unitsPerBox x the replayed piece
 *   cost, is read as a box price: its own plan section, written only with the operator's per-row confirmation. Any other
 *   hand-set cost is kept.
 * - Writes per product: ONE COST_BASIS input (`UNIT-REPAIR:<planHash>`, dated now) and the app's own replay. No stock,
 *   StockMovement, StockLot, VendorBillItem, invoice or payment row is rewritten.
 */
export const UNIT_REPAIR_PREFIX = "UNIT-REPAIR:";
/** A typed cost this close (fraction) to unitsPerBox x the replayed piece cost is a box price. Owner 12-15. */
export const HAND_SET_TOLERANCE = 0.1;
const EPSILON = new Prisma.Decimal("0.0001");
const PACK_INTRO_NOTE = /^Units per box set to /;

export interface UnitRepairHandSet {
  /** The StockMovement ids of the typed costs read as box prices. */
  rowIds: string[];
  /** What the product's cost was before the repair (the stored per-piece average). */
  old: string;
  /** The typed figure read as a box price (the last one). */
  perBox: string;
  perPiece: string;
}
export interface UnitRepairEntry {
  productId: string;
  unitsPerBox: number;
  counter: string;
  averageCost: string;
  ledgerRows: number;
  /** The ledger's max (createdAt, id). */
  ledgerTail: string;
  /** PURCHASE rows read as box cost. */
  boxRows: number;
  /** The corrected per-piece average the replay must land on. */
  newAverageCost: string;
  handSet: UnitRepairHandSet | null;
}
export interface UnitRepairKept {
  productId: string;
  rowId: string;
  value: string;
  replayedPieceCost: string;
}
export type UnitRepairSkipReason = "NOT_AVCO" | "ALREADY_CORRECT";
export interface UnitRepairPlan {
  entries: UnitRepairEntry[];
  low: Array<{ productId: string; reasons: string[] }>;
  kept: UnitRepairKept[];
  skipped: Array<{ productId: string; reason: UnitRepairSkipReason }>;
  /** Boxed products with no box-cost row: not listed one by one. */
  unaffected: number;
}

export interface LedgerRow extends FoldRow {
  id: string;
  quantity: Prisma.Decimal;
  notes: string | null;
  effectiveAt: Date;
  createdAt: Date;
}
export interface PlanProduct {
  id: string;
  unitsPerBox: number | null;
  pricePerUnit: Prisma.Decimal;
  currentStock: Prisma.Decimal;
  averageCost: Prisma.Decimal | null;
  costingMethod: CostingMethod;
}

const dec = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v).toString();

export const entryDigest = (e: UnitRepairEntry): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        e.productId,
        e.counter,
        e.averageCost,
        e.ledgerRows,
        e.ledgerTail,
        e.newAverageCost,
        e.handSet?.rowIds ?? null,
      ]),
    )
    .digest("hex");

/** The plan hash: every entry's digest, in product-id order. */
export function planHashOf(entries: UnitRepairEntry[]): string {
  const digests = [...entries]
    .sort((a, b) => (a.productId < b.productId ? -1 : 1))
    .map((e) => [e.productId, entryDigest(e)]);
  return createHash("sha256").update(JSON.stringify(digests)).digest("hex");
}

/** A Set cost the person typed: not a replay's output, a repair input, the D1 anchor or a pack introduction. */
const isHandSet = (r: LedgerRow) =>
  r.type === MovementType.COST_BASIS &&
  r.unitCost != null &&
  new Prisma.Decimal(r.quantity).isZero() &&
  !isReplayCorrection(r) &&
  !(r.reference?.startsWith("B562:") ?? false) &&
  !(r.reference?.startsWith(UNIT_REPAIR_PREFIX) ?? false) &&
  !PACK_INTRO_NOTE.test(r.notes ?? "");

type ProductPlan =
  | { kind: "none" }
  | { kind: "skip"; reason: UnitRepairSkipReason; kept: UnitRepairKept[] }
  | { kind: "low"; reasons: string[]; kept: UnitRepairKept[] }
  | { kind: "entry"; entry: UnitRepairEntry; kept: UnitRepairKept[] };

/** Pure: one boxed product's plan from its ledger (rows in accounting order). */
export function planProductFrom(p: PlanProduct, ledger: LedgerRow[]): ProductPlan {
  const upb = Number(p.unitsPerBox ?? 0);
  if (!(upb > 1)) return { kind: "none" };
  const boxPrice = Number(p.pricePerUnit);
  // Rows before the last pack introduction were converted by it: never read again.
  const packIdx = ledger.findLastIndex(
    (r) => r.type === MovementType.COST_BASIS && PACK_INTRO_NOTE.test(r.notes ?? ""),
  );
  const isBoxCost = (r: LedgerRow, i: number) =>
    i > packIdx &&
    r.unitCost != null &&
    Number(r.unitCost) > 0 &&
    isCaseCostSuspect(costPerSellingUnit(Number(r.unitCost), upb), boxPrice);
  const boxIdx = new Set<number>();
  const adjustmentBoxRows: number[] = [];
  ledger.forEach((r, i) => {
    if (!isBoxCost(r, i)) return;
    if (r.type === MovementType.PURCHASE) boxIdx.add(i);
    else if (r.type === MovementType.ADJUSTMENT) adjustmentBoxRows.push(i);
  });
  if (boxIdx.size === 0) return { kind: "none" };

  const perPiece = (cost: Prisma.Decimal | number | string) =>
    new Prisma.Decimal(pieceCostFromSellingUnit(String(cost), upb));
  const resolved: LedgerRow[] = ledger.map((r, i) =>
    boxIdx.has(i) ? { ...r, unitCost: perPiece(r.unitCost!) } : r,
  );
  const firstBox = Math.min(...boxIdx);
  const kept: UnitRepairKept[] = [];
  const handRows: LedgerRow[] = [];
  ledger.forEach((r, i) => {
    if (i <= Math.max(packIdx, firstBox) || !isHandSet(r)) return;
    const replayed = foldLedger(resolved.slice(0, i), { isStandard: false, averageCost: null }).avg;
    const typed = Number(r.unitCost);
    const box = replayed ? costPerSellingUnit(Number(replayed), upb) : 0;
    if (replayed && Math.abs(typed - box) <= HAND_SET_TOLERANCE * box) {
      resolved[i] = { ...r, unitCost: perPiece(r.unitCost!) };
      handRows.push(r);
    } else {
      kept.push({
        productId: p.id,
        rowId: r.id,
        value: dec(r.unitCost!),
        replayedPieceCost: replayed ? replayed.toString() : "none",
      });
    }
  });

  if (effectiveCostingMethod(p.costingMethod) !== CostingMethod.AVCO) {
    return { kind: "skip", reason: "NOT_AVCO", kept };
  }
  const base = foldLedger(ledger, { isStandard: false, averageCost: null });
  const fixed = foldLedger(resolved, { isStandard: false, averageCost: null });
  const reasons: string[] = [];
  if (!base.stock.eq(p.currentStock)) reasons.push("REPLAY_STOCK_MISMATCH");
  if (base.avg == null || p.averageCost == null || base.avg.sub(p.averageCost).abs().gte(EPSILON))
    reasons.push("REPLAY_AVG_MISMATCH");
  if (base.unplaceableAtStock != null || fixed.unplaceableAtStock != null)
    reasons.push("LANDED_COST_UNPLACEABLE");
  if (adjustmentBoxRows.length) reasons.push("UNCORRECTED_BOX_ROW");
  if (fixed.avg == null) reasons.push("NO_COST_HISTORY");
  if (reasons.length) return { kind: "low", reasons, kept };
  const next = fixed.avg!;
  if (next.sub(p.averageCost!).abs().lt(EPSILON))
    return { kind: "skip", reason: "ALREADY_CORRECT", kept };

  const tail = ledger.reduce((t, m) =>
    m.createdAt > t.createdAt || (m.createdAt.getTime() === t.createdAt.getTime() && m.id > t.id)
      ? m
      : t,
  );
  const lastHand = handRows[handRows.length - 1];
  return {
    kind: "entry",
    kept,
    entry: {
      productId: p.id,
      unitsPerBox: upb,
      counter: dec(p.currentStock),
      averageCost: dec(p.averageCost!),
      ledgerRows: ledger.length,
      ledgerTail: `${tail.createdAt.toISOString()}|${tail.id}`,
      boxRows: boxIdx.size,
      newAverageCost: next.toString(),
      handSet: lastHand
        ? {
            rowIds: handRows.map((r) => r.id),
            old: dec(p.averageCost!),
            perBox: dec(lastHand.unitCost!),
            perPiece: perPiece(lastHand.unitCost!).toString(),
          }
        : null,
    },
  };
}

const LEDGER_SELECT = {
  id: true,
  type: true,
  quantity: true,
  unitCost: true,
  costValue: true,
  avgCostAfter: true,
  reference: true,
  notes: true,
  effectiveAt: true,
  createdAt: true,
} as const;
const PRODUCT_SELECT = {
  id: true,
  unitsPerBox: true,
  pricePerUnit: true,
  currentStock: true,
  averageCost: true,
  costingMethod: true,
} as const;
const readLedger = (db: any, productId: string): Promise<LedgerRow[]> =>
  db.stockMovement.findMany({
    where: { productId },
    orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: LEDGER_SELECT,
  });

/** Read-only: the tenant's plan. `db` is a tenant-scoped client (or the apply's tenant transaction). */
export async function planUnitRepair(
  db: any,
  opts: { productIds?: string[] } = {},
): Promise<UnitRepairPlan> {
  const products: PlanProduct[] = await db.product.findMany({
    where: {
      unitsPerBox: { gt: 1 },
      ...(opts.productIds?.length ? { id: { in: opts.productIds } } : {}),
    },
    select: PRODUCT_SELECT,
    orderBy: { id: "asc" },
  });
  const plan: UnitRepairPlan = { entries: [], low: [], kept: [], skipped: [], unaffected: 0 };
  for (const p of products) {
    // eslint-disable-next-line no-await-in-loop
    const r = planProductFrom(p, await readLedger(db, p.id));
    if (r.kind === "none") plan.unaffected += 1;
    else {
      plan.kept.push(...r.kept);
      if (r.kind === "entry") plan.entries.push(r.entry);
      else if (r.kind === "low") plan.low.push({ productId: p.id, reasons: r.reasons });
      else plan.skipped.push({ productId: p.id, reason: r.reason });
    }
  }
  return plan;
}

export class UnitRepairRefusal extends Error {
  readonly refuse = true;
}

/** The app's own replay (`InventoryService.recomputeProductInTx`), injected: the only correction writer. */
export type RecomputeInTx = (
  tx: any,
  productId: string,
  opts: { throwOnGap?: boolean; trigger?: string; performedById?: string | null },
) => Promise<{ newAvgCost: number | null; correctionId: string | null } | null>;

export interface UnitRepairApplied {
  productId: string;
  /** The appended COST_BASIS input, and the replay's own correction row (null when none was needed). */
  repairId: string;
  correctionId: string | null;
  averageCostBefore: string;
  averageCostAfter: string;
}

/** Re-derive one product's entry from the locked ledger; refuse unless it is the saved one. */
async function rederive(tx: any, entry: UnitRepairEntry): Promise<void> {
  const p: PlanProduct | null = await tx.product.findFirst({
    where: { id: entry.productId },
    select: PRODUCT_SELECT,
  });
  const r = p ? planProductFrom(p, await readLedger(tx, p.id)) : null;
  if (r?.kind !== "entry" || entryDigest(r.entry) !== entryDigest(entry)) {
    throw new UnitRepairRefusal(
      `product ${entry.productId} changed since the dry run (the plan no longer matches)`,
    );
  }
}

/** Read-only preflight over every selected entry, so a changed product refuses before any write. */
export async function preflight(db: any, entries: UnitRepairEntry[]): Promise<void> {
  for (const e of entries) {
    // eslint-disable-next-line no-await-in-loop
    const done = await db.stockMovement.findFirst({
      where: { productId: e.productId, reference: { startsWith: UNIT_REPAIR_PREFIX } },
      select: { id: true },
    });
    // eslint-disable-next-line no-await-in-loop
    if (!done) await rederive(db, e);
  }
}

/**
 * One product, inside ONE tenant transaction the caller opens: lock, no-op when this plan already wrote its input,
 * re-derive and compare, append the input, run the app's replay (gap must be 0), assert the average, audit.
 */
export async function applyProductInTx(
  tx: any,
  args: {
    tenantId: string;
    planHash: string;
    entry: UnitRepairEntry;
    recompute: RecomputeInTx;
    performedById?: string | null;
  },
): Promise<UnitRepairApplied | null> {
  const { entry } = args;
  await lockProductsForStock(tx, args.tenantId, [entry.productId]);
  const reference = `${UNIT_REPAIR_PREFIX}${args.planHash}`;
  const done = await tx.stockMovement.findFirst({
    where: { productId: entry.productId, reference },
    select: { id: true },
  });
  if (done) return null;
  await rederive(tx, entry);
  const next = new Prisma.Decimal(entry.newAverageCost);
  const repair = await tx.stockMovement.create({
    data: {
      productId: entry.productId,
      type: MovementType.COST_BASIS,
      quantity: new Prisma.Decimal(0),
      unitCost: next,
      avgCostAfter: next,
      stockAfter: new Prisma.Decimal(entry.counter),
      reference,
      notes: `${entry.averageCost} -> ${entry.newAverageCost}`,
      effectiveAt: new Date(),
      performedById: args.performedById ?? null,
    },
    select: { id: true },
  });
  const replay = await args.recompute(tx, entry.productId, {
    trigger: `${UNIT_REPAIR_PREFIX}${args.planHash}`,
    throwOnGap: true,
    performedById: args.performedById ?? null,
  });
  if (
    !replay ||
    replay.newAvgCost == null ||
    new Prisma.Decimal(replay.newAvgCost).sub(next).abs().gte(EPSILON)
  ) {
    throw new UnitRepairRefusal(
      `product ${entry.productId}: the replay's average ${replay?.newAvgCost ?? "none"} is not the plan's ${entry.newAverageCost}`,
    );
  }
  const out: UnitRepairApplied = {
    productId: entry.productId,
    repairId: repair.id,
    correctionId: replay.correctionId,
    averageCostBefore: entry.averageCost,
    averageCostAfter: entry.newAverageCost,
  };
  await tx.auditLog.create({
    data: {
      tenantId: args.tenantId,
      userId: args.performedById ?? null,
      action: "INVENTORY_UNIT_REPAIR_APPLY",
      entityType: "inventory",
      meta: { planHash: args.planHash, repair: out } as unknown as Prisma.InputJsonValue,
    },
  });
  return out;
}

/**
 * Undo one applied product: removes exactly the rows the apply appended (the input and the replay's correction) and puts
 * the stored average back. Refuses when the ledger moved since the apply or the fold no longer gives the old average.
 * `dryRun` runs every check and writes nothing.
 */
export async function reverseProductInTx(
  tx: any,
  args: {
    tenantId: string;
    planHash: string;
    applied: UnitRepairApplied;
    dryRun: boolean;
  },
): Promise<{ productId: string; removedIds: string[]; averageCost: string }> {
  const { applied } = args;
  await lockProductsForStock(tx, args.tenantId, [applied.productId]);
  const ids = [applied.repairId, ...(applied.correctionId ? [applied.correctionId] : [])];
  const rows: Array<{ id: string; reference: string | null; createdAt: Date }> =
    await tx.stockMovement.findMany({
      where: { id: { in: ids }, productId: applied.productId },
      select: { id: true, reference: true, createdAt: true },
    });
  const ref = `${UNIT_REPAIR_PREFIX}${args.planHash}`;
  const repair = rows.find((r) => r.id === applied.repairId);
  if (rows.length !== ids.length || repair?.reference !== ref) {
    throw new UnitRepairRefusal(
      `product ${applied.productId}: the appended rows are not all there`,
    );
  }
  const later = await tx.stockMovement.count({
    where: {
      productId: applied.productId,
      id: { notIn: ids },
      createdAt: { gt: repair.createdAt },
    },
  });
  if (later > 0) {
    throw new UnitRepairRefusal(
      `product ${applied.productId}: ${later} ledger row(s) were written after the repair; reverse by hand`,
    );
  }
  const product: { currentStock: Prisma.Decimal } | null = await tx.product.findFirst({
    where: { id: applied.productId },
    select: { currentStock: true },
  });
  const remaining = (await readLedger(tx, applied.productId)).filter((r) => !ids.includes(r.id));
  const fold = foldLedger(remaining, { isStandard: false, averageCost: null });
  if (
    !product ||
    !fold.stock.eq(product.currentStock) ||
    fold.avg == null ||
    fold.avg.sub(applied.averageCostBefore).abs().gte(EPSILON)
  ) {
    throw new UnitRepairRefusal(
      `product ${applied.productId}: without the appended rows the ledger does not give ${applied.averageCostBefore}`,
    );
  }
  if (!args.dryRun) {
    await tx.stockMovement.deleteMany({ where: { id: { in: ids }, productId: applied.productId } });
    await tx.product.update({
      where: { id: applied.productId },
      data: { averageCost: new Prisma.Decimal(applied.averageCostBefore) },
    });
    await tx.auditLog.create({
      data: {
        tenantId: args.tenantId,
        action: "INVENTORY_UNIT_REPAIR_REVERSE",
        entityType: "inventory",
        meta: { planHash: args.planHash, reversed: applied } as unknown as Prisma.InputJsonValue,
      },
    });
  }
  return { productId: applied.productId, removedIds: ids, averageCost: applied.averageCostBefore };
}
