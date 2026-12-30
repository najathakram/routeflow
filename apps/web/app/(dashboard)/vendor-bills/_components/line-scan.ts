import type { ProductOption } from "./ProductCombobox";

/** Goes along with a line's every change, so a late answer finds its line, or finds it gone. */
export const LINE = Symbol("line");
export type Line = { productId: string; description: string; [LINE]?: object };
export const lineOf = (row: Line) => (row[LINE] ??= {});

const TYPED = ["qty", "packSize", "unitCost", "description"];
/** A `line` as it `was` before a scan's first key and `after` its last one; `typed`: a figure typed behind the scan. */
type Scan = { line: object; was?: Line; after?: Line; typed?: string };
/** Takes the scan's text out of its line. What somebody changed since stays. */
export function putBack<Row extends Line>(rows: Row[], { line, after, was, typed }: Scan) {
  if (!after || !was) return rows;
  const [a, w] = [after, was] as unknown as Record<string, unknown>[];
  const text = typed?.replace(/^\+|\.$/g, ""); // a number box takes neither
  const n = text ? Number(text) : NaN;
  /** New bill keeps its pack as a number. */
  const figure = (k: string) => {
    if (!Number.isFinite(n)) return w[k];
    if (typeof (a[k] ?? w[k]) !== "number") return text;
    return n >= 1 ? Math.trunc(n) : undefined;
  };
  return rows.map((row) => {
    if (row[LINE] !== line) return row;
    const r = { ...row } as Record<string, unknown>;
    const all = Object.keys({ ...r, ...w });
    const same = all.every((k) => k === "qty" || r[k] === a[k]); // one more counted is no change by hand
    for (const k of all)
      if (typed && a[k] !== w[k] && TYPED.includes(k)) r[k] = figure(k);
      else if (a[k] !== w[k] && r[k] === a[k] && (same || TYPED.includes(k))) r[k] = w[k];
    return r as Row;
  });
}

/** What a page does with a product: one more on the bill, or the product on a line that has none. */
export type Put<Row> = {
  /** `inLine`: the scan came in a line's field, so what is typed there stays. */
  add: (rows: Row[], product: ProductOption, inLine?: boolean) => Row[];
  fill: (row: Row, product: ProductOption) => Row;
};

/**
 * W-3584: the lines once a code scanned in one of them is found. A line with a product keeps it. `rows` is missing when
 * the scan's text is gone from the name (`there`): it adds nothing. `picker`: the field holds no text of the line's own.
 */
export function land<Row extends Line>(
  rows: Row[],
  scan: Scan & { was: Line; name: boolean; picker: boolean; there: boolean },
  product: ProductOption,
  { add, fill }: Put<Row>,
): { rows?: Row[]; shows?: boolean } {
  const { line, was, name, picker, there } = scan;
  const row = rows.find((r) => r[LINE] === line);
  if (name && row && row.productId !== was.productId)
    return { rows: row.productId === product.id ? rows : add(rows, product) }; // picked by hand since
  if (name && row && !there) return {};
  if (name && row && !row.productId && (picker || !was.description))
    return { rows: rows.map((r) => (r === row ? fill(r, product) : r)), shows: true };
  return { rows: add(putBack(rows, scan), product, true), shows: true };
}
