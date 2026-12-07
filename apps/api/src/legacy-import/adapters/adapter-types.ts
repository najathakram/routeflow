import type { DateOrder } from "../parse/parse-date";
import type { CanonicalLine } from "./canonical";

export interface AdaptInput {
  headers: readonly string[];
  cells: readonly string[];
  recordNo: number;
  physicalLine: number;
  /** A staff-chosen order for this run; absent means the adapter's own declared order. */
  dateOrder?: DateOrder;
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
  adaptRecord(this: SourceAdapter, input: AdaptInput): { line: CanonicalLine | null };
}

/**
 * Validates every required adapter field at runtime, so a JS caller cannot leave one out. The date
 * order and its column are the one source the date-order check and the row reader both use.
 */
export function assertAdapter(def: SourceAdapter): void {
  const d = def as unknown as Record<string, unknown>;
  if (typeof d.linksKnown !== "boolean") {
    throw new Error(`Adapter "${def.key}" must state linksKnown (true or false).`);
  }
  if (d.dateOrder !== "MDY" && d.dateOrder !== "DMY") {
    throw new Error(`Adapter "${def.key}" must declare dateOrder (MDY or DMY).`);
  }
  if (typeof d.dateColumn !== "number" || !Number.isInteger(d.dateColumn) || d.dateColumn < 0) {
    throw new Error(`Adapter "${def.key}" must declare dateColumn (a non-negative integer).`);
  }
}

export function defineAdapter(def: SourceAdapter): SourceAdapter {
  assertAdapter(def);
  return Object.freeze({ ...def });
}
