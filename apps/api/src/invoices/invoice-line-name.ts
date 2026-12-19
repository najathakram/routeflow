import { productDisplayName, type DisplayNameProduct } from "../products/product-display-name";

/**
 * A family variant stores only its own label ("Classic"), which means nothing on an invoice line. A line reads
 * "<Family> - <Variant>" (`productDisplayName`, the same separator and double-prefix guard as web and mobile). Two
 * directions, one rule:
 *
 *  - WRITE (`lineProductName`): a NEW line stores the composed name, from the product and its family.
 *  - READ (`withFamilyNames`): an EXISTING line is composed on the way out, but only when its stored description is still
 *    the product's bare name or variant label. A description someone typed over it is left alone. Nothing is written
 *    back: the send fingerprint hashes the stored text (`invoice-send-state.ts`), so a rewrite would show every sent
 *    invoice as changed since sent.
 */

/** What a line's product must carry for either direction: its own names, and its family's name. */
export const LINE_NAME_PRODUCT_SELECT = {
  name: true,
  variantName: true,
  parentProductId: true,
  parent: { select: { name: true } },
} as const;

/**
 * W-2424: the product a READ surface selects for an order, return, route or history line: id, name and unit as before,
 * plus what `lineDisplayName` needs to show "<Family> - <Variant>". One select, one parent join per read (no N+1).
 */
export const ORDER_LINE_NAME_SELECT = {
  id: true,
  unit: true,
  ...LINE_NAME_PRODUCT_SELECT,
} as const;

/** The name a read surface shows for a line: the catalogue name composed with its family, else the line's own text. */
export function lineDisplayName(li: {
  name?: string | null;
  product?: LooseLineProduct | null;
}): string | null {
  const p = li.product;
  if (p && p.name != null) return lineProductName({ ...p, name: p.name });
  return li.name ?? null;
}

/** The order-line product read `buildInvoiceItemData` needs: the pack and category facts it always read, plus the names. */
export const ORDER_LINE_PRODUCT_SELECT = {
  ...LINE_NAME_PRODUCT_SELECT,
  unitsPerBox: true,
  trackedCategoryId: true,
  trackedSubcategoryId: true,
  category: true, // W-1485: the free-text category a new invoice line is stamped with (productCategoryLabelOf)
} as const;

/**
 * THE include of every order read that feeds `buildInvoiceItemData` (an order's non-cancelled lines): the frozen
 * composition rows, the product facts above, and the line's own tracked category (W-1485: its name is the heading of a
 * SEPARATE_SECTION line). One constant, so a loader cannot miss a field the builder reads (the F1 / F2 class).
 */
export const ORDER_LINE_INCLUDE = {
  components: { orderBy: { position: "asc" as const } },
  product: { select: ORDER_LINE_PRODUCT_SELECT },
  trackedCategory: { select: { name: true, invoiceTreatment: true } },
} as const;

export interface LineNameProduct extends DisplayNameProduct {
  parent?: { name: string } | null;
}

/** A product row as a loader typed it: every name optional (a partial select). */
export interface LooseLineProduct {
  name?: string | null;
  variantName?: string | null;
  parentProductId?: string | null;
  parent?: { name: string } | null;
}

/** The name a NEW line stores for a catalogue product. A standalone product is its own name. */
export function lineProductName(product: LineNameProduct): string {
  return productDisplayName(product, product.parent?.name);
}

const same = (a: string, b: string | null | undefined) =>
  b != null && a.trim().toLowerCase() === b.trim().toLowerCase();

/** An existing line's description as it reads: composed when it is still the bare name, else exactly as stored. */
export function displayLineDescription<D extends string | null | undefined>(
  description: D,
  product: LooseLineProduct | null | undefined,
): D {
  if (!description || !product?.parentProductId) return description;
  if (!same(description, product.name) && !same(description, product.variantName))
    return description;
  return lineProductName({ ...product, name: product.name ?? "" }) as D;
}

interface NamedLine {
  description: string;
  product?: LooseLineProduct | null;
}

/** The lines with each description composed (see `displayLineDescription`). A NEW array; the input rows are untouched. */
export function withFamilyNames<T>(items: readonly T[]): T[] {
  return items.map((line) => {
    const { description, product } = line as unknown as NamedLine;
    const composed = displayLineDescription(description, product);
    return composed === description ? line : { ...line, description: composed };
  });
}

/**
 * The description a NEW invoice line stores for an order line: a catalogue line uses the product's display name
 * ("<Family> - <Variant>"), an unlisted line its free-text `name`. `buildInvoiceItemData` writes it and the order's Sort A to Z
 * sorts on it, so "A to Z on the order" and "the A to Z its invoice would print" cannot differ (W-1187 ruling 7).
 */
export function orderLineInvoiceDescription(li: {
  product?: LineNameProduct | null;
  name?: string | null;
}): string {
  return li.product ? lineProductName(li.product) : (li.name ?? `Product`);
}
