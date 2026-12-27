import {
  costFromLevel,
  roundMoney,
  unitMoneyRows,
  type LadderProduct,
  type LadderViewUnit,
} from "@routeflow/pricing";
import {
  API_ERROR_CODES,
  type BulkCostUnitCheckBody,
  type CostUnitCheckBody,
  type CostUnitFields,
  type CostUnitRefusal,
} from "@routeflow/types";

/**
 * W-3298: a typed cost and the size it is for. The server owns the conversion (`pieceCostForWrite`); this only lists the
 * product's sizes, builds the request and reads the two answers that need the person (COST_UNIT_CHECK, COST_UNIT_STALE).
 */
export interface CostUnitProduct {
  unit?: string | null;
  unitsPerBox?: number | null;
  packLabel?: string | null;
  baseUnitLabel?: string | null;
}

export interface CostSize {
  /** "pack", "base" or a ProductUnit id. */
  ref: string;
  label: string;
  /** Pieces in one of this size. */
  factor: number;
  /** What the stored cost makes for one of this size, in cents. */
  cost: number | null;
}

export interface CostEntry {
  figure: string;
  /** The size's ref. "pack" is the box, or the one piece of a product with no box. */
  per: string;
  confirmed?: boolean;
  /** The server's open question about this figure. */
  ask?: CostUnitCheckBody;
  /** The size changed while the dialog was open: its pieces now. */
  resized?: { ref: string; factor: number };
}

/** The product's own sizes. One entry (the piece) means there is nothing to choose. */
export function costSizes(
  product: CostUnitProduct,
  units: readonly Pick<LadderViewUnit, "id" | "label" | "factorToBase">[],
  pieceCost?: number | null,
  resized?: CostEntry["resized"],
): CostSize[] {
  const rows = unitMoneyRows(
    { pricePerUnit: 0, ...product } as LadderProduct,
    units as readonly LadderViewUnit[],
    pieceCost,
  ).map(({ ref, label, factor, cost }) => ({
    ref,
    label,
    factor: resized?.ref === ref ? resized.factor : factor,
    cost,
  }));
  const oneStep = rows.some((r) => r.ref === "pack" && r.factor === 1);
  return oneStep ? rows.filter((r) => r.ref !== "base") : rows;
}

export const sizeOf = (entry: CostEntry, sizes: readonly CostSize[]): CostSize =>
  sizes.find((s) => s.ref === entry.per) ?? sizes[0];

/** What one piece costs, as it will be stored. */
export const pieceCostOf = (entry: CostEntry, sizes: readonly CostSize[]): number =>
  costFromLevel(entry.figure, sizeOf(entry, sizes).factor);

/** The largest figure the cost doors accept (Decimal(10,4)). */
const MAX_SENT = 999999.9999;

/** The request fields. With one size, or a box figure over the doors' limit, it is the piece cost these dialogs always sent. */
export function costFields(
  entry: CostEntry,
  sizes: readonly CostSize[],
): { unitCost: number } & CostUnitFields {
  if (sizes.length < 2 || Number(entry.figure) > MAX_SENT) {
    return { unitCost: pieceCostOf(entry, sizes) };
  }
  return {
    unitCost: Number(entry.figure),
    per: entry.per,
    expectedFactor: sizeOf(entry, sizes).factor,
    ...(entry.confirmed ? { unitConfirmed: true } : {}),
  };
}

/** The 409 body when a cost write needs the person, else null. */
export function costRefusalOf(err: unknown): CostUnitRefusal | null {
  const body = (err as { response?: { data?: CostUnitRefusal } } | null)?.response?.data;
  return body?.code === API_ERROR_CODES.COST_UNIT_CHECK ||
    body?.code === API_ERROR_CODES.COST_UNIT_STALE
    ? body
    : null;
}

/** Bulk Set cost: the rows that need the person, else null. */
export const bulkCostRowsOf = (err: unknown) =>
  costRefusalOf(err)
    ? (err as { response: { data: BulkCostUnitCheckBody } }).response.data.rows
    : null;

/** The entry with the server's answer on it: nothing the person typed is lost. */
export const refusedEntry = (
  { figure, per, resized }: CostEntry,
  body: CostUnitRefusal,
): CostEntry =>
  "asTyped" in body
    ? { figure, per, resized, ask: body }
    : { figure, per, resized: { ref: per, factor: body.factor } };

/** The two readings of a questioned figure, each ready to send: as it was entered, and in the other unit. */
export function costReadings(
  entry: CostEntry,
  ask: CostUnitCheckBody,
  sizes: readonly CostSize[],
): [CostEntry, CostEntry] {
  const base = { resized: entry.resized, confirmed: true };
  const per = sizeOf(entry, sizes).factor === 1 ? "pack" : "base";
  const other: CostEntry = { ...base, figure: entry.figure, per };
  const box = pieceCostOf(other, sizes) * ask.factor;
  return [
    { ...base, figure: entry.figure, per: entry.per },
    // A figure off by the pack twice has no reading in the other unit: offer the box cost the server worked out.
    Math.abs(box - ask.alt) <= ask.alt * 0.01
      ? other
      : { ...base, figure: String(ask.alt), per: "pack" },
  ];
}

/** Cents when the figure is whole cents, else the four decimals a piece cost is stored at. */
export const pieceMoney = (n: number): string =>
  `$${roundMoney(n) === n ? n.toFixed(2) : n.toFixed(4)}`;
