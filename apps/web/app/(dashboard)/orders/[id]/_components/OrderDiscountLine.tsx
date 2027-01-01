import { countedDiscount } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";

/** An order's discount as its total counts it, and the whole of it while it gives way to the goods (W-3453). */
export function OrderDiscountLine({ given, goods }: { given: unknown; goods: unknown }) {
  const all = Number(given ?? 0);
  const counts = countedDiscount(all, Number(goods ?? 0));
  if (!(all > 0)) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 text-success">
      <dt>Discount</dt>
      <dd className="money">-{formatMoney(counts)}</dd>
      {counts < all && (
        <dd className="w-full text-xs text-navy/60">
          {formatMoney(all)} given. It counts up to the goods.
        </dd>
      )}
    </div>
  );
}
