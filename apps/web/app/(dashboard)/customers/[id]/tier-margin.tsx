import { classifyMargin, computeMarginFraction } from "@routeflow/pricing";
import { Cost } from "@/components/cost/CostDisplay";
import { useMarginConfig } from "@/lib/api/margin";

/** Their price against today's cost (pos-cost-roles §1), behind the page's eye. `price` is null until it is confirmed. */
export function TierMargin({
  price,
  product,
}: {
  price: number | null;
  product?: { averageCost?: number | string | null; unitsPerBox?: number | null } | null;
}) {
  const floor = useMarginConfig().data?.defaultMarginFloor ?? 0.15;
  const margin =
    price == null || product?.averageCost == null
      ? null
      : computeMarginFraction(price, Number(product.averageCost), product.unitsPerBox);
  if (margin == null) return <span className="text-navy/30">—</span>;
  const cls = classifyMargin(margin, floor);
  const color =
    cls === "belowFloor" || cls === "belowCost"
      ? "text-danger"
      : cls === "warn"
        ? "text-amber-600"
        : "text-success";
  return (
    <Cost>
      <span className={color}>{(margin * 100).toFixed(1)}%</span>
    </Cost>
  );
}
