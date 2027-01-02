import { roundMoney } from "@routeflow/pricing";
import { taxRateFractionFrom } from "../common/tax-rate";
import { LINE_INVOICE_ROWS } from "../orders/line-discounts";
import { taxedGoods } from "../orders/order-totals";
import { productDisplayName, type DisplayNameProduct } from "../products/product-display-name";
import { withLoosePacks } from "./loose-line-pack";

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
  nameIsWhole: true,
  parentProductId: true,
  // B1211 / W-2424: both tenant ids ride along ONLY so a parent in another tenant (a legacy cross-tenant link) is
  // dropped before its name is composed or sent (`safeParentName`, `dropForeignParents`).
  tenantId: true,
  parent: { select: { name: true, tenantId: true } },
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
  if (p && p.name != null)
    return lineProductName({ ...p, name: p.name, nameIsWhole: p.nameIsWhole ?? false });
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
  invoiceItems: LINE_INVOICE_ROWS, // W-3647: the discount its earlier bills already gave
} as const;

/** THE read of an order whose lines are billed: its live lines as the copier needs them (W-3647). */
export async function orderToBill(
  db: any,
  where: { id: string; tenantId?: string },
  how: "findUnique" | "findFirst" = "findUnique",
): Promise<any> {
  const lineItems = { where: { status: { not: "CANCELLED" } }, include: ORDER_LINE_INCLUDE };
  const order = await db.order[how]({ where, include: { lineItems } });
  return statedTaxRate(db, await withLoosePacks(db, order));
}

/** W-3647: a tax of 0.00 on goods worth less than a cent of tax states no rate: the tenant's then, as the order page takes. */
export async function statedTaxRate(db: any, order: any): Promise<any> {
  // an old line (no discount recorded) keeps the order's 0.00
  if (order && !Number(order.tax) && order.lineItems.every((l: any) => l.lineDiscount != null)) {
    const { tenantId } = order;
    const set = await db.systemConfig?.findFirst({ where: { tenantId, key: "settings.taxRate" } });
    const rate = taxRateFractionFrom(set?.value ?? null);
    if (!roundMoney(Math.max(0, taxedGoods(order)) * rate)) order.statedTaxRate = rate;
  }
  return order;
}

export interface LineNameProduct extends DisplayNameProduct {
  tenantId?: string | null;
  parent?: { name: string; tenantId?: string | null } | null;
}

/** A product row as a loader typed it: every name optional (a partial select). */
export interface LooseLineProduct {
  name?: string | null;
  variantName?: string | null;
  nameIsWhole?: boolean;
  parentProductId?: string | null;
  tenantId?: string | null;
  parent?: { name: string; tenantId?: string | null } | null;
}

/**
 * B1211: the family's name, only when the parent is in the SAME tenant as the product. A parent that carries a tenant id
 * the product cannot be compared with (or a different one) is another tenant's: no name. A parent whose `tenantId` key is absent was
 * already cleaned by a guard upstream (`tenantSafeParentView` in `order-find-one.ts`) and is trusted.
 */
export function safeParentName(product: {
  tenantId?: string | null;
  parent?: { name?: string | null; tenantId?: string | null } | null;
}): string | null {
  const parent = product.parent;
  if (!parent?.name) return null;
  if (!("tenantId" in parent)) return parent.name; // key ABSENT: scrubbed upstream; a null value is unknown, so dropped
  return product.tenantId != null && parent.tenantId === product.tenantId ? parent.name : null;
}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== "object") return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * THE one guard for a response: walks the rows a read returned and, on every product that names a `parent`, keeps
 * `{ name }` of a same-tenant parent and drops a foreign one (and the parent's `tenantId` either way). Mutates the
 * fresh rows in place and returns them. Call it once on what a read fetched, before it is composed or sent.
 */
export function dropForeignParents<T>(value: T): T {
  const seen = new Set<unknown>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!isPlain(v) || seen.has(v)) return;
    seen.add(v);
    if ("parentProductId" in v && isPlain(v.parent)) {
      const name = safeParentName(v as { tenantId?: string | null; parent?: { name?: string } });
      v.parent = name ? { name } : null;
    } else if ("parentProductId" in v && v.parent !== undefined && v.parent !== null) {
      v.parent = null;
    }
    for (const k of Object.keys(v)) walk(v[k]);
  };
  walk(value);
  return value;
}

/** The name a NEW line stores for a catalogue product. A standalone product is its own name. */
export function lineProductName(product: LineNameProduct): string {
  return productDisplayName(product, safeParentName(product));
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
  const { name, nameIsWhole = false } = product;
  return lineProductName({ ...product, name: name ?? "", nameIsWhole }) as D;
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
