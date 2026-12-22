import { signedCents } from "./cents";

/**
 * Shared guard against financial-total manipulation (B451 gap 4): a
 * component going negative, or a discount exceeding what it's discounting.
 * One implementation for every create/recompute path that derives a total
 * from client-influenced components — orders, estimates, vendor-bills. Each
 * DOES ITS OWN rounding/derivation first (this only validates the already-
 * computed numbers); invoices.service.ts has its own equivalent inline
 * checks (lines 469-502) and is not yet migrated to this shared guard.
 */
export class MoneyInvariantError extends Error {
  readonly code = "MONEY_INVARIANT" as const;

  constructor(message: string) {
    super(message);
    this.name = "MoneyInvariantError";
  }
}

export interface MoneyInvariantInput {
  subtotal: number;
  discount?: number;
  tax?: number;
  shipping?: number;
  total: number;
}

/**
 * Throws `MoneyInvariantError` when:
 *  - any component (subtotal, discount, tax, shipping, total) is negative,
 *    NaN, or infinite (e.g. `Number(undefined)` from a freeform line with
 *    no unitPrice — `NaN < 0` is false, so the negative check alone misses it)
 *  - discount exceeds subtotal
 *
 * `total < 0` is covered by the negative-component check above — a caller
 * never needs a second explicit check for it.
 */
export function assertMoneyInvariants(input: MoneyInvariantInput): void {
  const { subtotal, discount = 0, tax = 0, shipping = 0, total } = input;
  const components: [string, number][] = [
    ["subtotal", subtotal],
    ["discount", discount],
    ["tax", tax],
    ["shipping", shipping],
    ["total", total],
  ];
  for (const [name, value] of components) {
    if (!Number.isFinite(value)) {
      throw new MoneyInvariantError(`${name} must be a finite number (got ${value}).`);
    }
    if (value < 0) {
      throw new MoneyInvariantError(`${name} cannot be negative (${value}).`);
    }
  }
  if (discount > subtotal) {
    throw new MoneyInvariantError(`discount (${discount}) cannot exceed subtotal (${subtotal}).`);
  }
}

export interface StoredTotalsInput {
  /** The stored subtotal of each line. */
  lineSubtotals: readonly number[];
  subtotal: number;
  discount?: number;
  tax?: number;
  total: number;
}

/**
 * W-2474: a STORED document whose figures are about to be printed for a customer must add up as stored: the line
 * subtotals sum to the subtotal, and subtotal - discount + tax is the total, compared in whole cents (so float noise
 * is no difference and a cent is). It reads stored figures and returns nothing recomputed. Throws
 * `MoneyInvariantError`; a figure that cannot be read as money is the same refusal.
 */
export function assertStoredTotalsReconcile(input: StoredTotalsInput): void {
  let lines: number;
  let subtotal: number;
  let discount: number;
  let tax: number;
  let total: number;
  try {
    lines = input.lineSubtotals.reduce((sum, v) => sum + signedCents(v), 0);
    subtotal = signedCents(input.subtotal);
    discount = signedCents(input.discount ?? 0);
    tax = signedCents(input.tax ?? 0);
    total = signedCents(input.total);
  } catch (err) {
    throw new MoneyInvariantError(
      `A stored amount is not a valid number (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  if (lines !== subtotal) {
    throw new MoneyInvariantError("The line subtotals do not add up to the stored subtotal.");
  }
  if (subtotal - discount + tax !== total) {
    throw new MoneyInvariantError(
      "The stored subtotal, discount and tax do not add up to the stored total.",
    );
  }
}
