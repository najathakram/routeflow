import { round4, roundMoney } from "./pricing";

/**
 * SA-1207 S2b: the ONE reader of a bill (or PO) line's own unit (the census spec pins every `packSize` reader).
 * `case`: no label, pack above 1. `lot`: a label and pack above 1 (`factor` pieces per qty, never the catalog box).
 * `piece`: a label, no pack (stated, never B743 "unknown"). `unstated`: no label, pack null, 0 or 1.
 */
export type BillLineUnitKind = "case" | "piece" | "lot" | "unstated";

export interface BillLineUnit {
  kind: BillLineUnitKind;
  /** Pieces in one `qty` of the line: the pack for a case or lot, else 1. */
  factor: number;
  /** The line's own unit name when it states one, else null. */
  label: string | null;
  /** True for case and lot: `unitCost` is per pack, not per piece. */
  boxed: boolean;
  /** True when the line states its own unit (lot or piece): `packSize` is never the catalog box. */
  stated: boolean;
}

export function billLineUnit(item: {
  packSize?: number | string | null;
  unitLabel?: string | null;
}): BillLineUnit {
  const pack = Math.trunc(Number(item.packSize ?? 0));
  const label = item.unitLabel?.trim() ? item.unitLabel.trim() : null;
  const boxed = Number.isFinite(pack) && pack > 1;
  const kind: BillLineUnitKind = label ? (boxed ? "lot" : "piece") : boxed ? "case" : "unstated";
  return { kind, factor: boxed ? pack : 1, label, boxed, stated: label !== null };
}

const round3 = (n: number): number =>
  ((n < 0 ? -1 : 1) * Math.round(Number((Math.abs(n) * 1000).toFixed(4)))) / 1000;

export interface BillLinePieceView {
  kind: BillLineUnitKind;
  factor: number;
  /** Pieces received: qty (3 dp, as stored) x the line's own factor. */
  pieces: number;
  /** Cost of one piece, 4 dp; equals api `costDecimal(costDecimal(unitCost).div(factor))`. */
  pieceCost: number;
  /** The bill's money as typed: qty x unitCost in the line's unit, cents. */
  lineTotal: number;
}

/**
 * W-2213: what a bill line means in pieces. Pure: it reads only the line's own unit via
 * `billLineUnit`, never the product's current box size, so a case of 12 on a product sold in
 * boxes of 5 converts at 12. `lineTotal` is the typed money; only pieces and pieceCost depend on the unit.
 */
export function billLinePieceView(item: {
  qty: number | string;
  unitCost: number | string;
  packSize?: number | string | null;
  unitLabel?: string | null;
}): BillLinePieceView {
  const { kind, factor } = billLineUnit(item);
  // Bad input is 0, like roundMoney and round4.
  const num = (v: number | string): number => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const qty = num(item.qty);
  const unitCost = num(item.unitCost);
  return {
    kind,
    factor,
    // Receipt reads qty from a 3 dp column: round qty first (half away from zero, as Postgres
    // does), then multiply; the second round only hides float noise such as 0.1 x 3.
    pieces: round3(round3(qty) * factor),
    // Receipt rounds the typed cost to 4 dp first, then divides (api costDecimal(costDecimal(u).div(f))).
    pieceCost: round4(round4(unitCost) / factor),
    lineTotal: roundMoney(qty * unitCost),
  };
}

/**
 * A lot, or a child of a split group, is locked to its own unit: an edit may change `unitCost` only
 * (SA-1207 S2b spec 6). The API refuses the rest (409 SPLIT_LINE_LOCKED); the web disables those fields.
 */
export function billLineLocked(item: {
  packSize?: number | string | null;
  unitLabel?: string | null;
  familyGroupId?: string | null;
}): boolean {
  return item.familyGroupId != null || billLineUnit(item).kind === "lot";
}
