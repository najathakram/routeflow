import { LINE_NAME_PRODUCT_SELECT } from "./invoice-line-name";
import {
  LEGACY_DISCOUNT_BASE,
  roundMoney,
  type DiscountTaxBase,
  type LadderUnit,
} from "@routeflow/pricing";
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { effectiveTaxRateFromTotals } from "../common/tax-rate";
import { summedDiscount } from "../orders/order-totals";
import { assertSellableLines } from "../products/sellable-lines";
import type { CreateInvoiceDto } from "./dto/create-invoice.dto";
import type { EntitlementsService } from "../billing/entitlements.service";
import { prepareUnitLadders, requestsUnit } from "../orders/unit-line-build";
import { customerPricing } from "../orders/units-prices-v2";
import { asLadderProduct, normalizeDerivedBaseLine } from "../products/line-units";

/**
 * The read/fold steps `InvoicesService.create()` runs around `buildManualInvoiceLines`, lifted VERBATIM
 * so `EstimatesService.convertToInvoice()` builds an invoice through the SAME path instead of a copy (B659).
 * `create()` is unchanged in behaviour. The regulated SALE-ledger write itself is NOT here — both callers
 * use `pack-at-sale.ts`'s `packAtSaleByProduct`/`toSaleLedgerLines` directly (the boxes/pieces/unitsPerBox/
 * packAtSale-carrying shape B661/B700/SA-078 rely on), not a third, thinner copy of that mapping.
 */

/**
 * Pre-fetches every product-linked line's box size + regulated-category snapshot, the units ladder gate
 * (flag.units_v1), and the regulated section (TrackedCategory) tax config.
 */
export async function loadManualLineContext(
  items: CreateInvoiceDto["items"],
  deps: {
    /** `PrismaService`, or a transaction shim (`forTenant: () => tx`) to read on the caller's connection. */
    prisma: { getTenantId(): string | null | undefined; forTenant(): any };
    entitlements: EntitlementsService;
    /**
     * Units P0b: when set, a derived Piece line from an old client (typed at the derived per-piece price) is
     * rewritten IN PLACE in `items` into the pack line's pieces at the PACK price (see `derivedBaseAsPackItems`).
     * The pack price is the customer's tier PER PRODUCT (a CustomerPrice override beats the default tier), the
     * same resolution an order uses.
     */
    derivedBaseCustomer?: { id: string; tier: number };
  },
) {
  const { prisma, entitlements } = deps;
  const productIds = [...new Set(items.filter((i) => i.productId).map((i) => i.productId!))];
  const products: Array<{
    id: string;
    name?: string;
    kind?: string;
    trackedCategoryId?: string | null;
  }> =
    productIds.length > 0
      ? await prisma.forTenant().product.findMany({
          where: { id: { in: productIds } },
          select: {
            id: true,
            ...LINE_NAME_PRODUCT_SELECT, // name + family: a variant line is stored "<Family> - <Variant>"
            kind: true,
            unit: true,
            baseUnitLabel: true,
            packLabel: true,
            unitsPerBox: true,
            pricePerUnit: true,
            priceTier2: true,
            priceTier3: true,
            priceTier4: true,
            priceTier5: true,
            orderUnitRef: true, // S19: the customer layer reads the product's anchor
            packAuto: true,
            trackedCategoryId: true,
            trackedSubcategoryId: true,
            category: true, // W-1485: the label a new line is stamped with
          },
        })
      : [];
  const productMap = new Map<string, any>(products.map((p) => [p.id, p]));
  assertSellableLines(products); // WS8: a FAMILY is never a line
  // units_v1 (4c-1): the server ladder of the products a line names a unit for. The CALLER runs
  // resolveLineUnits per item (the unit-line-writers scanner requires every writer to call it itself).
  const unitsByProduct = await prepareUnitLadders(items, { isStaff: true, prisma, entitlements });
  if (deps.derivedBaseCustomer && items.some(requestsUnit)) {
    const { id: customerId, tier } = deps.derivedBaseCustomer;
    const overrides: Array<{ productId: string; pricingTier: number | null }> =
      productIds.length > 0
        ? await prisma.forTenant().customerPrice.findMany({
            where: { customerId, productId: { in: productIds } },
          })
        : [];
    const tierOf = new Map<string, number | null>(
      overrides.map((r) => [r.productId, r.pricingTier]),
    );
    // S19b A-7: a typed-price customer's Piece line is stamped at the pack's LAYER price, so it is no override on the edit.
    const pc = await customerPricing(
      { prisma, entitlements },
      customerId,
      productIds,
      { pricingTier: tier },
      overrides,
    );
    items.splice(
      0,
      items.length,
      ...derivedBaseAsPackItems(
        items,
        productMap,
        unitsByProduct,
        tier,
        tierOf,
        (p) => pc.layer(p)?.price,
      ),
    );
  }
  // RF-4: a regulated line carries + owes category tax, so load the tax config of its category.
  const catIds = [...new Set(products.map((p) => p.trackedCategoryId).filter(Boolean))] as string[];
  const categoryMap = new Map<string, any>(
    (catIds.length > 0
      ? await prisma.forTenant().trackedCategory.findMany({ where: { id: { in: catIds } } })
      : []
    ).map((c: any) => [c.id, c]),
  );
  return { productMap, categoryMap, unitsByProduct };
}

