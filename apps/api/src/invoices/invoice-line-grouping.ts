import { InternalServerErrorException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LINE_GROUPING_SEED_KEY } from "./invoice-layout";

/**
 * W-1485 / SA-1308 PR-1: the one home of line grouping's stored facts. Two things are frozen, never derived at render:
 *
 *  - `Invoice.lineGrouping` is written ONLY in an `invoice.create` data literal, through `seedLineGrouping` (or a literal
 *    `null` on the historical import). No edit, restatement, PATCH, reorder or follow-the-order path writes it
 *    (`invoice-line-grouping.sites.spec.ts` pins both halves).
 *  - `InvoiceItem.productCategoryLabel` is stamped once, when the line is created (`productCategoryLabelOf`), and every
 *    rebuild that re-creates a line carries the stored label forward by `orderItemId` (`carryProductCategoryLabels`).
 *
 * Both are DISPLAY ONLY: never money. The business switch (`invoice.showCategorySections`) is read here and nowhere else.
 */
export { LINE_GROUPING_SEED_KEY };

/** Equal copy of `LINE_GROUPING_VALUES` in packages/types/api/line-grouping.ts (this app never value-imports that package); pinned by invoice-line-grouping.spec.ts. */
export const LINE_GROUPING_VALUES = ["category"] as const;
export type LineGrouping = (typeof LINE_GROUPING_VALUES)[number];

/**
 * The mode a NEW invoice is frozen with: the business switch as it stands right now. Only the exact string "true" turns it
 * on; an absent key or any other value is null (no grouping), never "category". A read that FAILS throws, and the create
 * stops with it (nothing is born with a guessed mode).
 */
export async function seedLineGrouping(systemConfig: {
  get(key: string): Promise<string | null | undefined>;
}): Promise<LineGrouping | null> {
  return (await readLineGroupingSeed(systemConfig)) ? "category" : null;
}

/** The business switch as the settings screen shows it (W-1485 PR-4): true only for the exact stored string "true". */
export async function readLineGroupingSeed(systemConfig: {
  get(key: string): Promise<string | null | undefined>;
}): Promise<boolean> {
  return (await systemConfig.get(LINE_GROUPING_SEED_KEY)) === "true";
}

/**
 * `seedLineGrouping`'s reader over a Prisma client or transaction, for a caller that holds no SystemConfigService (the
 * estimate convert, as `configuredTaxRateFraction` does). Every read is `where { tenantId, key }`. The `tenantId` is
 * REQUIRED: a missing one (null, undefined or "") throws the coded 500 `SYSTEM_CONFIG_TENANT_REQUIRED` before any
 * query. Every caller passes its tenant and none picks another reader without one (pinned by the spec).
 */
export function configReaderOf(
  db: { systemConfig: { findFirst(args: any): Promise<{ value: string } | null> } },
  tenantId: string | null | undefined,
) {
  if (!tenantId) {
    throw new InternalServerErrorException({
      code: API_ERROR_CODES.SYSTEM_CONFIG_TENANT_REQUIRED,
      message: "Settings were read without a business. This is a RouteFlow bug.",
    });
  }
  return {
    get: async (key: string) =>
      (
        await db.systemConfig.findFirst({
          where: { tenantId, key },
          select: { value: true },
        })
      )?.value ?? null,
  };
}

/** The order-line / invoice-line facts a label is taken from: the line's product and its own tracked category snapshot. */
export interface CategoryLabelSource {
  product?: { category?: string | null } | null;
  trackedCategory?: { name?: string | null; invoiceTreatment?: string | null } | null;
}

/**
 * The heading a line is grouped under: the regulated category's NAME when its treatment is SEPARATE_SECTION (the section
 * the invoice already prints, so the heading is not shown twice), else the trimmed free-text `Product.category`. Blank or
 * absent is null (the "Other items" section). Read from the line's OWN snapshot of the tracked category, never the product's.
 */
export function productCategoryLabelOf(line: CategoryLabelSource): string | null {
  // read through the line, never an alias of `trackedCategory` (the writer inventory treats an alias as a delegate)
  const regulatedName =
    line.trackedCategory?.invoiceTreatment === "SEPARATE_SECTION"
      ? line.trackedCategory.name?.trim()
      : undefined;
  return regulatedName || line.product?.category?.trim() || null;
}

/**
 * A rebuild re-creates lines; each one that already existed keeps the label it was created with (matched on
 * `orderItemId`, the stable identity of an order-derived line, and on its `productId`: a line whose product changed is a new
 * sale and takes the fresh stamp), even when the product has been recategorised since. Only a
 * line with no stored match keeps the label it was just built with. A stored row whose read did not select the column is
 * not a match (never a silent null). Mutates and returns `newLines`.
 */
export function carryProductCategoryLabels<
  T extends { orderItemId?: string | null; productId?: string | null },
>(
  newLines: T[],
  stored: ReadonlyArray<{
    orderItemId?: string | null;
    productId?: string | null;
    productCategoryLabel?: string | null;
  }>,
): T[] {
  const byOrderItem = new Map<string, { productId: string | null; label: string | null }>();
  for (const row of stored) {
    if (!row.orderItemId || !("productCategoryLabel" in row) || byOrderItem.has(row.orderItemId))
      continue;
    byOrderItem.set(row.orderItemId, {
      productId: row.productId ?? null,
      label: row.productCategoryLabel ?? null,
    });
  }
  for (const line of newLines) {
    const hit = line.orderItemId ? byOrderItem.get(line.orderItemId) : undefined;
    // a line whose product changed since is a new sale: it keeps the fresh stamp
    if (hit && hit.productId === (line.productId ?? null))
      (line as { productCategoryLabel?: string | null }).productCategoryLabel = hit.label;
  }
  return newLines;
}

/**
 * The invoice EDIT's write of the label: only a row that is NEW, or whose product was substituted (a new sale), takes the
 * live category. A row that keeps its product writes NO key, so its stored label stays exactly as it was created.
 */
export function editedLineLabel(
  keepsRow: boolean,
  line: CategoryLabelSource,
): { productCategoryLabel?: string | null } {
  return keepsRow ? {} : { productCategoryLabel: productCategoryLabelOf(line) };
}
