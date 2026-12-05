// IF-9b: rows per page on lists. The api's runtime copy of `@routeflow/types` list-page-size.ts (api
// code does not value-import that package); users.controller.preferences.spec.ts and
// settings.controller.list-page-size.spec.ts pin the sizes and the key equal to the shared ones.

export const LIST_PAGE_SIZES = [10, 20, 50, 100] as const;
/** Products also offers 200 (IF-9b PR 2, lead ruling A); only its own preference key accepts it. */
export const PRODUCT_LIST_PAGE_SIZES = [10, 20, 50, 100, 200] as const;

/** The SystemConfig key of the business default (GET/PATCH /settings `listDefaultPageSize`). */
export const LIST_DEFAULT_PAGE_SIZE_CONFIG_KEY = "lists.defaultPageSize";

/** An allowed size from a number or its decimal string; anything else (37, "100.0", null) is null. */
export function parseListPageSize(raw: unknown): number | null {
  const text = typeof raw === "number" ? String(raw) : raw;
  if (typeof text !== "string") return null;
  return (LIST_PAGE_SIZES as readonly number[]).find((n) => String(n) === text.trim()) ?? null;
}
