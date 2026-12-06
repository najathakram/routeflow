import { roundMoney, type DiscountTaxBase } from "@routeflow/pricing"; // discount-source: exempt (takes the ORDER mode from its caller; loads only invoice items)
import { keptFeeTotals } from "./stored-tax-state";
import { isNsfLine } from "./nsf-line";

/**
 * #2242 (SA-395 5a) + B1659 PR-K (quick-1430): the ONE keep helper for the lines an invoice already carries that a
 * delete-and-rebuild from the ORDER must keep. Both rebuild writers call it (the in-place restate and the pre-delivery
 * reconcile), so the figures they write come from one place.
 *
 *  - The system NSF bounce-fee lines (the order has none; `setCheckStatus` books them on the invoice alone): kept at
 *    their exact amounts, untaxed. Classification is #2169's shared predicate (`isNsfLine`).
 *  - The hand-added fee rows in `feeIds` (the ids the partition vouched for, `keptFeeLines`): kept with their OWN tax,
 *    from `keptFeeTotals` (stored-tax-state.ts, the editor's own sum) over their stored rows. Never computed inline.
 *
 * Callers delete with `keepIds` excluded and add `keptSubtotal` to the rebuilt subtotal and `keptTax` to the rebuilt
 * tax AFTER the order's own tax proration (neither enters the order-proportion tax share).
 */
export async function keptLines(
  db: any,
  invoiceId: string,
  feeIds: readonly string[],
  isTaxExempt: boolean,
  discountBase: DiscountTaxBase, // the ORDER's mode (SA-1141 R4); a kept fee exists only when it is not PRE_TAX
): Promise<{ keepIds: string[]; keptSubtotal: number; keptTax: number }> {
  const items: Array<Record<string, any>> = await db.invoiceItem.findMany({
    where: { invoiceId },
    select: {
      id: true,
      subtotal: true,
      taxRate: true,
      categoryTaxAmount: true,
      description: true,
      systemKind: true,
    },
  });
  const nsf = items.filter((it) => isNsfLine(it as any));
  const fees = items.filter((it) => feeIds.includes(it.id) && !isNsfLine(it as any));
  const feeSum = keptFeeTotals(fees as any, isTaxExempt, discountBase);
  return {
    keepIds: [...nsf, ...fees].map((it) => it.id),
    keptSubtotal: roundMoney(nsf.reduce((n, it) => n + Number(it.subtotal), 0) + feeSum.subtotal),
    keptTax: feeSum.tax,
  };
}
