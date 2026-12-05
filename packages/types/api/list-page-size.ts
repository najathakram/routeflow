// IF-9b: how many rows a list shows per page. One allow-listed preference key per screen
// (`list.<screen>.pageSize`) and one business default (SystemConfig `lists.defaultPageSize`). The
// person's own choice wins, then the business default (when that screen offers it), then the screen's
// own default. Each screen has its own sizes (lead ruling A for PR 2: Products adds 200). The api keeps
// a runtime copy (it cannot value-import this package), pinned equal by spec.

/** The sizes every list offers, and the only values the business default may take. */
export const LIST_PAGE_SIZES = [10, 20, 50, 100] as const;
/** Products also offers 200 (its "Show all" stays a screen-only extra and is never saved). */
export const PRODUCT_LIST_PAGE_SIZES = [10, 20, 50, 100, 200] as const;
export type ListPageSize = (typeof PRODUCT_LIST_PAGE_SIZES)[number];

/** The size a list shows when neither the person nor the business has chosen one. */
export const DEFAULT_LIST_PAGE_SIZE: ListPageSize = 20;

/** The SystemConfig key of the business default. */
export const LIST_DEFAULT_PAGE_SIZE_CONFIG_KEY = "lists.defaultPageSize";

/** The lists whose page size a person can keep. */
export const LIST_PAGE_SIZE_SCREENS = [
  "customers",
  "invoices",
  "products",
  "customerInvoices",
] as const;
export type ListPageSizeScreen = (typeof LIST_PAGE_SIZE_SCREENS)[number];

/** Each screen's sizes and its own default when nothing is chosen. */
export const LIST_PAGE_SIZE_RULES: Readonly<
  Record<ListPageSizeScreen, { sizes: readonly ListPageSize[]; fallback: ListPageSize }>
> = {
  customers: { sizes: LIST_PAGE_SIZES, fallback: DEFAULT_LIST_PAGE_SIZE },
  invoices: { sizes: LIST_PAGE_SIZES, fallback: DEFAULT_LIST_PAGE_SIZE },
  products: { sizes: PRODUCT_LIST_PAGE_SIZES, fallback: 50 },
  customerInvoices: { sizes: LIST_PAGE_SIZES, fallback: DEFAULT_LIST_PAGE_SIZE },
};

export function listPageSizePrefKey<S extends ListPageSizeScreen>(screen: S): `list.${S}.pageSize` {
  return `list.${screen}.pageSize`;
}

/**
 * A stored or sent size, as a number or its decimal string; anything off `sizes` (the business-default list when
 * omitted) reads as null.
 */
export function parseListPageSize(
  raw: unknown,
  sizes: readonly ListPageSize[] = LIST_PAGE_SIZES,
): ListPageSize | null {
  const text = typeof raw === "number" ? String(raw) : raw;
  if (typeof text !== "string") return null;
  return sizes.find((n) => String(n) === text.trim()) ?? null;
}

/** The person's choice, else the business default, else the screen's own default; each only when the screen offers it. */
export function resolveListPageSize(
  userPref: unknown,
  tenantDefault: unknown,
  screen: ListPageSizeScreen = "customers",
): ListPageSize {
  const { sizes, fallback } = LIST_PAGE_SIZE_RULES[screen];
  return parseListPageSize(userPref, sizes) ?? parseListPageSize(tenantDefault, sizes) ?? fallback;
}
