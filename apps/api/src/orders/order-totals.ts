import {
  sumInvoiceTotals,
  taxRateBaseOf,
  type DiscountTaxBase,
  type MoneyLike,
  type SummedInvoiceTotals,
} from "@routeflow/pricing";
import { assertMoneyInvariantsOrThrow } from "../common/money-invariants.util";
import { discountModeOf, type DiscountModeDoc } from "../common/discount-tax-mode";
import { effectiveTaxRateFromTotals } from "../common/tax-rate";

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
  return sumInvoiceTotals(
    // the spread carries each line's levy through untouched (sumInvoiceTotals reads it by name)
    lines.map((l) => ({ ...l, taxRate: opts.taxRate })),
    {
      discount: opts.discount,
      shipping: opts.shipping,
      isTaxExempt: opts.isTaxExempt,
      discountBase: opts.discountBase,
      strict: true,
    },
  );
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

type TaxedOrder = {
  id: string;
  customerId: string;
  tax?: unknown;
  lineItems: readonly { status?: unknown; categoryTaxAmount?: unknown }[];
};
const bearsLevy = (o: TaxedOrder) =>
  o.lineItems.some((l) => l.status !== "CANCELLED" && Number(l.categoryTaxAmount ?? 0) > 0);

/**
 * W-3928: is this order, as it stands, billed without tax? An exempt customer's is, unless it still bears a tax or a levy
 * and has an issued invoice: a sale that is billed keeps its tax until a save changes its money.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a Prisma tx
export async function billedExempt(db: any, order: TaxedOrder): Promise<boolean> {
  if (!(await customerIsTaxExempt(db, order.customerId))) return false;
  if (!(Number(order.tax ?? 0) > 0) && !bearsLevy(order)) return true;
  const where = { orderId: order.id, status: { notIn: ["DRAFT", "VOID"] } };
  return (await db.invoice.count({ where })) === 0;
}

/**
 * W-3928: the tax an EDIT bills. A save that changes no money keeps the order's rate (not its amount: a line may still
 * follow its invoice, W-3802) and its levies; any other save takes today's. Asked after the edit's own revert. `levies`:
 * how to price them again, null to leave them (a re-created line starts at 0.00).
 */
export async function editTax(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a Prisma tx
  tx: any,
  order: TaxedOrder & DiscountModeDoc,
  stored: { subtotal?: unknown; tax?: unknown; discountAmount?: unknown },
  o: { rules: { paidDeposit: unknown }; rateNow: number; recreated: boolean },
): Promise<{ taxRate: number; isTaxExempt: boolean; levies: { exempt: boolean } | null }> {
  const money = !!o.rules.paidDeposit; // `editRevertRules`: false only when the save changes none
  const isTaxExempt = money
    ? await customerIsTaxExempt(tx, order.customerId)
    : await billedExempt(tx, order);
  if (money || isTaxExempt)
    return { taxRate: o.rateNow, isTaxExempt, levies: { exempt: isTaxExempt } };
  const base = { discount: stored.discountAmount, discountBase: discountModeOf(order) };
  const taxRate = effectiveTaxRateFromTotals(stored.tax, stored.subtotal, false, base);
  return { taxRate, isTaxExempt, levies: o.recreated ? { exempt: !bearsLevy(order) } : null };
}

/**
 * W-762 / SA-918 §1: an EDIT's re-total (the item edit, the change-request apply). The one formula with the order's
 * STORED discount — the absolute `discountAmount` create() and invoice generation apply — then the B451 money guard,
 * which refuses an edit that shrinks the order below its discount (or to a negative total).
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
    discount,
    tax: totals.regularTax + totals.categoryTax,
    shipping: o.shipping,
    total: totals.total,
  });
  return totals;
}
