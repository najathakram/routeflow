import { ArrayMaxSize, ArrayUnique, IsArray, IsIn, Matches } from "class-validator";

/**
 * W-2855: the columns a business hides on a list, one SystemConfig value per list (a JSON array of column ids).
 * The API never value-imports `@routeflow/types` (L-261), so the ids and caps are literals here, pinned equal to
 * `packages/types/api/list-columns.ts` by `list-columns-settings.spec.ts`. Display only: never a permission.
 */
export const LIST_COLUMNS_LISTS = [
  "vendorBills",
  "orders",
  "invoices",
  "customers",
  "products",
  "suppliers",
  "creditNotes",
  "purchaseOrders",
  "returns",
  "payments",
] as const;
export type ListColumnsList = (typeof LIST_COLUMNS_LISTS)[number];
export const LIST_COLUMNS_MAX = 40;
export const LIST_COLUMN_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const listColumnsKey = (list: ListColumnsList): string => `settings.listColumns.${list}`;

function parseHidden(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    const ids = v.filter((x): x is string => typeof x === "string" && LIST_COLUMN_ID.test(x));
    return [...new Set(ids)].slice(0, LIST_COLUMNS_MAX);
  } catch {
    return [];
  }
}

/** Never throws: a missing or broken value reads as nothing hidden. `all` is the `settings.` batch read. */
export function readListColumns(
  all: Readonly<Record<string, string>>,
): Record<ListColumnsList, string[]> {
  return Object.fromEntries(
    LIST_COLUMNS_LISTS.map((list) => [list, parseHidden(all[listColumnsKey(list)])]),
  ) as Record<ListColumnsList, string[]>;
}

/** PATCH /settings/list-columns: the whole hidden set of one list; an empty array shows everything. */
export class UpdateListColumnsDto {
  @IsIn(LIST_COLUMNS_LISTS)
  list: ListColumnsList;

  @IsArray()
  @ArrayMaxSize(LIST_COLUMNS_MAX)
  @ArrayUnique()
  @Matches(LIST_COLUMN_ID, { each: true })
  hidden: string[];
}
