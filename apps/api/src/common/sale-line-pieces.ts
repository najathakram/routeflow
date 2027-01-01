import { toPieces } from "@routeflow/pricing";
import {
  boxIntrosIn,
  introsAfterLine,
  packFactor,
  type PackIntroRow,
} from "../products/pack-intro-undo";

/** What a stored invoice line says about its units. Every reader that costs a sold line selects exactly these. */
export const SOLD_UNITS_SELECT = {
  qty: true,
  boxes: true,
  pieces: true,
  unitsPerBox: true,
  unitLabel: true,
  createdAt: true,
} as const;

/** A stored invoice line as read with `SOLD_UNITS_SELECT` and its product's pack today. */
export interface SoldUnits {
  qty: unknown;
  boxes?: unknown;
  pieces?: unknown;
  unitsPerBox?: unknown;
  unitLabel?: string | null;
  createdAt: Date;
  product?: { unitsPerBox?: number | null } | null;
}

/**
 * W-1999: a sold line in today's pieces. Its own unit or a split: its qty. Its own pack: qty x pack. No pack stored: the
 * `barePack`, unless a pack answer came after the line, then its qty as written (never a guess, B786). A Boxes answer after
 * the line changed what a piece is. Once a product was answered, a stored pack of 1 says no more than none.
 */
export function salePieces(
  line: SoldUnits,
  answers: readonly PackIntroRow[] = [],
  barePack = line.product?.unitsPerBox,
): number {
  const { createdAt } = line;
  const own = Number(line.unitsPerBox) || null;
  const unitsPerBox = answers.length > 0 && own === 1 ? null : own;
  const answered = answers.some((a) => a.at > createdAt);
  const boxes = introsAfterLine(
    boxIntrosIn(answers),
    { createdAt, unitsPerBox },
    line.product?.unitsPerBox,
  );
  return (
    toPieces({ ...line, unitsPerBox }, line.qty, answered ? null : barePack) * packFactor(boxes)
  );
}
