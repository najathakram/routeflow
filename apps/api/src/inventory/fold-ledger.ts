import { MovementType, Prisma } from "@prisma/client";
import { capitaliseIntoAverage, costDecimal, nextAverageCost, reverseAverageCost } from "./costing";

/** B562 PR-3 (SA-136 §4): the reference prefix of a replay's own COST_BASIS correction. */
export const REPLAY_CORRECTION_PREFIX = "RECOMPUTE:";
/**
 * A replay correction is the fold's OUTPUT, never an input (see foldLedger). SA-372: all three
 * marks are required — a COST_BASIS row, quantity 0, and the `RECOMPUTE:` reference — so a manual
 * or `B562:REPAIR:` cost-basis row (or any other movement) can never be skipped as one.
 */
export const isReplayCorrection = (m: {
  type: string;
  quantity: Prisma.Decimal | number | string;
  reference: string | null | undefined;
}) =>
  m.type === MovementType.COST_BASIS &&
  new Prisma.Decimal(m.quantity).isZero() &&
  (m.reference?.startsWith(REPLAY_CORRECTION_PREFIX) ?? false);

/** One ledger row as the fold reads it. */
export interface FoldRow {
  type: string;
  quantity: Prisma.Decimal | number | string;
  unitCost: Prisma.Decimal | number | string | null;
  /** W-1483: the dollar value a LANDED_COST row capitalises (null on every other type). */
  costValue?: Prisma.Decimal | number | string | null;
  /**
   * W-2014: the average the live write stamped on this row (write-once). A positive costed ADJUSTMENT reads it as
   * evidence of what the live path did (seed or keep); absent or null means "unknown", never 0.
   */
  avgCostAfter?: Prisma.Decimal | number | string | null;
  reference: string | null;
}

/**
 * B562 PR-3 (SA-136 §4), extracted by row 635 (SA-902 MUST 3): THE cost fold, the only one. Rows must already be in
 * accounting order (effectiveAt, createdAt, id). A running (stock, avg):
 * - COST_BASIS (a manual/owner cost basis, a `B562:REPAIR:` input) ⇒ avg := unitCost; a replay's own `RECOMPUTE:` row
 *   is skipped (isReplayCorrection)
 * - PURCHASE with unitCost ⇒ weighted average update (a negative bill-revert row reverses it)
 * - ADJUSTMENT with unitCost ⇒ weighted forward (qty>0; with an unknown average the row's own avgCostAfter seeds it, W-2014) / exact reverse (qty<0)
 * - LANDED_COST ⇒ avg := (stock × avg + costValue) / stock (a reversal is negative); with no stock, an unknown
 *   average or a result below 0 it cannot be placed:
 *   the fold REPORTS it (`unplaceableAtStock`, the first such row) and folds on with the average unchanged
 * - everything else (SALE / RETURN / WRITE_OFF / quantity-only) ⇒ quantity only
 * STANDARD products carry `averageCost` frozen: quantities only (the live recordPurchase never moves it).
 * `replayProduct` and the D2 average repair both call this; the parity spec pins them equal.
 */
export function foldLedger(
  rows: Iterable<FoldRow>,
  opts: { isStandard: boolean; averageCost: Prisma.Decimal | number | string | null },
): {
  stock: Prisma.Decimal;
  avg: Prisma.Decimal | null;
  hasCostfulHistory: boolean;
  unplaceableAtStock: Prisma.Decimal | null;
} {
  const { isStandard } = opts;
  let stock = new Prisma.Decimal(0);
  let avg: Prisma.Decimal | null =
    isStandard && opts.averageCost != null ? costDecimal(opts.averageCost) : null;
  let hasCostfulHistory = isStandard && avg != null;
  let unplaceableAtStock: Prisma.Decimal | null = null;
  let prevSnap: Prisma.Decimal | null = null;

  for (const m of rows) {
    const qty = new Prisma.Decimal(m.quantity);
    const unitCost = m.unitCost != null ? new Prisma.Decimal(m.unitCost) : null;
    const snap = m.avgCostAfter != null ? new Prisma.Decimal(m.avgCostAfter) : null;

    if (!isStandard) {
      switch (m.type) {
        case MovementType.COST_BASIS:
          if (unitCost != null && !isReplayCorrection(m)) {
            avg = costDecimal(unitCost);
            hasCostfulHistory = true;
          }
          break;
        case MovementType.PURCHASE:
          if (unitCost != null) {
            if (qty.lt(0)) {
              // B846: a bill-revert row is the exact inverse of its receipt — reverse the average
              // (kept when the reversal empties stock), never feed a negative qty to nextAverageCost
              // (stock + qty = 0 divides by zero).
              if (avg != null) {
                avg = reverseAverageCost(stock, avg, qty.neg(), unitCost) ?? avg;
                hasCostfulHistory = true;
              }
            } else {
              avg = nextAverageCost(stock, avg, qty, unitCost);
              hasCostfulHistory = true;
            }
          }
          break;
        case MovementType.ADJUSTMENT:
          // Costed adjustments: a bill-void compensation reverses the average. A variant split's row (W-2014) is
          // read through the average the live write stamped on it: with no known average a positive cost seeds
          // it from that snapshot (none: ignored, as before); a cost of 0 whose snapshot equals the previous
          // row's was a "keep" (no cost known at split), not a real $0, so it moves nothing.
          if (unitCost != null) {
            if (qty.gt(0)) {
              const kept =
                unitCost.isZero() && snap != null && prevSnap != null && snap.eq(prevSnap);
              if (avg == null && unitCost.gt(0) && snap != null) {
                avg = costDecimal(snap);
                hasCostfulHistory = true;
              } else if (avg != null && !kept) avg = nextAverageCost(stock, avg, qty, unitCost);
            } else if (qty.lt(0) && avg != null)
              avg = reverseAverageCost(stock, avg, qty.neg(), unitCost) ?? avg;
          }
          break;
        case MovementType.LANDED_COST: {
          const value = m.costValue != null ? new Prisma.Decimal(m.costValue) : null;
          // SA-1540 A3 D3: a reversal (negative) folds through the same rule; below 0 is unplaceable, never floored here.
          if (value != null && !value.isZero()) {
            const next = capitaliseIntoAverage(stock, avg, value);
            if (next == null) unplaceableAtStock ??= stock;
            else {
              avg = next;
              hasCostfulHistory = true;
            }
          }
          break;
        }
        default:
          // SALE / RETURN / WRITE_OFF: quantity only, average carries forward
          break;
      }
    }

    stock = stock.add(qty);
    prevSnap = snap;
  }
  return { stock, avg, hasCostfulHistory, unplaceableAtStock };
}
