import type { AdjustmentReason } from "./enums";

/**
 * SA-828 (row 657) + SA-828a: `POST /inventory/products/:id/count` — set the stock to a count, or adjust it
 * by a delta, entered as parts in the product's units ("3 cases + 4 boxes"). The SERVER resolves every
 * part's factor from the product's ladder (never a client factor) and refuses a fractional count of a
 * packed unit (400 COUNT_FRACTIONAL_PACK) and a unit named twice (400 COUNT_DUPLICATE_UNIT).
 * `unit`: a ladder label ("Case", "Piece"); null / "" = the product's own pack.
 */
export interface ProductCountQuantity {
  unit?: string | null;
  /** >= 0; whole for a packed unit. */
  quantity: number;
}

export type ProductCountRequest = (
  | { mode: "SET"; parts: ProductCountQuantity[] }
  /** One sign for the whole delta; the parts stay non-negative. */
  | { mode: "ADJUST"; parts: ProductCountQuantity[]; sign: "+" | "-" }
) & {
  reason: AdjustmentReason;
  /** Required (3-200 characters) when `reason` is OTHER. */
  reasonNote?: string;
  /** ISO date; default now. A future date is 400; a date in a filed period is 409. */
  effectiveDate?: string;
};

/** Beside the first answer, when the same entry is sent again under its `Idempotency-Key` and changes nothing. */
export interface StockRepeat {
  replayed?: true;
  /** The stock at this answer; `stockAfter` is the first one's. */
  stockNow?: number;
  savedAt?: string;
  /** W-3351: the product's corrections and counts since then, in pieces, and the last one's time; absent = none. */
  correctedSince?: number;
  correctedAt?: string;
}

export interface ProductCountResult extends StockRepeat {
  productId: string;
  mode: "SET" | "ADJUST";
  /** The signed change in pieces actually written (0 when a SET matched the stock). */
  deltaPieces: number;
  stockBefore: number;
  stockAfter: number;
  /** Null when nothing was written (a SET equal to the current stock). */
  movementId: string | null;
}

/** OTHER needs a note of this length (SA-804(3)). */
export const ADJUSTMENT_REASON_NOTE_MIN = 3;
export const ADJUSTMENT_REASON_NOTE_MAX = 200;
