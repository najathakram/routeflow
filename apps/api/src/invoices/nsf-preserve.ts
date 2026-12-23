import { roundMoney, type DiscountTaxBase } from "@routeflow/pricing"; // discount-source: exempt (takes the ORDER mode from its caller; loads only invoice items)
import { judgedTotalsOf, keptFeeTotals, type StoredTaxLine } from "./stored-tax-state";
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
export type KeptLines = {
  keepIds: string[];
  keptSubtotal: number;
  keptTax: number;
  /** The kept rows as stored (NSF and hand-added fees), for the one stale-check sum (`restatedTaxOf`). */
  keptRows: Array<StoredTaxLine & { id: string }>;
  feeCount: number;
};

/** Nothing kept yet: the per-draft placeholder `rebuildSiblingDrafts` fills in. */
export const NO_KEPT: KeptLines = {
  keepIds: [],
  keptSubtotal: 0,
  keptTax: 0,
  keptRows: [],
  feeCount: 0,
};

export async function keptLines(
  db: any,
  invoiceId: string,
  feeIds: readonly string[],
  isTaxExempt: boolean,
  discountBase: DiscountTaxBase, // the ORDER's mode (SA-1141 R4); the fee's own tax is the same in both modes (no discount)
): Promise<KeptLines> {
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
    keptRows: [...nsf, ...fees] as KeptLines["keptRows"],
    feeCount: fees.length,
  };
}

/**
 * W-989: the tax a restate writes for a draft that KEEPS a hand-added fee under PRE_TAX: the stale check's own sum
 * (`judgedTotalsOf`) over the rebuilt rows plus the kept rows, under the draft's stored discount, so the next edit
 * never reads the draft as stale. null when it does not apply (LEGACY, or no hand-added fee kept): the caller's own tax stands.
 * W-2783: `ownLines` asks for that sum whatever the mode or the fee (each invoice of an "Update from order" save).
 */
export function restatedTaxOf(
  rebuilt: ReadonlyArray<StoredTaxLine>,
  kept: Pick<KeptLines, "keptRows" | "feeCount">,
  o: {
    discount: unknown;
    isTaxExempt: boolean;
    discountBase: DiscountTaxBase;
    ownLines?: boolean;
  },
): number | null {
  if (!o.ownLines && !(o.discountBase === "PRE_TAX" && kept.feeCount > 0)) return null;
  const opts = {
    discount: 0,
    shipping: 0,
    isTaxExempt: o.isTaxExempt,
    discountBase: o.discountBase,
  };
  return judgedTotalsOf([...rebuilt, ...kept.keptRows], opts, o.discount).tax;
}
