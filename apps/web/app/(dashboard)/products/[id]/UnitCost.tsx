import { costPerSellingUnit } from "@routeflow/pricing";
import { Cost, useCostDisplay } from "@/components/cost/CostDisplay";
import { formatMoney } from "@/lib/format";
import type { UnitsCardProduct } from "./ProductUnitsCard";

/** W-3923: not for a family (it has no stock of its own), nor for a person who has no cost eye on this page. */
export function useShowsUnitCost(product: UnitsCardProduct): boolean {
  const { shown, canToggle } = useCostDisplay();
  return (shown || canToggle) && product.averageCost !== undefined && product.kind !== "FAMILY";
}

/** The average cost of one unit of `factor` pieces. Read-only; the average is stored per piece. */
export function UnitCost({ product, factor }: { product: UnitsCardProduct; factor: number }) {
  if (product.averageCost == null) return <>No cost set</>;
  return <Cost>{formatMoney(costPerSellingUnit(Number(product.averageCost), factor))}</Cost>;
}