/**
 * RF-4: an exempt customer owes $0 of the category (regulated) tax exactly like the regular sales tax:
 * zero each line's snapshot IN PLACE, so the stored InvoiceItem + the regulated-sales ledger record the $0
 * that was billed. A no-op for a non-exempt customer.
 */
export function zeroExemptCategoryTax(
  itemsData: Array<{ categoryTaxAmount?: number }>,
  isTaxExempt: boolean,
): void {
  if (isTaxExempt) for (const it of itemsData) it.categoryTaxAmount = 0;
}

/**
 * RF-4: category (regulated) tax folds into an invoice's tax EXACTLY like the regular sales tax w.r.t. tax
 * exemption — an exempt customer owes $0 of BOTH. Returns the Σ per-line category tax (the builder's
 * `categoryTax`: the ONE levy sum, B1043); when exempt it returns 0 AND zeroes each line's snapshot in
 * place (`zeroExemptCategoryTax`). Signature and callers unchanged (SA-742r2 F2).
 */
export function foldCategoryTax(
  itemsData: Array<{ categoryTaxAmount?: number }>,
  isTaxExempt: boolean,
): number {
  zeroExemptCategoryTax(itemsData, isTaxExempt);
  // The levy is never reduced by a discount (SA-1141 R1), so the base is irrelevant here: LEGACY by definition (pinned).
  return sumInvoiceTotalsStrict(itemsData, {
    isTaxExempt,
    discountBase: LEGACY_DISCOUNT_BASE,
  }).categoryTax;
}

/**
 * The ONE order-derived regular-tax share: `order.tax` x (this invoice's subtotal / the order's subtotal),
 * cents-rounded, 0 for a tax-exempt customer. Used by the two single-invoice builders that cut an invoice from
 * the order (reconcile, the partial create). The DRAFT-partial price follow reaches the same figure another way:
 * it sums its lines through sumInvoiceTotalsStrict at the order-derived rate (spec-pinned equal). (The multi-invoice splits allocate
 * the same tax across siblings with a rounding remainder; that is a different, group-wide rule.)
 */
export function regularTaxShare(
  order: { tax?: unknown; subtotal?: unknown },
  subtotal: number,
  isTaxExempt: boolean,
): number {
  if (isTaxExempt) return 0;
  return roundMoney(Number(order.tax) * (subtotal / (Number(order.subtotal) || 1)));
}

/**
 * The ONE multi-invoice regular-tax allocator (createInvoiceFromOrder's groups, the draft-sibling rebuild):
 * each group's share is `order.tax` x (group subtotal / the order's subtotal), cents-rounded, and the rounding
 * remainder against the BILLED portion's tax goes to the LARGEST-subtotal group (never a tiny trailing group,
 * which could round to a negative tax). Siblings sum to the single-invoice tax exactly. 0 for an exempt
 * customer. Returns one regular tax per group, in order.
 */
