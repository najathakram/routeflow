import type { DateOrder } from "../parse/parse-date";
import type { CanonicalLine } from "./canonical";

export interface AdaptInput {
  headers: readonly string[];
  cells: readonly string[];
  recordNo: number;
  physicalLine: number;
}

export interface SourceAdapter {
  readonly key: string;
  readonly version: number;
  readonly fileKind: "SALES_LINES";
  /**
   * REQUIRED, never defaulted: does this source state which payment settled which invoice?
   * A shape that cannot say must say `false`; a later linked source says `true`.
   */
  readonly linksKnown: boolean;
  /** REQUIRED, never defaulted: the field order of the dates in this shape. A file that differs is asked about, never guessed. */
  readonly dateOrder: DateOrder;
  /** Index of the date column, so the file-level date-order check can read it. */
  readonly dateColumn: number;
  /** True only for the exact header signature this adapter was verified against. */
  matches(headers: readonly string[]): boolean;
  adaptRecord(input: AdaptInput): { line: CanonicalLine | null };
}

/** Validates an adapter at definition time, so a JS caller cannot leave linksKnown out. */
export function defineAdapter(def: SourceAdapter): SourceAdapter {
  if (typeof (def as { linksKnown?: unknown }).linksKnown !== "boolean") {
    throw new Error(`Adapter "${def.key}" must state linksKnown (true or false).`);
  }
  if ((def as { dateOrder?: unknown }).dateOrder !== "MDY" && def.dateOrder !== "DMY") {
    throw new Error(`Adapter "${def.key}" must declare dateOrder (MDY or DMY).`);
  }
  return Object.freeze({ ...def });
}
