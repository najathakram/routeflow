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
import {
  assertReplayAverage,
  D2Refusal,
  ledgerTailOf,
  type RecomputeInTx,
} from "../b562-repair/d2-repair";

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
export const PACK_INTRO_NOTE = /^Units per box set to /;

export interface UnitRepairHandSet {
  /** The StockMovement ids of the typed costs read as box prices. */
  rowIds: string[];
  /** What the product's cost was before the repair (the stored per-piece average). */
  old: string;
  /** The typed figure read as a box price (the last one). */
  perBox: string;
  perPiece: string;
  /** The bills' per-piece average just before the typed cost (what it was read against). */
  replayedPieceCost: string;
}
/** What a customer needs to fix a Set cost by hand: the figures behind a LOW HAND_SET_UNCONFIRMED row. */
export interface UnitRepairUnconfirmed {
  detail: string;
  unitsPerBox: number;
  typed: string;
  /** The bills' piece cost before the typed cost, or "no bill". */
  replayedPieceCost: string;
  old: string;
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
  low: Array<{ productId: string; reasons: string[] } & Partial<UnitRepairUnconfirmed>>;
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

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export const entryDigest = (e: UnitRepairEntry): string =>
  sha([
    e.productId,
    e.unitsPerBox,
    e.counter,
    e.averageCost,
    e.ledgerRows,
    e.ledgerTail,
    e.newAverageCost,
    e.handSet?.rowIds ?? null,
  ]);

/** The plan hash: every entry's digest, in product-id order. */
export const planHashOf = (entries: UnitRepairEntry[]): string =>
  sha(entries.map((e) => `${e.productId}:${entryDigest(e)}`).sort());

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
  | {
      kind: "low";
      reasons: string[];
      handSetUnconfirmed: UnitRepairUnconfirmed | null;
      kept: UnitRepairKept[];
    }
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

  const perPiece = (cost: Prisma.Decimal | number | string) =>
    new Prisma.Decimal(pieceCostFromSellingUnit(String(cost), upb));
  const resolved: LedgerRow[] = ledger.map((r, i) =>
    boxIdx.has(i) ? { ...r, unitCost: perPiece(r.unitCost!) } : r,
  );
  const kept: UnitRepairKept[] = [];
  const handRows: LedgerRow[] = [];
  let lastReplayed = "";
  const unc = { details: [] as string[], typed: "", replayed: "no bill" };
  ledger.forEach((r, i) => {
    if (i <= packIdx || !isHandSet(r)) return;
    const replayed = foldLedger(resolved.slice(0, i), { isStandard: false, averageCost: null }).avg;
    const typed = Number(r.unitCost);
    const box = replayed ? costPerSellingUnit(Number(replayed), upb) : 0;
    if (replayed && box > 0 && Math.abs(typed - box) <= HAND_SET_TOLERANCE * box) {
      // A typed box price is confirmable only with a bill after the pack change and a price it would undercut.
      // Ratio 1 (not BOX_COST_SUSPECT_RATIO): read as a piece price, the box would sell below cost.
      const hasBill = ledger.some(
        (b, j) =>
          j > packIdx && j < i && b.type === MovementType.PURCHASE && Number(b.unitCost) > 0,
      );
      const detail = !hasBill
        ? "no bill after the pack change to check against"
        : !(boxPrice > 0)
          ? "no selling price to check against"
          : costPerSellingUnit(typed, upb) > boxPrice
            ? null
            : "the selling price does not show a box price";
      if (detail) {
        unc.details.push(detail);
        unc.typed = dec(r.unitCost!);
        if (hasBill) unc.replayed = replayed.toString();
        return;
      }
      resolved[i] = { ...r, unitCost: perPiece(r.unitCost!) };
      handRows.push(r);
      lastReplayed = replayed.toString();
    } else if (boxIdx.size > 0) {
      kept.push({
        productId: p.id,
        rowId: r.id,
        value: dec(r.unitCost!),
        replayedPieceCost: replayed ? replayed.toString() : "none",
      });
    }
  });
  if (boxIdx.size === 0 && handRows.length === 0 && !unc.details.length) return { kind: "none" };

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
    reasons.push("UNPLACEABLE_CHARGE");
  if (adjustmentBoxRows.length) reasons.push("UNCORRECTED_BOX_ROW");
  if (fixed.avg == null) reasons.push("NO_COST_HISTORY");
  if (unc.details.length) reasons.push("HAND_SET_UNCONFIRMED");
  if (reasons.length) {
    const handSetUnconfirmed = unc.details.length
      ? {
          detail: unc.details.join("; "),
          unitsPerBox: upb,
          typed: unc.typed,
          replayedPieceCost: unc.replayed,
          old: p.averageCost == null ? "none" : dec(p.averageCost),
        }
      : null;
    return { kind: "low", reasons, handSetUnconfirmed, kept };
  }
  const next = fixed.avg!;
  if (next.sub(p.averageCost!).abs().lt(EPSILON))
    return { kind: "skip", reason: "ALREADY_CORRECT", kept };

