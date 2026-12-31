import { formatMoney } from "@/lib/format";

/** W-3647: a line worth less than its discount says how much of it is taken now; the rest comes back with the price. */
export const DiscountUsed = ({ discount, worth }: { discount?: number; worth: number }) =>
  discount && discount > worth ? (
    <p className="mt-1 text-xs text-navy/60">
      {`Discount ${formatMoney(discount)}, ${formatMoney(worth)} used`}
    </p>
  ) : null;
