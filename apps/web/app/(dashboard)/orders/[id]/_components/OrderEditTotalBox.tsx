import { MoneyInput } from "@/components/MoneyInput";
import type { OrderEditTotal } from "@routeflow/types";
import type { Order } from "@/lib/api/orders";
import { formatMoney } from "@/lib/format";
import { EditTaxLabel } from "./EditTaxLabel";

/** A figure the server gave: dimmed while a newer one is asked for, a dash when there is none. */
export const Figure = ({ value, pending }: { value?: number; pending: boolean }) => (
  <span aria-busy={pending} className="aria-busy:opacity-50">
    {value === undefined ? "—" : formatMoney(value)}
  </span>
);

const ROW = "mt-1 flex items-center justify-between text-sm text-navy/70 first:mt-0";

/** The live total under the lines while an order is edited. */
export function OrderEditTotalBox({
  order,
  figures,
  pending,
  canSave,
  shippingFee,
  onShippingFee,
}: {
  order: Order;
  figures: OrderEditTotal | null;
  pending: boolean;
  /** False when the page itself refuses this edit, so the line under a dash doesn't say that Save works. */
  canSave: boolean;
  shippingFee: number;
  onShippingFee: (fee: number) => void;
}) {
  const discount = Number(figures?.discount ?? order.discountAmount ?? 0);
  const money = (value?: number) => (
    <span className="money">
      <Figure value={value} pending={pending} />
    </span>
  );
  return (
    <div className="ml-auto w-full max-w-xs rounded-lg border border-surface-border bg-surface-raised px-4 py-3">
      <div className={ROW}>
        <span>Subtotal</span>
        {money(figures?.subtotal)}
      </div>
      {discount > 0 && (
        <div className="mt-1 flex justify-between text-sm text-success">
          <span>Discount</span>
          <span className="money">-{formatMoney(discount)}</span>
        </div>
      )}
      <div className={ROW}>
        <EditTaxLabel order={order} />
        {money(figures?.tax)}
      </div>
      {!!figures?.categoryTax && (
        <div className={ROW}>
          <span>Regulated tax</span>
          {money(figures.categoryTax)}
        </div>
      )}
      {/* Staff-editable shipping fee — never taxed, added after tax. */}
      <div className={ROW}>
        <label className="flex items-center gap-2">
          Shipping fee
          <MoneyInput
            min={0}
            placeholder="0.00"
            value={shippingFee}
            onChange={(v) => onShippingFee(Math.max(0, v ?? 0))}
            className="w-20 rounded border border-surface-border bg-white px-2 py-0.5 text-xs text-navy focus:outline-none focus:ring-1 focus:ring-brand-500"
          />
        </label>
      </div>
      <div className="flex justify-between text-base font-semibold text-navy border-t border-surface-border mt-2 pt-2">
        <span>New total</span>
        <span className="money text-[15px]">
          <Figure value={figures?.total} pending={pending} />
        </span>
      </div>
      {!figures && !pending && (
        <p role="status" className="mt-1 text-xs text-navy/60">
          The new total can&apos;t be shown right now.{canSave && " Save works as usual."}
        </p>
      )}
    </div>
  );
}
