import { billLineAmount, roundMoney, type BillLineAmounts } from "@routeflow/pricing";

export type { BillLineAmounts };

/**
 * The ONE pre-tax total of a bill's lines: each line priced by `billLineAmount` (the shared rule in
 * `@routeflow/pricing`: `(qty || 1) x (unitCost ?? unitPrice ?? 0)`), summed and rounded to cents. create(),
 * update() and the tax-only rebuild all price lines through this, so the three can never disagree about a line.
 */
export function billLinesTotal(items: readonly BillLineAmounts[]): number {
  return roundMoney(items.reduce((sum, item) => sum + billLineAmount(item), 0));
}
