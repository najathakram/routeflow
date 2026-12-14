import { costPerSellingUnit } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";

/** Cost shown the way price is: per box first with the per-piece figure under it; a single-piece product shows one figure. */
export function CostPerBox({
  averageCost,
  unitsPerBox,
  className,
}: {
  averageCost: number;
  unitsPerBox?: number | null;
  className?: string;
}) {
  const boxed = Number(unitsPerBox ?? 0) > 1;
  if (!boxed) return <span className={className}>{formatMoney(averageCost)}</span>;
  return (
    <span className={className}>
      <span className="block">{formatMoney(costPerSellingUnit(averageCost, unitsPerBox))}</span>
      <span className="block text-xs font-normal text-navy/60">
        {formatMoney(averageCost)} / pc
      </span>
    </span>
  );
}
