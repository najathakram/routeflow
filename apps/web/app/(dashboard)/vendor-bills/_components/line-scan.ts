import type { ProductOption } from "./ProductCombobox";

/** Goes along with a line's every change, so a late answer finds its line, or finds it gone. */
export const LINE = Symbol("line");
export type Line = { productId: string; description: string; [LINE]?: object };
export const lineOf = (row: Line) => (row[LINE] ??= {});

const TYPED = ["qty", "packSize", "unitCost", "description"];

/** The line as `was`, before a scan's first key; `after` its last one. What somebody changed since stays. */
export function putBack<Row extends Line>(rows: Row[], line: object, after?: Line, was?: Line) {
  if (!after || !was) return rows;
  const [a, w] = [after, was] as unknown as Record<string, unknown>[];
  return rows.map((row) => {
    if (row[LINE] !== line) return row;
    const r = { ...row } as Record<string, unknown>;
    const keys = Object.keys({ ...r, ...w });
    const same = keys.every((k) => k === "qty" || r[k] === a[k]); // one more counted is no change by hand
    for (const k of keys)
      if (a[k] !== w[k] && r[k] === a[k] && (same || TYPED.includes(k))) r[k] = w[k];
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
  scan: { line: object; was: Line; after?: Line; name: boolean; picker: boolean; there: boolean },
  product: ProductOption,
  { add, fill }: Put<Row>,
): { rows?: Row[]; shows?: boolean } {
  const { line, was, after, name, picker, there } = scan;
  const row = rows.find((r) => r[LINE] === line);
  if (name && row && row.productId !== was.productId)
    return { rows: row.productId === product.id ? rows : add(rows, product) }; // picked by hand since
  if (name && row && !there) return {};
  if (name && row && !row.productId && (picker || !was.description))
    return { rows: rows.map((r) => (r === row ? fill(r, product) : r)), shows: true };
  return { rows: add(putBack(rows, line, after, was), product, true), shows: true };
}
