import {
  costFromLevel,
  roundMoney,
  unitMoneyRows,
  type LadderProduct,
  type LadderViewUnit,
} from "@routeflow/pricing";
import {
  API_ERROR_CODES,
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
  /** The size's ref. "base" is one piece, also for a product with no box. */
  per: string;
  /** Pieces in that size when the figure was typed. The figure keeps this meaning whatever happens to the size since. */
  factor?: number;
  /** An untouched field: the stored piece cost it shows, saved as it is. */
  stored?: number;
  confirmed?: boolean;
  /** The server's open question about this figure. */
  ask?: CostUnitCheckBody;
  /** Sizes the server says changed while the dialog was open: ref to pieces now, null when the size is gone. */
  now?: Record<string, number | null>;
}

/** The product's own sizes. One entry (the piece) means there is nothing to choose. */
export function costSizes(
  product: CostUnitProduct,
  units: readonly Pick<LadderViewUnit, "id" | "label" | "factorToBase">[],
  pieceCost?: number | null,
  now: CostEntry["now"] = {},
): CostSize[] {
  const pieces = (ref: string, was: number | null | undefined) => (ref in now ? now[ref] : was);
  const rows = unitMoneyRows(
    {
      pricePerUnit: 0,
      ...product,
      unitsPerBox: pieces("pack", product.unitsPerBox),
    } as LadderProduct,
    units
      .map((u) => ({ ...u, factorToBase: pieces(u.id ?? "", u.factorToBase) }))
      .filter((u) => u.factorToBase !== null) as readonly LadderViewUnit[],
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
  size: CostSize,
  now: CostEntry["now"],
  confirmed?: boolean,
): CostEntry => ({ figure, per: size.ref, factor: size.factor, now, confirmed });

/** What one piece costs, as it will be stored. */
export const pieceCostOf = (entry: CostEntry, sizes: readonly CostSize[]): number =>
  entry.stored ?? costFromLevel(entry.figure, entry.factor ?? sizeOf(entry, sizes).factor);

/** The size the figure was typed for has changed or gone since. A piece is always a piece. */
export const sizeMoved = (entry: CostEntry, sizes: readonly CostSize[]): boolean =>
  entry.figure !== "" &&
  entry.stored === undefined &&
  (entry.factor ?? 1) > 1 &&
  sizes.find((s) => s.ref === entry.per)?.factor !== entry.factor;

/** The person has something to answer before this figure can be saved. */
export const needsAnswer = (entry: CostEntry, sizes: readonly CostSize[]): boolean =>
  !!entry.ask || sizeMoved(entry, sizes);

/** The largest figure the cost doors accept (Decimal(10,4)). */
const MAX_SENT = 999999.9999;

/** The request fields. An untouched field, a product with one size and a box figure over the doors' limit send a piece cost. */
export function costFields(
  entry: CostEntry,
  sizes: readonly CostSize[],
): { unitCost: number } & CostUnitFields {
  const size = sizeOf(entry, sizes);
  const factor = entry.factor ?? size.factor;
  const onePieceOnly = sizes.length < 2 && factor === 1;
  if (entry.stored !== undefined || onePieceOnly || Number(entry.figure) > MAX_SENT) {
    return { unitCost: pieceCostOf(entry, sizes) };
  }
  return {
    unitCost: Number(entry.figure),
    per: entry.factor === undefined ? size.ref : entry.per,
    expectedFactor: factor,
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

/** The entry with the server's answer on it: nothing the person typed is lost. */
export const refusedEntry = (entry: CostEntry, body: CostUnitRefusal): CostEntry => ({
  ...entry,
  confirmed: undefined,
  ask: "asTyped" in body ? body : undefined,
  now: { ...entry.now, ["asTyped" in body ? "pack" : entry.per]: body.factor },
});

/** The answers to a figure that needs one, each ready to send. The first is always the figure as it was entered. */
export function costReadings(entry: CostEntry, sizes: readonly CostSize[]): CostEntry[] {
  const { figure, now, ask } = entry;
  const piece = sizes.find((s) => s.factor === 1)!;
  const pack = sizes.find((s) => s.ref === "pack") ?? piece;
  if (!ask) {
    const size = sizes.find((s) => s.ref === entry.per) ?? (entry.per === "pack" ? piece : null);
    return [
      typedFor(String(pieceCostOf(entry, sizes)), piece, now, true),
      ...(size ? [typedFor(figure, size, now, true)] : []),
    ];
  }
  const size = sizeOf(entry, sizes);
  const other = typedFor(figure, size.factor === 1 ? pack : piece, now, true);
  const box = pieceCostOf(other, sizes) * ask.factor;
  return [
    typedFor(figure, size, now, true),
    // A figure off by the pack twice has no reading in the other unit: offer the box cost the server worked out.
    Math.abs(box - ask.alt) <= ask.alt * 0.01 ? other : typedFor(String(ask.alt), pack, now, true),
  ];
}

/** Cents when the figure is whole cents, else the four decimals a piece cost is stored at. */
export const pieceMoney = (n: number): string =>
  `$${roundMoney(n) === n ? n.toFixed(2) : n.toFixed(4)}`;
