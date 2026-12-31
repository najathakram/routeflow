import { linePack, normalizeBoxesPieces, roundMoney, roundUnitCost } from "./pricing";

/**
 * Purchase-order line money: ONE builder that the API (create/update) and the web/mobile forms all import.
 *
 * A line is entered in one of two denominations, and `packSize` is the marker (Senior Architect ruling
 * 2026-09-22, no migration): a NON-NULL `packSize` means the cost was entered PER CASE of that size; null means
 * per piece. For a case line the document total is computed from the ENTERED figures,
 *   totalCost = roundMoney(caseCost x (cases + loosePieces / packSize)),
 * and stored exactly. The per-piece `unitCost` (caseCost / packSize at 4 dp) exists for COSTING only (stock lots,
 * average cost) and is NEVER multiplied back up into a document total: 12 pieces at 0.9167 is 11.0004, and
 * 1,000 cases of that is $11,000.40, not the $11,000.00 that was typed. For a per-piece line the total is
 * roundMoney(qtyOrdered x unitCost).
 */

export interface POCaseLineInput {
  /** Pieces per case (integer > 1): the denomination the cost was entered in. */
  packSize: number;
  /** Cost per CASE as entered. */
  caseCost: number;
  /** Whole cases ordered. */
  cases: number;
  /** Loose pieces beyond whole cases (rolled into cases at packSize). */
  loosePieces?: number;
}

export interface POPieceLineInput {
  /** Pieces ordered (3 dp, Decimal(10,3)). */
  qtyOrdered: number;
  /** Cost per PIECE (4 dp, Decimal(10,4)). */
  unitCost: number;
}

export interface POLineAmounts {
  /** Pieces ordered, exact for a case line (cases x packSize + loose). */
  qtyOrdered: number;
  /** Per-piece cost at 4 dp, for costing only. */
  unitCost: number;
  /** The exact line total for the document (2 dp). */
  totalCost: number;
  /** Non-null = the cost was entered per case of this size. */
  packSize: number | null;
  /** The case cost as entered (null for a per-piece line). */
  caseCost: number | null;
}

const isCaseInput = (i: POCaseLineInput | POPieceLineInput): i is POCaseLineInput =>
  (i as POCaseLineInput).caseCost !== undefined;

const wholeNonNegative = (n: unknown) => Number.isFinite(Number(n)) && Number(n) >= 0;

/** `Decimal(10,3)` quantity precision. */
export const round3 = (n: number) => Math.round(Number((n * 1000).toFixed(4))) / 1000;

/** Builds the stored amounts of one PO line. Throws RangeError on an input no valid line can have. */
export function buildPOLine(input: POCaseLineInput | POPieceLineInput): POLineAmounts {
  if (isCaseInput(input)) {
    const pack = Number(input.packSize);
    if (!Number.isInteger(pack) || pack <= 1) {
      throw new RangeError(`a case line needs a whole packSize above 1, got ${input.packSize}`);
    }
    const caseCost = Number(input.caseCost);
    if (!Number.isFinite(caseCost) || caseCost < 0) {
      throw new RangeError(`caseCost must be a non-negative number, got ${input.caseCost}`);
    }
    const cases = Number(input.cases);
    const loose = Number(input.loosePieces ?? 0);
    if (!wholeNonNegative(cases) || !Number.isInteger(cases)) {
      throw new RangeError(`cases must be a whole number, got ${input.cases}`);
    }
    if (!wholeNonNegative(loose) || !Number.isInteger(loose)) {
      throw new RangeError(`loosePieces must be a whole number, got ${input.loosePieces}`);
    }
    const qtyOrdered = cases * pack + loose;
    return {
      qtyOrdered,
      unitCost: roundUnitCost(caseCost / pack),
      // caseCost x (cases + loose / pack) evaluated as (caseCost x pieces) / pack: one rounding, at the end
      totalCost: roundMoney((caseCost * qtyOrdered) / pack),
      packSize: pack,
      caseCost,
    };
  }
  const qtyOrdered = round3(Number(input.qtyOrdered));
  const unitCost = Number(input.unitCost);
  if (!Number.isFinite(qtyOrdered) || qtyOrdered < 0) {
    throw new RangeError(`qtyOrdered must be a non-negative number, got ${input.qtyOrdered}`);
  }
  if (!Number.isFinite(unitCost) || unitCost < 0) {
    throw new RangeError(`unitCost must be a non-negative number, got ${input.unitCost}`);
  }
  return {
    qtyOrdered,
    unitCost,
    totalCost: roundMoney(qtyOrdered * unitCost),
    packSize: null,
    caseCost: null,
  };
}

