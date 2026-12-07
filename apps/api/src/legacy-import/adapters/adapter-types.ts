import { allowedDateOrder, type DateOrder } from "../parse/parse-date";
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

/** Every required adapter field, once: its name and what a valid value is. */
const REQUIRED_FIELDS: ReadonlyArray<readonly [keyof SourceAdapter, (v: unknown) => boolean]> = [
  ["key", (v) => typeof v === "string" && v.trim() !== ""],
  ["version", (v) => Number.isInteger(v) && (v as number) > 0],
  ["fileKind", (v) => v === "SALES_LINES"],
  ["linksKnown", (v) => typeof v === "boolean"],
  ["dateOrder", (v) => allowedDateOrder(v) !== undefined],
  ["dateColumn", (v) => Number.isInteger(v) && (v as number) >= 0],
  ["matches", (v) => typeof v === "function"],
  ["adaptRecord", (v) => typeof v === "function"],
];

/**
 * Validates every required adapter field at runtime, from the one list above, so a JS caller cannot
 * leave one out. The date order and its column are the one source the date-order check and the row
 * reader both use.
 */
export function assertAdapter(def: SourceAdapter): void {
  const d = def as unknown as Record<string, unknown>;
  for (const [field, valid] of REQUIRED_FIELDS) {
    if (!valid(d[field])) {
      throw new Error(`Adapter "${String(d.key)}" has no valid ${field}.`);
    }
  }
}

export function defineAdapter(def: SourceAdapter): SourceAdapter {
  assertAdapter(def);
  return Object.freeze({ ...def });
}