  const tail = ledgerTailOf(ledger);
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
            replayedPieceCost: lastReplayed,
          }
        : null,
    },
  };
}

const select = <K extends string>(...keys: K[]) =>
  Object.fromEntries(keys.map((k) => [k, true])) as Record<K, true>;
const LEDGER_SELECT = select(
  "id",
  "type",
  "quantity",
  "unitCost",
  "costValue",
  "avgCostAfter",
  "reference",
  "notes",
  "effectiveAt",
  "createdAt",
);
const PRODUCT_SELECT = select(
  "id",
  "unitsPerBox",
  "pricePerUnit",
  "currentStock",
  "averageCost",
  "costingMethod",
);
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
      else if (r.kind === "low")
        plan.low.push({ productId: p.id, reasons: r.reasons, ...r.handSetUnconfirmed });
      else plan.skipped.push({ productId: p.id, reason: r.reason });
    }
  }
  return plan;
}

/** The d2 refusal (`refuse = true`: the wrapper exits 1, nothing written). */
export { D2Refusal as UnitRepairRefusal } from "../b562-repair/d2-repair";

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
    throw new D2Refusal(
      `product ${entry.productId} changed since the dry run (the plan no longer matches)`,
    );
  }
}

const REVERSE_PREFIX = `${UNIT_REPAIR_PREFIX}REVERSE:`;

/** Refuse when the product carries a UNIT-REPAIR row of ANY plan but this one (its input, or its own reverse). */
async function assertNoOtherRepair(db: any, productId: string, planHash: string): Promise<boolean> {
  const rows: Array<{ reference: string | null }> = await db.stockMovement.findMany({
    where: { productId, reference: { startsWith: UNIT_REPAIR_PREFIX } },
    select: { reference: true },
  });
  const own = new Set([`${UNIT_REPAIR_PREFIX}${planHash}`, `${REVERSE_PREFIX}${planHash}`]);
  if (rows.some((r) => !own.has(r.reference ?? ""))) {
    throw new D2Refusal(
      `product ${productId} carries another plan's UNIT-REPAIR row; take a new dry run`,
    );
  }
  return rows.some((r) => r.reference === `${UNIT_REPAIR_PREFIX}${planHash}`);
}

/** Read-only preflight over every selected entry, so a changed product refuses before any write. */
export async function preflight(db: any, entries: UnitRepairEntry[], planHash: string) {
  for (const e of entries) {
    // eslint-disable-next-line no-await-in-loop
    const done = await assertNoOtherRepair(db, e.productId, planHash);
    // eslint-disable-next-line no-await-in-loop
    if (!done) await rederive(db, e);
  }
}

/**
 * THE writer of this runner's rows (the census names this function): one quantity-0 COST_BASIS input, stock untouched.
 * The apply and the undo both go through it; the app's replay then sets the average.
 */