/**
 * The case cost an operator sees for a STORED line. When the line's exact `totalCost` and `qtyOrdered` are known
 * it is derived FROM THE TOTAL: `totalCost x packSize / qtyOrdered` (a new exact row, 1,000 cases stored at
 * $11,000.00, reads back 11 whatever its 4 dp per-piece cost is). Without them (no stored total) it falls back to
 * `unitCost x packSize` at 4 dp. An OLD drifted row (0.9167 a piece, total 11,000.40) reads back 11.0004: shown
 * honestly, never masked, so the operator re-enters 11.00. Existing rows are read as stored and never rewritten.
 */
export function derivedCaseCost(
  unitCost: number,
  packSize: number,
  exact?: { totalCost?: number | null; qtyOrdered?: number | null },
): number {
  const pack = Number(packSize);
  if (!Number.isInteger(pack) || pack <= 1) return roundUnitCost(Number(unitCost) || 0);
  const total = Number(exact?.totalCost);
  const qty = Number(exact?.qtyOrdered);
  if (exact?.totalCost != null && Number.isFinite(total) && total > 0 && qty > 0) {
    return roundUnitCost((total * pack) / qty);
  }
  return roundUnitCost((Number(unitCost) || 0) * pack);
}

/**
 * W-1756 (SA-1556): is a sent case cost just the STORED row read back? A form shows a stored case line at
 * `derivedCaseCost` (from the 2 dp total) and sends that figure back unchanged. With a loose piece it is not the
 * figure typed (13.33 x 3 / 4 = 9.9975, not 10), so rebuilding the line from it would move the stored per-piece
 * cost (3.3333 to 3.3325) on a save that changed nothing. True only when the pack is unchanged and the sent case
 * cost equals the read-back exactly at 4 dp; then the caller keeps the stored per-piece cost. The server judges it
 * against the row it read under the PO lock, never a figure from the client (a case cost derived from an older copy
 * does not match the fresh row, so it is treated as entered).
 */
export function keepsStoredCost(
  stored: {
    unitCost: number;
    packSize: number | null;
    totalCost?: number | null;
    qtyOrdered?: number | null;
  },
  sent: { packSize: number; caseCost: number },
): boolean {
  // a row with no stored pack is read back at the pack the form used (the product's live pack, B699): the sent one
  const pack = stored.packSize == null ? Number(sent.packSize) : Number(stored.packSize);
  if (!Number.isInteger(pack) || pack <= 1) return false;
  if (Number(sent.packSize) !== pack) return false;
  const caseCost = Number(sent.caseCost);
  if (!Number.isFinite(caseCost)) return false;
  return roundUnitCost(caseCost) === derivedCaseCost(Number(stored.unitCost), pack, stored);
}

/**
 * W-1756 (SA-1556 c1, SA-B 7296901810): the case cost K that a KEPT line (`keepsStoredCost`) is totalled at when its
 * quantity changes; its stored per-piece cost stays. First the total-derived case cost (`derivedCaseCost`), kept
 * when it reproduces the stored per-piece cost: exact for every whole-box row (1,000 cases of 12 at $11,000.00 reads
 * 11). Otherwise the per-piece cost x pack at 4 dp: a loose-piece row's 2 dp total bent its read-back (13.33 x 3 / 4
 * = 9.9975), so 3.3333 x 3 = 9.9999. Never per-piece x pieces. The stated limit: the typed case cost is not stored,
 * so a loose-piece row grown to 1,001 boxes reads 10,009.90 against 10,010.00 typed; storing it is its own item.
 */
export function keptCaseCost(stored: {
  unitCost: number;
  packSize: number | null;
  totalCost?: number | null;
  qtyOrdered?: number | null;
}): number {
  const unitCost = Number(stored.unitCost) || 0;
  const pack = Number(stored.packSize);
  const fromTotal = derivedCaseCost(unitCost, pack, stored);
  if (roundUnitCost(fromTotal / pack) === roundUnitCost(unitCost)) return fromTotal;
  return roundUnitCost(unitCost * pack);
}

