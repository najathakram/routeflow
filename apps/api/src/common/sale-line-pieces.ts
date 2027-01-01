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
 * W-1999: a sold line in today's pieces. Its own unit or a split: its qty. Its own pack: qty x pack (a stored 1 is what a
 * product without a pack writes, so it says nothing). No pack stored: today's pack, unless a pack answer came after the
 * line, then its qty as written (never a guess, B786). A Boxes answer after the line changed what a piece is.
 */
export function salePieces(line: SoldUnits, answers: readonly PackIntroRow[] = []): number {
  const { createdAt } = line;
  const todaysPack = line.product?.unitsPerBox;
  const unitsPerBox = Number(line.unitsPerBox) > 1 ? Number(line.unitsPerBox) : null;
  const answered = answers.some((a) => a.at > createdAt);
  return (
    toPieces({ ...line, unitsPerBox }, line.qty, answered ? null : todaysPack) *
    packFactor(introsAfterLine(boxIntrosIn(answers), { createdAt, unitsPerBox }, todaysPack))
  );
}
