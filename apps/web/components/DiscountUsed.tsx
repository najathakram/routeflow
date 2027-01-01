import { formatMoney } from "@/lib/format";

/** W-3647: a line worth less than its discount says how much of it is taken now; the rest comes back with the price. */
export const DiscountUsed = ({
  discount,
  worth,
  over,
}: {
  discount?: number;
  worth: number;
  over?: boolean; // a typed one above the line's amount, which can't be saved
}) =>
  over ? (
    <p role="alert" className="mt-1 text-xs text-danger">
      {`Discount can be ${formatMoney(Math.max(0, worth))} at most`}
    </p>
  ) : discount && discount > worth ? (
    <p className="mt-1 text-xs text-navy/60">
      {`Discount ${formatMoney(discount)}, ${formatMoney(worth)} used`}
    </p>
  ) : null;
