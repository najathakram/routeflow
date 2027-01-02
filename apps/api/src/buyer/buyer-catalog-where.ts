import { sameAnyCase } from "../common/any-case";
/**
 * H6 (qa-azm 2026-10-13): the buyer catalog's search and category clauses. A family variant stores only its own
 * label ("Classic") and no category of its own, so the staff list's clauses (name/sku/barcode/unitSku contains,
 * category equals) never find it by what a buyer types ("chips") or under its family's category ("Snacks").
 */
const ci = (value: string) => ({ contains: value, mode: "insensitive" as const });

/** Matches the product's own name/codes, its variant label, or its family's name/SKU. */
export function buyerSearchWhere(search: string): Record<string, unknown> {
  return {
    OR: [
      { name: ci(search) },
      { sku: ci(search) },
      { barcode: ci(search) },
      { unitSku: ci(search) },
      { variantName: ci(search) },
      { parent: { name: ci(search) } },
      { parent: { sku: ci(search) } },
    ],
  };
}

/** For a phrase that finds nothing: every word (the first 20), each in any field. "mint acme" finds "Acme 50K - Mint". */
export const buyerWordsWhere = (search: string): Record<string, unknown> => ({
  AND: search.split(/\s+/, 20).map((word) => buyerSearchWhere(word)),
});

/** The search without its lone dashes: "Acme Chips - Mint" is how the shop shows a flavor stored as "Mint". */
export const withoutDashes = (search: string) => search.replace(/(?<!\S)[-–—]+(?!\S)/g, "").trim();

/**
 * B1608: "no category of its own" is null OR blank (''). Categories are stored as typed, so a cleared field can
 * save ''. The one rule for every buyer read that falls back to the family's category: the filter, the category
 * list and the rail counts.
 */
export const BUYER_NO_OWN_CATEGORY = { OR: [{ category: null }, { category: "" }] };

/** A product with no category of its own whose family has one: it counts and lists under the family's. */
export const BUYER_INHERITS_FAMILY_CATEGORY = {
  AND: [BUYER_NO_OWN_CATEGORY, { parent: { category: { not: null } } }],
};

/** The product's own category, or (when it has none) its family's. Case-insensitive like the staff list. */
export function buyerCategoryWhere(category: string): Record<string, unknown> {
  const eq = sameAnyCase(category);
  return { OR: [{ category: eq }, { AND: [BUYER_NO_OWN_CATEGORY, { parent: { category: eq } }] }] };
}
