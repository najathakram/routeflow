import {
  costFromLevel,
  roundMoney,
  unitMoneyRows,
  type LadderProduct,
  type LadderViewUnit,
} from "@routeflow/pricing";
import { API_ERROR_CODES, type CostUnitCheckBody, type CostUnitFields } from "@routeflow/types";

/**
 * W-3298: a typed cost and the size it is for. The server owns the conversion (`pieceCostForWrite`); this only lists the
 * product's sizes, builds the request and reads the answer that needs the person (COST_UNIT_CHECK).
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
  /** The size's ref. "base" is one piece, also for a product with no box. */
  per: string;
  /** Pieces in that size when the figure was typed. The figure keeps this meaning whatever happens to the size since. */
  factor?: number;
  /** An untouched field: the stored piece cost it shows, saved as it is. */
  stored?: number;
  confirmed?: boolean;
  /** The server's question about this figure. */
  ask?: CostUnitCheckBody;
  /** The reading the person chose, sent in place of the figure. */
  answer?: CostEntry;
  /** The piece cost the server stored for this row; the row stays where it is. */
  saved?: number;
}

/** The product's own sizes. One entry (the piece) means there is nothing to choose. */
export function costSizes(
  product: CostUnitProduct,
  units: readonly Pick<LadderViewUnit, "id" | "label" | "factorToBase">[],
  pieceCost?: number | null,
): CostSize[] {
  const rows = unitMoneyRows(
    { pricePerUnit: 0, ...product } as LadderProduct,
    units as readonly LadderViewUnit[],
    pieceCost,
  ).map(({ ref, label, factor, cost }) => ({
    ref: factor === 1 ? "base" : ref, // the one piece is the piece, also when it is all the product has
    label,
    factor,
    cost,
  }));
  return rows.filter((r, i) => rows.findIndex((x) => x.ref === r.ref) === i);
}

export const sizeOf = (entry: CostEntry, sizes: readonly CostSize[]): CostSize =>
  sizes.find((s) => s.ref === entry.per) ?? sizes[0];

/** A figure the person gives for a size as they see it now. */
export const typedFor = (
  figure: string,
  size: Pick<CostSize, "ref" | "factor">,
  confirmed?: boolean,
): CostEntry => ({ figure, per: size.ref, factor: size.factor, confirmed });

/** What one piece costs, as it will be stored. */
export const pieceCostOf = (entry: CostEntry, sizes: readonly CostSize[]): number =>
  entry.stored ?? costFromLevel(entry.figure, entry.factor ?? sizeOf(entry, sizes).factor);

/** What the row shows is what the server stored: nothing to save. */
export const isStored = (e: CostEntry, sizes: readonly CostSize[]): boolean =>
  e.saved !== undefined && e.saved === pieceCostOf(e.answer ?? e, sizes);

/** The largest figure the cost doors accept (Decimal(10,4)). */
const MAX_SENT = 999999.9999;

/**
 * The request fields. An untouched field and a box figure over the doors' limit send a piece cost. With no pack on the page
 * the piece goes as a "pack" of 1: if the product has a pack by now, the API asks which one was meant (W-3902).
 */
export function costFields(
  entry: CostEntry,
  sizes: readonly CostSize[],
): { unitCost: number } & CostUnitFields {
  const size = sizeOf(entry, sizes);
  const factor = entry.factor ?? size.factor;
  const noPack = factor === 1 && !sizes.some((s) => s.ref === "pack");
  if (!noPack && (entry.stored !== undefined || Number(entry.figure) > MAX_SENT)) {
    return { unitCost: pieceCostOf(entry, sizes) };
  }
  return {
    unitCost: entry.stored ?? Number(entry.figure),
    per: noPack ? "pack" : entry.factor === undefined ? size.ref : entry.per,
    expectedFactor: factor,
    ...(entry.confirmed ? { unitConfirmed: true } : {}),
  };
}

/** The 409 body when a cost write needs the person, else null. */
export function costAskOf(err: unknown): CostUnitCheckBody | null {
  const body = (err as { response?: { data?: CostUnitCheckBody } } | null)?.response?.data;
  return body?.code === API_ERROR_CODES.COST_UNIT_CHECK ? body : null;
}

/** W-3902: the old cost as it is today, when a Put back asked about another figure; else null. Nothing was saved. */
export const putBackNowOf = (err: unknown): number | null =>
  (err as { response?: { data?: { putBack?: number } } } | null)?.response?.data?.putBack ?? null;

/** The two answers to a questioned figure, each ready to send: as it was typed, then the other unit. */
export function costReadings(
  entry: CostEntry,
  ask: CostUnitCheckBody,
  sizes: readonly CostSize[],
): CostEntry[] {
  const factor = entry.factor ?? sizeOf(entry, sizes).factor;
  const pack = { ref: "pack", factor: ask.factor };
  const other = typedFor(entry.figure, factor === 1 ? pack : { ref: "base", factor: 1 }, true);
  const box = pieceCostOf(other, sizes) * ask.factor;
  return [
    typedFor(entry.figure, { ref: entry.per, factor }, true),
    // A figure off by the pack twice has no reading in the other unit: offer the box cost the server worked out.
    Math.abs(box - ask.alt) <= ask.alt * 0.01 ? other : typedFor(String(ask.alt), pack, true),
  ];
}

/** Cents when the figure is whole cents, else the four decimals a piece cost is stored at. */
export const pieceMoney = (n: number): string =>
  `$${roundMoney(n) === n ? n.toFixed(2) : n.toFixed(4)}`;
