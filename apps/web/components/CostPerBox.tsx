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

/** The same figure as one line of text, for tight rows: "$37.50 per box ($7.50 / pc)", or with `short` just "$7.50 / pc". */
export function avgCostText(
  value: number | null | undefined,
  unitsPerBox?: number | null,
  short = false,
): string {
  if (!value) return "—";
  if (!(Number(unitsPerBox ?? 0) > 1)) return formatMoney(value);
  const piece = `${formatMoney(value)} / pc`;
  return short
    ? piece
    : `${formatMoney(costPerSellingUnit(value, unitsPerBox))} per box (${piece})`;
}
