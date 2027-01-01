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
  subtotal: true,
  createdAt: true,
  updatedAt: true,
  orderItem: { select: { createdAt: true, unitsPerBox: true } },
  invoice: { select: { recurringInvoice: { select: { createdAt: true } } } },
} as const;

/** A stored invoice line as read with `SOLD_UNITS_SELECT` and its product's pack today. */
export interface SoldUnits {
  qty: unknown;
  boxes?: unknown;
  pieces?: unknown;
  unitsPerBox?: unknown;
  unitLabel?: string | null;
  subtotal: unknown;
  createdAt: Date;
  updatedAt: Date;
  orderItem?: { createdAt: Date; unitsPerBox?: number | null } | null;
  invoice?: { recurringInvoice?: { createdAt: Date } | null } | null;
  product?: { unitsPerBox?: number | null } | null;
}

/**
 * W-1999: the answers a line still crosses. Its own pack says it was written at a pack, so an answer given after that pack was
 * stored (`since`) changes neither its pieces nor its cost.
 */
export function answersForCost(
  line: SoldUnits,
  answers: readonly PackIntroRow[],
  since: Date,
): readonly PackIntroRow[] {
  return Number(line.unitsPerBox) > 1 ? answers.filter((a) => a.at <= since) : answers;
}

/**
 * W-1999: a sold line in today's pieces. Its own unit or a split: its qty. Its own pack: qty x pack. No pack stored: the
 * `barePack`, unless a pack answer came after the line, then its qty as written (never a guess, B786). A Boxes answer after
 * the line changed what a piece is. Once a product was answered, a stored pack of 1 says no more than none.
 * Billing copies today's pack onto a loose order or template line, so such a line counts as its source did (a split has its own pack). An estimate or an
 * invoice leaves no source on its copy: once a Pieces answer is on record, a copy with no pack (or 1) stays at its qty.
 */
export function salePieces(
  line: SoldUnits,
  answers: readonly PackIntroRow[] = [],
  barePack = line.product?.unitsPerBox,
): number {
  // No pack on the line, made after an answer: a copy from before it, so it counts the answer's boxes, not today's.
  const copied = !(Number(line.unitsPerBox) > 1) && Number(barePack) > 1;
  const pack = (copied && Number(answers.at(-1)?.to)) || barePack;
  const source = line.orderItem ?? line.invoice?.recurringInvoice;
  const createdAt = source && source.createdAt < line.createdAt ? source.createdAt : line.createdAt;
  const inPieces = answers.filter((a) => a.reading !== "box");
  const stored = Number(line.unitsPerBox) || null;
  const lent =
    source &&
    line.boxes == null &&
    line.pieces == null &&
    !(Number(line.orderItem?.unitsPerBox) > 1) &&
    inPieces.some((a) => a.at > createdAt);
  const unitsPerBox = lent || (answers.length > 0 && stored === 1) ? null : stored;
  const asWritten =
    answers.some((a) => a.at > createdAt) ||
    (!source && !(Number(stored) > 1) && inPieces.length > 0);
  const boxes = introsAfterLine(
    boxIntrosIn(answers),
    { createdAt, unitsPerBox },
    line.product?.unitsPerBox,
  );
  return toPieces({ ...line, unitsPerBox }, line.qty, asWritten ? null : pack) * packFactor(boxes);
}
