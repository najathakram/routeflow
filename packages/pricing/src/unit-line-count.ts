import { lineAmbiguity } from "./pricing";
import { unitNameKey } from "./unit-levels";

/**
 * #2276 / SA-388 (#938, tier 1): the ONE count function for a stored unit-aware order line — the
 * count of its named unit ("3 Cases"), derived from the server's stored fields. Web (orders/[id]
 * edit) and mobile (edit-items-draft, buyer edit-items) both import this; there are no copies.
 *
 * - `boxes` when it is a positive integer (unit-line-build.ts stores the COUNT there);
 * - else `qty ÷ unitsPerBox` — the line's SNAPSHOT factor — when that factor is an integer ≥ 1 and
 *   `qty` (base pieces) is a POSITIVE integer and a whole multiple of it (factor-1 "Each" lines,
 *   boxes null, land here);
 * - else `null`: LOCKED. There is no safe count, so the caller takes no qty edit and refuses a
 *   price/note edit rather than guessing. Falling back to raw `qty` read base pieces as the count —
 *   a price-only save re-billed a 3-Case line as 36 Cases (12x).
 *
 * Fields are `unknown` so both apps' line shapes (numbers, or Decimal-as-string JSON) fit.
 */
export function unitLineCount(li: {
  qty?: unknown;
  boxes?: unknown;
  unitsPerBox?: unknown;
}): number | null {
  const boxes = li.boxes == null ? null : Number(li.boxes);
  if (boxes != null && Number.isInteger(boxes) && boxes > 0) return boxes;
  const factor = li.unitsPerBox == null ? null : Number(li.unitsPerBox);
  const qty = Number(li.qty);
  if (
    factor != null &&
    Number.isInteger(factor) &&
    factor >= 1 &&
    Number.isInteger(qty) &&
    qty > 0 &&
    qty % factor === 0
  ) {
    return qty / factor;
  }
  return null;
}

/** A line's quantity as stored: base pieces, and their split into whole units and loose pieces. */
export interface LineSplit {
  qty: number;
  boxes: number | null;
  pieces: number | null;
}

/** The columns of a stored order or invoice line its split is read from. */
export interface HeldSplitLine {
  qty?: unknown;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: unknown;
  unitLabel?: string | null;
}

/**
 * W-2801: the split a stored unit line KEEPS while it has its own unit and the count it was stored with. A count can't say
 * the loose pieces of "3 Cases + 8 pcs", so reading an unchanged 3 as whole Cases would cut them. Null when the line now
 * says something else (another count or unit), or has no loose pieces or a split that disagrees with its own `qty`: it is
 * then counted in whole units. W-2871: "0 Cases + 8 pcs" keeps them at its count of 0. The ONE rule: the server saves by it, the order and invoice pages show and price by it.
 */
export function storedUnitSplit(
  line: { qty?: unknown; unitLabel?: string | null },
  stored: HeldSplitLine | null | undefined,
): LineSplit | null {
  if (!stored?.unitLabel || !stored.pieces) return null;
  if (unitNameKey(line.unitLabel ?? "") !== unitNameKey(stored.unitLabel)) return null;
  const count = unitLineCount(stored) ?? (stored.boxes === 0 ? 0 : null);
  if (count !== Number(line.qty)) return null;
  const split = { qty: Number(stored.qty), boxes: stored.boxes ?? null, pieces: stored.pieces };
  return lineAmbiguity({ ...split, unitsPerBox: Number(stored.unitsPerBox) }) ? null : split;
}

/**
 * The most a line may count in its selling unit when its PIECE total may not pass `cap`: `cap` for Each lines, and
 * `floor(cap / unitsPerBox)` Cases for a boxed Case line (cases x unitsPerBox = pieces). `unitsPerBox` null,
 * missing, below 2 or not a whole number returns `cap`; it never divides by 0. B1382: the one bound the buyer cart
 * hook and mobile cart store clamp to.
 */
export function maxLineCount(cap: number, unitsPerBox?: unknown): number {
  const factor = unitsPerBox == null ? null : Number(unitsPerBox);
  if (factor == null || !Number.isInteger(factor) || factor < 2) return cap;
  return Math.floor(cap / factor);
}

/**
 * The one limit sentence the buyer surfaces show when a count hits `max` (cart row, shop stepper, Add, edit grids):
 * "The most you can order at once is 8,333 cases." `word` is the unit in lower-case plural; none ends at the number.
 * Built per line at render time, never once at module load. Web and mobile both call it (B1395 moved it here).
 */
export function limitLine(max: number, word?: string): string {
  return `The most you can order at once is ${max.toLocaleString("en-US")}${word ? ` ${word}` : ""}.`;
}
