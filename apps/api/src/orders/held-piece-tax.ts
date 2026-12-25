import {
  computeCategoryTax,
  hasNullTrio,
  roundMoney,
  type CategoryTaxType,
} from "@routeflow/pricing";
import { isPlainLine } from "../products/pack-history";
import { linePieceQty } from "./line-piece-qty";

/**
 * W-3068 (decision 2026-12-25): a tax per piece the customer was charged stays what it was. An untouched line keeps it to the
 * cent. A touched line whose stored tax fits its rate at the pack it was SOLD in is priced fresh at that pack; one whose tax
 * does not fit (an earlier version left it wrong) keeps its own tax per unit, so no save it could make before is refused.
 * A percentage is never held: it follows the price.
 */
const NOT_PER_PIECE = ["PERCENT_OF_SALE", "NONE"];
const num = (v: unknown) => (v == null ? null : Number(v));

export const hasPieceTax = (li: any): boolean =>
  !!li.trackedCategoryId && !hasNullTrio(li) && !NOT_PER_PIECE.includes(li.categoryTaxType);

/** The line's stored tax is its own rate times its pieces at `pack`. */
export const taxFits = (li: any, pack: number | undefined): boolean =>
  computeCategoryTax({
    taxType: li.categoryTaxType as CategoryTaxType,
    rate: Number(li.categoryTaxRate),
    unitBasisQty: linePieceQty(li, pack),
    lineSubtotal: 0,
  }) === roundMoney(Number(li.categoryTaxAmount));

/** The tax `li` holds from `was`, the same line before the save; null = price it fresh at `soldPack`. */
export function heldPieceTax(was: any, li: any, soldPack: number | undefined): number | null {
  const stored = Number(was?.categoryTaxAmount ?? 0);
  if (!(stored > 0) || !hasPieceTax(li)) return null;
  if (!["productId", "categoryTaxType"].every((k) => was[k] === li[k])) return null;
  if (num(was.categoryTaxRate) !== num(li.categoryTaxRate)) return null;
  if (
    ["qty", "boxes", "pieces", "unitsPerBox"].every((k) => num(was[k]) === num(li[k])) &&
    (was.unitLabel ?? "") === (li.unitLabel ?? "")
  )
    return roundMoney(stored);
  if (!isPlainLine(was) || !isPlainLine(li) || !(Number(was.qty) > 0) || taxFits(was, soldPack))
    return null;
  return roundMoney((stored * Number(li.qty)) / Number(was.qty));
}

/** What lines folded into one held together: 0 (priced fresh) when each tax fits its pack or is 0, else their sum. */
export const foldedPieceTax = (lines: readonly any[], livePack: number): number =>
  lines.every((li) => !Number(li.categoryTaxAmount) || taxFits(li, li.soldPack ?? livePack))
    ? 0
    : roundMoney(lines.reduce((sum, li) => sum + Number(li.categoryTaxAmount ?? 0), 0));

/** The line before the save: by its id, or (a full list writes new rows) by its product and date, its own quantity first. */
export function heldLineOf(held: readonly any[], li: any): any {
  const twins = held.filter(
    (h) => h.productId === li.productId && !!h.createdAt && +h.createdAt === +(li.createdAt ?? 0),
  );
  return (
    held.find((h) => h.id === li.id) ??
    twins.find((h) => Number(h.qty) === Number(li.qty)) ??
    twins[0]
  );
}
