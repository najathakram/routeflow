import { computeMarginFraction, roundMoney } from "./pricing";

/**
 * W-1479: the ONE text of a purchase-order line's cost read-out, shared by every PO screen. All costs are
 * per PIECE. The change is this order's cost against the AVERAGE cost; the margin is the selling price over
 * this order's cost. Both percents round through `roundMoney` (half away from zero, after the 4 dp snap) at
 * one decimal. "Last PO price" is the unit cost on the newest received purchase order, NOT the ledger LAST_COST that
 * costs a sale (a vendor bill with no PO feeds that one, not this); no qty * cost math lives here or in a screen.
 *
 * Null when the read carries no cost at all (a viewer who may not see cost, or nothing known): the line is
 * then hidden entirely.
 */
export interface PoLineCostFigures {
  lastPoPrice?: number | null;
  averageCost?: number | null;
  /** This order's per-piece cost for the line (null or 0 = not entered yet). */
  thisCost?: number | null;
  /** Per SELLING unit (a box when `unitsPerBox` > 1), like `computeMarginFraction`'s price. */
  pricePerUnit?: number | null;
  /** The product's live pack, so the per-piece cost is brought onto the price's basis. */
  unitsPerBox?: number | null;
}

const known = (n: number | null | undefined): n is number => n != null && Number.isFinite(n);

const money = (n: number): string => roundMoney(n).toFixed(2);

/**
 * A percent to one decimal. The rounding is `roundMoney` (half away, 4 dp snap) applied to tenths of a percent
 * (`roundMoney(p / 10)` is p at 0.1); `toFixed` below only formats the already-rounded number.
 */
function percent(fraction: number, signed: boolean): string {
  const p = roundMoney((fraction * 100) / 10) * 10;
  if (p === 0) return "0.0%";
  return `${signed && p > 0 ? "+" : ""}${p.toFixed(1)}%`;
}

export function poLinePriceText(f: PoLineCostFigures): string | null {
  // Absent (undefined) = the viewer may not see cost: hide the line. A cost viewer's read always carries the
  // keys, null when unknown, and an unknown last PO price reads "—" (never 0, never blank).
  if (f.lastPoPrice === undefined && f.averageCost === undefined && f.pricePerUnit === undefined) {
    return null;
  }
  const parts: string[] = [];
  if (f.lastPoPrice !== undefined) {
    parts.push(`last PO price ${known(f.lastPoPrice) ? money(f.lastPoPrice) : "\u2014"}`);
  }
  if (known(f.averageCost)) parts.push(`average ${money(f.averageCost)}`);
  const hasThis = known(f.thisCost) && f.thisCost > 0;
  if (hasThis) parts.push(`this order ${money(f.thisCost as number)}`);
  if (hasThis && known(f.averageCost) && f.averageCost > 0) {
    parts.push(percent(((f.thisCost as number) - f.averageCost) / f.averageCost, true));
  }
  if (hasThis && known(f.pricePerUnit)) {
    const m = computeMarginFraction(f.pricePerUnit, f.thisCost, f.unitsPerBox);
    if (m != null) parts.push(`margin ${percent(m, false)}`);
  }
  if (parts.length === 0) return null;
  return parts[0].charAt(0).toUpperCase() + parts.join(", ").slice(1);
}
