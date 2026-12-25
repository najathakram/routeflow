import {
  computeCategoryTax,
  hasNullTrio,
  roundMoney,
  type CategoryTaxType,
} from "@routeflow/pricing";
import { isPlainLine, packSizeOf } from "../products/pack-history";
import { linePieceQty } from "./line-piece-qty";

/**
 * W-3068 (decision 2026-12-25, amendment 1): a tax per piece the customer was charged stays what it was. An untouched line
 * keeps it to the cent. A touched line (quantity, price) is priced at the pack it was SOLD in. If its stored tax does not fit
 * that pack (an earlier version left it wrong) and that is not today's pack: too little is put right, too much falls with the
 * quantity but never grows, so what was paid is not suddenly too much. A percentage is never held: it follows the price.
 */
const NOT_PER_PIECE = ["PERCENT_OF_SALE", "NONE"];
const TAX_KEYS = ["productId", "categoryTaxType", "categoryTaxRate"];
const MONEY_KEYS = ["qty", "boxes", "pieces", "unitsPerBox", "unitLabel", "unitPrice"];
const same = (a: any, b: any, keys: string[]) =>
  keys.every((k) => String(a[k] ?? "") === String(b[k] ?? "") || Number(a[k]) === Number(b[k]));

export const hasPieceTax = (li: any): boolean =>
  !!li.trackedCategoryId && !hasNullTrio(li) && !NOT_PER_PIECE.includes(li.categoryTaxType);

/** The line's own rate times its pieces at `pack`. */
const pieceTax = (li: any, pack: number): number =>
  computeCategoryTax({
    taxType: li.categoryTaxType as CategoryTaxType,
    rate: Number(li.categoryTaxRate),
    unitBasisQty: linePieceQty(li, pack),
    lineSubtotal: 0,
  });
const taxFits = (li: any, pack: number): boolean =>
  pieceTax(li, pack) === roundMoney(Number(li.categoryTaxAmount));

/** A line counted in selling units, whether it stored its pack or not. */
export const countsUnits = (li: any): boolean => isPlainLine({ ...li, unitsPerBox: null });

/** The tax of `li` after the save. `was` is the same line before it; `fresh` its tax priced now at `sold`, its sold pack. */
export function heldPieceTax(
  was: any,
  li: any,
  sold: unknown,
  live: unknown,
  fresh: number,
): number {
  const stored = Number(was?.categoryTaxAmount ?? 0);
  if (!(stored > 0) || !hasPieceTax(li) || !same(was, li, TAX_KEYS)) return fresh;
  if (same(was, li, MONEY_KEYS)) return roundMoney(stored);
  const pack = packSizeOf(sold);
  if (pack === packSizeOf(live) || !countsUnits(was) || !countsUnits(li)) return fresh;
  if (!(Number(was.qty) > 0) || taxFits(was, pack)) return fresh;
  return Math.max(fresh, roundMoney(stored * Math.min(1, Number(li.qty) / Number(was.qty))));
}

/** What lines folded into one held together, by the same rule; 0 = priced fresh by the recompute. */
export function foldedPieceTax(lines: readonly any[]): number {
  const { soldPack } = lines[0]; // lines sold in two packs never fold; unset = today's
  if (soldPack == null) return 0;
  if (lines.every((li) => !Number(li.categoryTaxAmount) || taxFits(li, soldPack))) return 0;
  const sum = (k: string) => lines.reduce((n, li) => n + Number(li[k] ?? 0), 0);
  return Math.max(
    roundMoney(sum("categoryTaxAmount")),
    pieceTax({ ...lines[0], qty: sum("qty") }, soldPack),
  );
}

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