/** A PO line's stored row as an edit reads it (numbers). */
export interface StoredPOLineRow {
  unitCost: number;
  packSize: number | null;
  totalCost: number | null;
  qtyOrdered: number;
}

/**
 * W-1756 (R-2388): an EDITED case line's stored amounts, the ONE rule the server save, the web save check and the web
 * preview all use. `stored` is the line's stored row, or null for a new line (or a line whose product changed: the
 * caller passes null then). When the sent case cost is just that row read back (`keepsStoredCost`), its stored
 * per-piece cost is kept: with the quantity unchanged the stored total too; with a changed quantity the total is built at
 * `keptCaseCost`, never from the read-back figure. Otherwise the line is built as entered. `caseCost` is always the
 * figure entered, so a client sends it back unchanged.
 */
export function buildEditedPOLine(
  input: POCaseLineInput,
  stored: StoredPOLineRow | null,
): POLineAmounts {
  const built = buildPOLine(input);
  if (!stored) return built;
  if (!keepsStoredCost(stored, { packSize: built.packSize!, caseCost: built.caseCost! }))
    return built;
  if (built.qtyOrdered === stored.qtyOrdered)
    return { ...built, unitCost: stored.unitCost, totalCost: stored.totalCost ?? built.totalCost };
  const atK = buildPOLine({
    ...input,
    caseCost: keptCaseCost({ ...stored, packSize: built.packSize }),
  });
  return { ...atK, unitCost: stored.unitCost, caseCost: built.caseCost };
}

export interface POLineValueInput {
  /** The line's stored document total (2 dp). */
  totalCost: number;
  /** Pieces ordered. */
  qtyOrdered: number;
  /** Per-piece cost (4 dp). */
  unitCost: number;
  /** Non-null marks a case line: its total is the entered figure, so a part is prorated from it. */
  packSize: number | null;
}

/**
 * W-1482 B: the money value of `qty` pieces of one PO line (the damaged value, shown live from the line's stored cost).
 * A case line prorates from its stored total (12 pieces at 60.00, 2 pieces = 10.00, never the 4 dp piece cost times 2
 * re-rounded); a per-piece line is qty x unitCost. Always rounded to cents.
 */
export function poLineValueOf(line: POLineValueInput, qty: number): number {
  if (!(qty > 0)) return 0;
  if (line.packSize != null && line.qtyOrdered > 0) {
    return roundMoney((line.totalCost * qty) / line.qtyOrdered);
  }
  return roundMoney(qty * line.unitCost);
}

/** W-3632: the value of `qty` pieces when more arrived than were ordered: the stored total plus the extra pieces. */
export function poLineValueAbove(line: POLineValueInput, qty: number): number {
  return roundMoney(line.totalCost + poLineValueOf(line, qty - line.qtyOrdered));
}

/**
 * W-3632: does the received total show an OLD order counted in boxes (10 boxes of 24 stored as 10, 240 pieces in)? Its
 * cost is per box, so booking pieces at it would be wrong. Such a line stored no pack and its product comes in boxes.
 */
export function isOldBoxCount(
  line: { packSize?: number | null; unitLabel?: string | null; qtyOrdered: number },
  productPack: number,
  receivedInAll: number,
): boolean {
  if (linePack(line, 0) > 1 || !(productPack > 1)) return false;
  const pieces = normalizeBoxesPieces({ boxes: line.qtyOrdered, unitsPerBox: productPack }).qty;
  return pieces === receivedInAll;
}

/**
 * W-3632: does a line's cost read as a BOX's, against what the product costs a piece on average? Then it is such an old
 * order whatever part of it arrives (120 pieces at 48.00 would be 5,760.00, not 240.00). "Fits better" is by ratio, so
 * a piece price has to grow by the square root of the pack (about 5 times for 24) before it reads as a box's.
 */
export function lineCostFitsBox(
  line: { packSize?: number | null; unitLabel?: string | null; unitCost: unknown },
  product: { unitsPerBox?: number | null; averageCost?: unknown } | null,
): boolean {
  const pack = Number(product?.unitsPerBox ?? 0);
  const average = Number(product?.averageCost ?? 0);
  if (linePack(line, 0) > 1 || !(pack > 1) || !(average > 0)) return false;
  return Number(line.unitCost) / average > Math.sqrt(pack);
}
