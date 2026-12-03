// IF-9b: how many rows a list shows per page. One allow-listed preference key per screen
// (`list.<screen>.pageSize`) and one business default (SystemConfig `lists.defaultPageSize`). The
// person's own choice wins, then the business default, then 20. The api keeps a runtime copy of the
// sizes (it cannot value-import this package), pinned equal by users.controller.preferences.spec.ts.

export const LIST_PAGE_SIZES = [10, 20, 50, 100] as const;
export type ListPageSize = (typeof LIST_PAGE_SIZES)[number];

/** The size a list shows when neither the person nor the business has chosen one. */
export const DEFAULT_LIST_PAGE_SIZE: ListPageSize = 20;

/** The SystemConfig key of the business default. */
export const LIST_DEFAULT_PAGE_SIZE_CONFIG_KEY = "lists.defaultPageSize";

/** The lists whose page size a person can keep. */
export const LIST_PAGE_SIZE_SCREENS = ["customers", "invoices"] as const;
export type ListPageSizeScreen = (typeof LIST_PAGE_SIZE_SCREENS)[number];

export function listPageSizePrefKey<S extends ListPageSizeScreen>(screen: S): `list.${S}.pageSize` {
  return `list.${screen}.pageSize`;
}

/** A stored or sent size, as a number or its decimal string; anything off the list reads as null. */
export function parseListPageSize(raw: unknown): ListPageSize | null {
  const text = typeof raw === "number" ? String(raw) : raw;
  if (typeof text !== "string") return null;
  return (
    ((LIST_PAGE_SIZES as readonly number[]).find((n) => String(n) === text.trim()) as
      ListPageSize | undefined) ?? null
  );
}

/** The person's choice, else the business default, else 20. */
export function resolveListPageSize(userPref: unknown, tenantDefault: unknown): ListPageSize {
  return parseListPageSize(userPref) ?? parseListPageSize(tenantDefault) ?? DEFAULT_LIST_PAGE_SIZE;
}
