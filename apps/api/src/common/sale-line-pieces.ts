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

/** The line's own stored pack. A stored 1 is what a product without a pack writes, so it says nothing. */
const ownPack = (line: SoldUnits): number | null =>
  Number(line.unitsPerBox) > 1 ? Number(line.unitsPerBox) : null;

const answersAfter = (line: SoldUnits, answers: readonly PackIntroRow[]) =>
  answers.filter((a) => a.at > line.createdAt);

/**
 * W-1999: the pieces of a sold line, `onSaleDay` as the business counted that day and `today` as it counts now. A line with
 * its own unit or a split: its qty. Its own pack: qty x pack. No pack stored: today's pack, unless the product got its pack
 * answer after the line was made, then its qty as written (never a guess, B786). A Boxes answer changed what a piece is, so
 * the two counts differ by it; a line entered on the other side of the answer than its sale day crosses it too.
 */
export function salePieces(
  line: SoldUnits,
  saleDay: Date,
  answers: readonly PackIntroRow[] = [],
): { onSaleDay: number; today: number } {
  const todaysPack = line.product?.unitsPerBox;
  const unitsPerBox = ownPack(line);
  const written = toPieces(
    { ...line, unitsPerBox },
    line.qty,
    answersAfter(line, answers).length > 0 ? null : todaysPack,
  );
  const boxes = boxIntrosIn(answers);
  const crossed = introsAfterLine(boxes, { createdAt: line.createdAt, unitsPerBox }, todaysPack);
  const bySaleDay = crossed.filter((i) => i.at <= saleDay);
  const sinceSaleDay = boxes.filter((i) => i.at > saleDay && i.at <= line.createdAt);
  return {
    onSaleDay: (written * packFactor(bySaleDay)) / packFactor(sinceSaleDay),
    today: written * packFactor(crossed),
  };
}

/**
 * The first pack answer that came after a line which says nothing about its own unit, else null. No record tells whether such
 * a line and the cost of its day were per box or per piece, so `salePieces` keeps its qty and a person looks at it.
 */
export function packAnswerAfterBareLine(
  line: SoldUnits,
  answers: readonly PackIntroRow[],
): PackIntroRow | null {
  const bare = !line.unitLabel?.trim() && line.boxes == null && line.pieces == null;
  return (bare && ownPack(line) == null && answersAfter(line, answers)[0]) || null;
}
