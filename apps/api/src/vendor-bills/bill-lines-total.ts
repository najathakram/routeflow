import {
  billLineAmount,
  caseCostFromPieceCost,
  costPerSellingUnit,
  roundMoney,
  roundUnitCost,
  type BillLineAmounts,
} from "@routeflow/pricing";

export type { BillLineAmounts };

/**
 * The ONE pre-tax total of a bill's lines: each line priced by `billLineAmount` (the shared rule in
 * `@routeflow/pricing`: `(qty || 1) x (unitCost ?? unitPrice ?? 0)`), summed and rounded to cents. create(),
 * update() and the tax-only rebuild all price lines through this, so the three can never disagree about a line.
 */
export function billLinesTotal(items: readonly BillLineAmounts[]): number {
  return roundMoney(items.reduce((sum, item) => sum + billLineAmount(item), 0));
}

// W-3069: the two helpers below serve duplicate questions ONLY; what is owed and stored comes from the line.
type PricedLine = { unitCost?: unknown; unitPrice?: unknown };

/** A case price as the form filled it before it filled cents: piece cost (4 dp) x case size. */
const atPieceCost = (price: number, pack: number) =>
  roundUnitCost(costPerSellingUnit(roundUnitCost(price / pack), pack));

/** A line marked by the form, at its old price. A mark the fill could not have produced is ignored. */
export function beforeFill<T extends PricedLine & { filledPack?: unknown }>(item: T): T {
  const pack = Number(item.filledPack);
  const price = Number(item.unitCost ?? item.unitPrice ?? 0);
  const filled =
    Number.isInteger(pack) &&
    pack > 1 &&
    caseCostFromPieceCost(roundUnitCost(price / pack), pack) === price;
  return filled ? { ...item, unitCost: atPieceCost(price, pack) } : item;
}

/** A saved bill's total had every case line been priced at its piece cost; tax and the rest untouched. */
export function totalAtPieceCost(bill: {
  totalOwed: unknown;
  items?: ReadonlyArray<{ qty?: unknown; unitCost?: unknown; packSize?: unknown }>;
}): number {
  let moved = 0;
  for (const item of bill.items ?? []) {
    const qty = Number(item.qty);
    const unitCost = Number(item.unitCost);
    const pack = Math.trunc(Number(item.packSize ?? 0));
    if (pack > 1) {
      moved +=
        billLineAmount({ qty, unitCost: atPieceCost(unitCost, pack) }) -
        billLineAmount({ qty, unitCost });
    }
  }
  return roundMoney(Number(bill.totalOwed) + moved);
}
