/**
 * W-2719: "Total by product". The one family rule and the one list of places the block can be turned
 * on, for the web (screens) and the API (the setting, and paper).
 */

/** The fields `productFamily` reads off a product. `parent`: null = the server dropped it. */
export interface FamilyProduct {
  id: string;
  name: string;
  parentProductId?: string | null;
  parent?: { name: string } | null;
}

/**
 * The family a product counts under: its parent, else itself (also when the server dropped the
 * parent). Undefined = not known (no product, or a parent that was never read).
 */
export function productFamily(
  product: FamilyProduct | null | undefined,
): { key: string; name: string } | undefined {
  if (!product) return undefined;
  const { id, name, parentProductId, parent } = product;
  if (parentProductId && parent?.name) return { key: parentProductId, name: parent.name };
  if (!parentProductId || parent === null) return { key: id, name };
  return undefined;
}

export const PRODUCT_TOTALS_PLACES = [
  "invoices",
  "orders",
  "counter",
  "invoicePdf",
  "packingSlip",
  "receipt",
] as const;
export type ProductTotalsPlace = (typeof PRODUCT_TOTALS_PLACES)[number];

/** A business that never opened the setting: the screens show it, nothing on paper changes. */
export const DEFAULT_PRODUCT_TOTALS_PLACES: readonly ProductTotalsPlace[] = [
  "invoices",
  "orders",
  "counter",
];

/**
 * The stored text (a JSON list of the places that are ON). Never saved or unreadable = the default;
 * a saved empty list = none; unknown values are dropped.
 */
export function parseProductTotalsPlaces(raw: string | null | undefined): ProductTotalsPlace[] {
  try {
    const list: unknown = JSON.parse(raw ?? "");
    if (Array.isArray(list)) return PRODUCT_TOTALS_PLACES.filter((p) => list.includes(p));
  } catch {
    /* unreadable: the default */
  }
  return [...DEFAULT_PRODUCT_TOTALS_PLACES];
}

/** The picked beginnings of names (a JSON list of texts). Never saved or unreadable = none. */
export function parseProductLineNames(raw: string | null | undefined): string[] {
  try {
    const list: unknown = JSON.parse(raw ?? "");
    if (!Array.isArray(list)) return [];
    const names = list.map((n) => (typeof n === "string" ? n.trim() : ""));
    return [...new Set(names.filter(Boolean))];
  } catch {
    return [];
  }
}

/** A part never breaks ("25 pcs"); a long list of units may wrap between parts (screen and paper). */
export const wrapBetween = (text: string): string =>
  text
    .split(" · ")
    .map((part) => part.replace(/ /g, "\u00a0"))
    .join(" · ");
