import { countPieces, roundMoney, unitLineCount, type HeldSplitLine } from "@routeflow/pricing";
import { keptLooseSplit, requestsUnit } from "../orders/unit-line-build";
import { displayLineDescription, type LooseLineProduct } from "./invoice-line-name";

/**
 * IF-1S.R PR 1: the ONE list of figures an order line cannot carry, moved out of the sale-edit translator
 * (`correction/invoice-line-to-order-edit.ts` `assertCarriable`) so the recurring sale shape asks the same question.
 * An order line holds a quantity, a price and (for a boxed product) boxes and pieces. It has no line discount, no tax
 * rate of its own, no free units, no selling unit, and its text is the product's (`orderLineInvoiceDescription`).
 * Pure: no read, no lock, no transaction.
 */
export type UncarriedFigure = "discount" | "tax rate" | "free units" | "unit" | "description";

/** A line as someone typed it (an invoice save's line, a recurring template's line). A key left off is not asked about. */
export interface CarriableLine {
  discount?: unknown;
  taxRate?: unknown;
  promoFreeUnits?: number | null;
  unitLabel?: string | null;
  description?: string | null;
}

/** What the order line (or the stored invoice row) holds for the same figures. */
export type CarriableReference = CarriableLine & { product?: LooseLineProduct | null };

const num = (v: unknown) => Number(v ?? 0);
const money = (v: unknown) => roundMoney(num(v));
const text = (v: string | null | undefined) => (v ?? "").trim();

/**
 * The figures `line` carries that `reference` does not, in a fixed order (discount, tax rate, free units, unit,
 * description); empty when the order line can carry it all. With no `reference` (a line that is not on the sale yet) only
 * the figures an order line can never have are asked: a tax rate and a description have nothing to differ from.
 */
export function uncarriedFigures(
  line: CarriableLine,
  reference: CarriableReference | null,
): UncarriedFigure[] {
  const changed: UncarriedFigure[] = [];
  if (line.discount != null && money(line.discount) !== money(reference?.discount))
    changed.push("discount");
  if (line.taxRate != null && reference && num(line.taxRate) !== num(reference.taxRate))
    changed.push("tax rate");
  if (line.promoFreeUnits != null && num(line.promoFreeUnits) !== num(reference?.promoFreeUnits))
    changed.push("free units");
  if (line.unitLabel !== undefined && text(line.unitLabel) !== text(reference?.unitLabel))
    changed.push("unit");
  if (
    reference &&
    line.description != null &&
    text(line.description) !== text(reference.description) &&
    // W-3294: the page shows a bare variant name composed with its family
    text(line.description) !==
      text(displayLineDescription(reference.description, reference.product))
  )
    changed.push("description");
  return changed;
}

/**
 * W-2580: a line's quantity in pieces, the way a stored row holds it. A line sent by its unit name counts that unit
 * (3 = 3 Cases), so it is worth the pack stored on its own row, never the product's live ladder; any other line is
 * already in the row's own figure. W-2801: an unchanged count keeps the row's loose pieces, as the order's writer does.
 */
export const sentPieces = (
  line: { qty?: unknown; unitLabel?: string | null; unitPrice?: unknown },
  row: (HeldSplitLine & { unitPrice?: unknown }) | null | undefined,
): number =>
  keptLooseSplit(line, row)?.qty ??
  (requestsUnit(line)
    ? // W-3832: an unchanged line is its row's own quantity, whatever the split says; at a new price the order counts it again
      row?.unitLabel &&
      text(line.unitLabel) === text(row.unitLabel) &&
      num(line.qty) === unitLineCount(row) &&
      (line.unitPrice == null || money(line.unitPrice) === money(row.unitPrice))
      ? num(row.qty)
      : countPieces([{ quantity: num(line.qty), factor: num(row?.unitsPerBox) || 1 }])
    : num(line.qty));
