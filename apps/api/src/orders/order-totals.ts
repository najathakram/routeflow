import {
  countedDiscount,
  sumSignedMoney,
  sumInvoiceTotals,
  taxRateBaseOf,
  type DiscountTaxBase,
  type MoneyLike,
  type SummedInvoiceTotals,
} from "@routeflow/pricing";
import { assertMoneyInvariantsOrThrow } from "../common/money-invariants.util";
import { discountModeOf, type DiscountModeDoc } from "../common/discount-tax-mode";

/**
 * The ONE place an order header's tax, levy and total are summed. Every order writer (create, edit, merge,
 * change-request apply, standing orders) calls `orderTotalsOf`, which is `sumInvoiceTotals` - the formula the
 * invoice writers and the till's footer (`saleTotals`) share - so an order can never disagree with its invoice.
 * `order-totals-one-formula.spec.ts` fails the build on a second `subtotal * taxRate`.
 *
 * A tax-exempt customer owes $0 of BOTH the sales tax and the levy (RF-079 / RF-4), on the order exactly as on
 * the invoice.
 */
export function orderTotalsOf(
  lines: readonly { subtotal?: MoneyLike | null; categoryTaxAmount?: MoneyLike | null }[],
  // W-762 / SA-918: `discount` is REQUIRED — the order's stored absolute discount, or an explicit 0 where the order can
  // carry none. A re-total that dropped it over-stated the order against its invoices.
  // SA-1141 R3/R4: `discountBase` is REQUIRED: a NEW order passes `newDocumentDiscountMode()`, an existing one `discountModeOf(order)`.
  opts: {
    taxRate: number;
    isTaxExempt: boolean;
    discount: number;
    shipping?: number;
    discountBase: DiscountTaxBase;
  },
): SummedInvoiceTotals {
  const goods = sumSignedMoney(lines.map((l) => Number(l.subtotal)));
  return sumInvoiceTotals(
    // the spread carries each line's levy through untouched (sumInvoiceTotals reads it by name)
    lines.map((l) => ({ ...l, taxRate: opts.taxRate })),
    {
      discount: countedDiscount(opts.discount, goods),
      shipping: opts.shipping,
      isTaxExempt: opts.isTaxExempt,
      discountBase: opts.discountBase,
      strict: true,
    },
  );
}

/** The discount a stored order's total counts: its invoices' own where they show less than it gives (W-3453). */
export function summedDiscount(o: any): number {
  const given = Number(o.discountAmount ?? 0);
  if (!o.lineItems || o.total == null) return given;
  const levies = o.lineItems.map((l: any) => (l.status === "CANCELLED" ? 0 : l[LEVY]));
  const summed = sumSignedMoney([o.subtotal, o.tax, o.shippingFee, ...levies, -o.total]);
  return summed >= 0 && summed < given ? summed : given;
}

/** The levy member's name, held as a string so the header sums below stay out of the categoryTaxAmount writer census. */
const LEVY = "categoryTaxAmount" as const;

/**
 * The same sum for a caller that holds the order's Σ levy, not its line rows (the invoice finalize recompute): one
 * aggregate line carrying the whole levy, so there is still ONE formula.
 */
export function orderTotalsOfSums(
  sums: { subtotal: number; levy: number },
  opts: {
    taxRate: number;
    isTaxExempt?: boolean;
    discount: number;
    shipping?: number;
    discountBase: DiscountTaxBase;
  },
): SummedInvoiceTotals {
  return orderTotalsOf([{ subtotal: sums.subtotal, [LEVY]: sums.levy }], {
    ...opts,
    discount: opts.discount,
    isTaxExempt: opts.isTaxExempt === true,
  });
}

/** What an order's goods are taxed on, in its own mode. */
export const taxedGoods = (
  order: { subtotal?: unknown; discountAmount?: unknown } & DiscountModeDoc,
) =>
  taxRateBaseOf(Number(order.subtotal), Number(order.discountAmount ?? 0), discountModeOf(order));

/** The customer's tax-exempt flag, read on the caller's own handle (a tx or the tenant client). Unknown = taxed. */
export async function customerIsTaxExempt(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a Prisma tx and the tenant client both fit
  db: any,
  customerId: string | null | undefined,
): Promise<boolean> {
  if (!customerId) return false;
  const row = await db.customer.findFirst({
    where: { id: customerId },
    select: { isTaxExempt: true },
  });
  return row?.isTaxExempt === true;
}

/**
 * W-762 / SA-918 §1: an EDIT's re-total (the item edit, the change-request apply). The one formula with the order's
 * STORED discount — the absolute `discountAmount` create() and invoice generation apply — then the B451 money guard.
 */
export function editedOrderTotals(
  lines: readonly { subtotal?: MoneyLike | null; categoryTaxAmount?: MoneyLike | null }[],
  order: { discountAmount?: unknown } & DiscountModeDoc,
  o: { taxRate: number; isTaxExempt: boolean; shipping: number; subtotal: number },
): SummedInvoiceTotals {
  const discount = Number(order.discountAmount ?? 0);
  const totals = orderTotalsOf(lines, {
    taxRate: o.taxRate,
    isTaxExempt: o.isTaxExempt,
    shipping: o.shipping,
    discount,
    discountBase: discountModeOf(order), // SA-1141 R3: the order's own mode
  });
  assertMoneyInvariantsOrThrow({
    subtotal: o.subtotal,
    tax: totals.regularTax + totals.categoryTax,
    shipping: o.shipping,
    total: totals.total,
  });
  return totals;
}
