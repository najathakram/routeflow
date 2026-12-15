/**
 * W-2149: a scanned line linked to a boxed product (unitsPerBox > 1) whose
 * invoice printed no pack is "undecided" until the user taps Boxes or Pieces.
 * Nothing is pre-selected; the product pack is only a hint.
 *
 * - Boxes saves `packSize` (the hint, or the number the user typed).
 * - Pieces saves `unitLabel: "Piece"` and NO `packSize` key: pack 1 would still
 *   read as unstated (billLineUnit), and `null` is stored as 0 (bill-item-data.ts).
 * - A tap never touches qty or unitCost.
 */
import { PIECE_LABEL } from "@routeflow/pricing";

export type PackChoice = "boxes" | "pieces";

export interface PackChoiceInput {
  /** The linked product's unitsPerBox, if any. */
  productUnitsPerBox?: number | null;
  /** The line's pack: printed on the invoice, or set by a Boxes tap. */
  packSize?: number | null;
  /** Set once the user taps Pieces. */
  choice?: PackChoice;
  /** The editable "Boxes of N" number. */
  ppb?: number | null;
  /** The product pack could not be read (loading, failed, or missing): never treated as loose. */
  productUnknown?: boolean;
}

const isBoxed = (n?: number | null): n is number => typeof n === "number" && n > 1;

export function scanLinePackChoice(i: PackChoiceInput): {
  decided: boolean;
  hint: number | null;
  choice?: PackChoice;
} {
  const hint = isBoxed(i.productUnitsPerBox) ? i.productUnitsPerBox : null;
  if (isBoxed(i.packSize)) return { decided: true, hint, choice: "boxes" };
  if (i.productUnknown) return { decided: false, hint, choice: i.choice };
  if (hint === null) return { decided: true, hint };
  return { decided: i.choice === "pieces", hint, choice: i.choice };
}

/** What a Boxes tap saves; null when no pack of 2 or more is available. */
export function boxesTapPack(i: PackChoiceInput): number | null {
  const n = i.ppb ?? scanLinePackChoice(i).hint;
  return isBoxed(n) && Number.isInteger(n) ? n : null;
}

/** The pack fields a bill line carries: never a `packSize: null` key. */
export function scanLinePackFields(i: PackChoiceInput): { packSize?: number; unitLabel?: string } {
  if (isBoxed(i.packSize)) return { packSize: i.packSize };
  const s = scanLinePackChoice(i);
  return s.hint !== null && s.choice === "pieces" ? { unitLabel: PIECE_LABEL } : {};
}

/** Create stays off while any boxed line is undecided. */
export function undecidedCount(lines: PackChoiceInput[]): number {
  return lines.filter((l) => !scanLinePackChoice(l).decided).length;
}