async function appendCostBasisInTx(
  tx: any,
  a: {
    productId: string;
    cost: Prisma.Decimal;
    counter: Prisma.Decimal;
    reference: string;
    notes: string;
  },
): Promise<string> {
  const row = await tx.stockMovement.create({
    data: {
      productId: a.productId,
      type: MovementType.COST_BASIS,
      quantity: new Prisma.Decimal(0),
      unitCost: a.cost,
      avgCostAfter: a.cost,
      stockAfter: a.counter,
      reference: a.reference,
      notes: a.notes,
      effectiveAt: new Date(),
    },
    select: { id: true },
  });
  return row.id;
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
  await lockProductsForStock(tx, args.tenantId, [entry.productId], { forUpdate: true });
  if (await assertNoOtherRepair(tx, entry.productId, args.planHash)) return null;
  await rederive(tx, entry);
  const next = new Prisma.Decimal(entry.newAverageCost);
  const repairId = await appendCostBasisInTx(tx, {
    productId: entry.productId,
    cost: next,
    counter: new Prisma.Decimal(entry.counter),
    reference: `${UNIT_REPAIR_PREFIX}${args.planHash}`,
    notes: `${entry.averageCost} -> ${entry.newAverageCost}`,
  });
  const replay = await args.recompute(tx, entry.productId, {
    trigger: `${UNIT_REPAIR_PREFIX}${args.planHash}`,
    throwOnGap: true,
    performedById: args.performedById ?? null,
  });
  assertReplayAverage(replay, next, entry.productId, "the plan's");
  const out: UnitRepairApplied = {
    productId: entry.productId,
    repairId,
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

export interface UnitRepairReversed {
  productId: string;
  /** The appended mirror input and the replay's correction row; empty on a dry run or when already reversed. */
  appendedIds: string[];
  averageCost: string;
  alreadyReversed: boolean;
}

/**
 * Undo one applied product by APPENDING a mirror COST_BASIS input (`UNIT-REPAIR:REVERSE:<planHash>`, the old average)
 * through the same writer as the apply, then the app's replay. Nothing is deleted or rewritten. Refuses when a ledger row
 * was written after the repair, or when the replay does not land on the old average. `dryRun` checks and writes nothing.
 */
export async function reverseProductInTx(
  tx: any,
  args: {
    tenantId: string;
    planHash: string;
    applied: UnitRepairApplied;
    dryRun: boolean;
    recompute: RecomputeInTx;
    performedById?: string | null;
  },
): Promise<UnitRepairReversed> {
  const { applied } = args;
  const done = (appendedIds: string[], alreadyReversed = false): UnitRepairReversed => ({
    productId: applied.productId,
    appendedIds,
    averageCost: applied.averageCostBefore,
    alreadyReversed,
  });
  await lockProductsForStock(tx, args.tenantId, [applied.productId], { forUpdate: true });
  await assertNoOtherRepair(tx, applied.productId, args.planHash);
  const reverseRef = `${REVERSE_PREFIX}${args.planHash}`;
  if (
    await tx.stockMovement.findFirst({
      where: { productId: applied.productId, reference: reverseRef },
      select: { id: true },
    })
  ) {
    return done([], true);
  }
  const ours = [applied.repairId, ...(applied.correctionId ? [applied.correctionId] : [])];
  const rows: Array<{ id: string; reference: string | null; createdAt: Date }> =
    await tx.stockMovement.findMany({
      where: { id: { in: ours }, productId: applied.productId },
      select: { id: true, reference: true, createdAt: true },
    });
  const repair = rows.find((r) => r.id === applied.repairId);
  if (
    rows.length !== ours.length ||
    repair?.reference !== `${UNIT_REPAIR_PREFIX}${args.planHash}`
  ) {
    throw new D2Refusal(`product ${applied.productId}: the appended rows are not all there`);
  }
  const later = await tx.stockMovement.count({
    where: {
      productId: applied.productId,
      id: { notIn: ours },
      createdAt: { gt: repair.createdAt },
    },
  });
  if (later > 0) {
    throw new D2Refusal(
      `product ${applied.productId}: ${later} ledger row(s) were written after the repair; restore from the backup instead`,
    );
  }
  const product: { currentStock: Prisma.Decimal } | null = await tx.product.findFirst({
    where: { id: applied.productId },
    select: { currentStock: true },
  });
  const fold = foldLedger(await readLedger(tx, applied.productId), {
    isStandard: false,
    averageCost: null,
  });
  if (!product || !fold.stock.eq(product.currentStock)) {
    throw new D2Refusal(`product ${applied.productId}: the ledger does not explain the counter`);
  }
  if (args.dryRun) return done([]);
  const before = new Prisma.Decimal(applied.averageCostBefore);
  const mirrorId = await appendCostBasisInTx(tx, {
    productId: applied.productId,
    cost: before,
    counter: product.currentStock,
    reference: reverseRef,
    notes: `${applied.averageCostAfter} -> ${applied.averageCostBefore}`,
  });
  const replay = await args.recompute(tx, applied.productId, {
    trigger: reverseRef,
    throwOnGap: true,
    performedById: args.performedById ?? null,
  });
  assertReplayAverage(replay, before, applied.productId, "the old average");
  await tx.auditLog.create({
    data: {
      tenantId: args.tenantId,
      userId: args.performedById ?? null,
      action: "INVENTORY_UNIT_REPAIR_REVERSE",
      entityType: "inventory",
      meta: {
        planHash: args.planHash,
        reversed: applied,
        mirrorId,
      } as unknown as Prisma.InputJsonValue,
    },
  });
  return done([mirrorId, ...(replay.correctionId ? [replay.correctionId] : [])]);
}
