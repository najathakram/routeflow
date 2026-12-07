import { computeMarginFraction, roundMoney } from "./pricing";

/**
 * W-1479: the ONE text of a purchase-order line's cost read-out, shared by every PO screen. All costs are
 * per PIECE. The change is this order's cost against the AVERAGE cost; the margin is the selling price over
 * this order's cost. Both percents round through `roundMoney` (half away from zero, after the 4 dp snap) at
 * one decimal; no qty * cost math lives here or in a screen.
 *
 * Null when the read carries no cost at all (a viewer who may not see cost, or nothing known): the line is
 * then hidden entirely.
 */
export interface PoLineCostFigures {
  lastCost?: number | null;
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

/** A percent to one decimal, the way the margin hint prints it (`MarginHint`: `(x * 100).toFixed(1)`). */
function percent(fraction: number, signed: boolean): string {
  const p = fraction * 100;
  if (Number(p.toFixed(1)) === 0) return "0.0%";
  return `${signed && p > 0 ? "+" : ""}${p.toFixed(1)}%`;
}

export function poLineCostText(f: PoLineCostFigures): string | null {
  if (!known(f.lastCost) && !known(f.averageCost) && !known(f.pricePerUnit)) return null;
  const parts: string[] = [];
  if (known(f.lastCost)) parts.push(`last ${money(f.lastCost)}`);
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
