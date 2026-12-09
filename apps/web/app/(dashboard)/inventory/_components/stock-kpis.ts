import { stockState } from "@/lib/stock-status";

/** The inventory KPI strip's counts (OB-2). Inactive products and FAMILY parents are not stock lines, so they
 *  are not counted as "out of stock" or in "Total Products". Stock value is deliberately unchanged: inactive
 *  stock on hand is still stock the business holds, so it stays in the sum. */
interface KpiRow {
  currentStock: number;
  isActive: boolean;
  kind?: string | null;
  totalValue: number | null;
}

export function stockKpis(rows: readonly KpiRow[]) {
  const counted = rows.filter((r) => r.isActive && r.kind !== "FAMILY");
  return {
    total: counted.length,
    outOfStock: counted.filter((r) => stockState(r) === "out").length,
    stockValue: rows.reduce((sum, r) => sum + (r.totalValue ?? 0), 0),
  };
}

/** OB-11 (F030): the Stock tab hides inactive rows unless the "Inactive" chip is on. Only the table reads this;
 *  `stockKpis` always gets every row, so Stock value never moves with the chip. */
export function visibleStockRows<T extends { isActive: boolean }>(
  rows: readonly T[],
  showInactive: boolean,
): T[] {
  return showInactive ? [...rows] : rows.filter((r) => r.isActive);
}