export function allocateOrderRegularTax(
  order: { tax?: unknown; subtotal?: unknown },
  groupSubtotals: readonly number[],
  isTaxExempt: boolean,
): number[] {
  const shares = groupSubtotals.map(() => 0);
  if (isTaxExempt || groupSubtotals.length === 0) return shares;
  const orderSubtotal = Number(order.subtotal) || 1;
  const orderTax = Number(order.tax) || 0;
  const billed = roundMoney(groupSubtotals.reduce((s, g) => s + g, 0));
  const totalTax = roundMoney(orderTax * (billed / orderSubtotal));
  let allocated = 0;
  groupSubtotals.forEach((g, i) => {
    shares[i] = roundMoney(orderTax * (g / orderSubtotal));
    allocated = roundMoney(allocated + shares[i]);
  });
  const remainder = roundMoney(totalTax - allocated);
  if (remainder !== 0) {
    let maxIdx = 0;
    for (let i = 1; i < groupSubtotals.length; i++)
      if (groupSubtotals[i] > groupSubtotals[maxIdx]) maxIdx = i;
    shares[maxIdx] = roundMoney(shares[maxIdx] + remainder);
  }
  return shares;
}

/**
 * SA-728 / units P0b: a derived Piece from an old client (typed at the derived per-piece price) becomes the
 * pack line's pieces at the PACK price, so computeLineSubtotal prorates it. Every other item is the same object.
 */
export function derivedBaseAsPackItems<T extends { productId?: string | null }>(
  items: T[],
  products: ReadonlyMap<string, any>,
  ladders: ReadonlyMap<string, LadderUnit[]>,
  customerTier?: number | null,
  tierOverrides?: ReadonlyMap<string, number | null>,
  /** S19b A-7, flag.units_prices_v2 only: the pack's customer-layer price (stamped instead of the tier's pack price). */
  layerPackPrice?: (product: any) => number | null | undefined,
): T[] {
  return items.map((it) => {
    const p = it.productId ? products.get(it.productId) : undefined;
    if (!p) return it;
    return normalizeDerivedBaseLine(
      it as T & Parameters<typeof normalizeDerivedBaseLine>[0],
      asLadderProduct(p),
      ladders.get(p.id) ?? [],
      tierOverrides?.get(p.id) ?? customerTier ?? 1,
      { price: "pack", packPrice: layerPackPrice?.(p) },
    );
  });
}

/**
 * Moved verbatim from InvoicesService (#3542, size ratchet).
 * B294: the REGULAR (non-category) tax rate to stamp on order-derived invoice
 * lines. The order never carries a per-line/category rate for regular tax — it
 * applies one tenant-wide flat rate (orders.service.getTaxRate(), sourced from
 * `settings.taxRate`) to its whole subtotal (`order.tax = subtotal * rate`), so
 * `order.tax / order.subtotal` recovers that same rate exactly (0 for an
 * exempt customer, mirroring foldCategoryTax's contract). Every order-derived
 * InvoiceItem.taxRate must carry this value: `applyPriceAdjustment` recomputes
 * an invoice's regular tax as `Σ li.subtotal * li.taxRate`, and a line built
 * with `taxRate: 0` silently zeroes the tax on the very next adjustment even
 * though the invoice was issued with the correct total.
 */
export function orderDerivedTaxRate(
  order: { tax?: unknown; subtotal?: unknown; discountAmount?: unknown; statedTaxRate?: number },
  isTaxExempt: boolean,
  // SA-1141 R5: the ORDER's mode (`discountModeOf(order)`), REQUIRED: the stored tax was levied on subtotal - discount in PRE_TAX.
  discountBase: DiscountTaxBase,
): number {
  if (order?.statedTaxRate != null) return isTaxExempt ? 0 : order.statedTaxRate; // no goods to read it from
  return effectiveTaxRateFromTotals(order?.tax, order?.subtotal, isTaxExempt, {
    discount: order && summedDiscount(order),
    discountBase,
  });
}

/** Stamps `orderDerivedTaxRate` onto every built line in place (mirrors foldCategoryTax's shape). */
export function applyOrderDerivedTaxRate(
  itemsData: Array<{ taxRate?: number }>,
  order: Parameters<typeof orderDerivedTaxRate>[0],
  isTaxExempt: boolean,
  discountBase: DiscountTaxBase,
): void {
  const rate = orderDerivedTaxRate(order, isTaxExempt, discountBase);
  for (const it of itemsData) it.taxRate = rate;
}
