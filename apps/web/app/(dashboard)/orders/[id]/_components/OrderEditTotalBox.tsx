import { needsLiveCategory } from "@routeflow/pricing";
import { useQuery } from "@tanstack/react-query";
import { MoneyInput } from "@/components/MoneyInput";
import { apiClient } from "@/lib/api-client";
import { useSubscription } from "@/lib/api/billing";
import type { Order } from "@/lib/api/orders";
import { useLineProducts } from "@/lib/api/products";
import { useTrackedCategories } from "@/lib/api/tracked-categories";
import { wireDiscountBase } from "@/lib/discount-tax-base";
import { formatMoney } from "@/lib/format";
import { EditTaxLabel } from "./EditTaxLabel";
import { orderEditTotals, rateSource, storedOf } from "./order-edit-total";
import type { EditItemState } from "./order-line-edit";

type Totals = ReturnType<typeof orderEditTotals>;

/** A figure whose reads are still missing is a dash, never $0.00. */
export const moneyOrDash = (v: number | null) => (v === null ? "—" : formatMoney(v));

/** `orderEditTotals` over what the page holds, reading today's rate, and a product or category only when a line needs it. */
export function useOrderEditTotals(
  /** `taxRatePercent`: sent to a customer, who may not read /settings. */
  order: (Order & { taxRatePercent?: number }) | undefined,
  o: {
    /** None while the page is not being edited. */
    items: EditItemState[];
    /** The lines the editor was opened on, when a newer copy of the order has come in since. */
    stored?: Order["lineItems"] | null;
    shipping: number;
    isTaxExempt?: boolean;
    /** The customer's price for a product; null while their prices are unread. */
    priceFor: (product: { id: string }) => number | null;
  },
) {
  const stored = o.stored ?? order?.lineItems ?? [];
  const { data: settings } = useQuery<{ taxRate?: number | null }>({
    queryKey: ["settings"],
    queryFn: () => apiClient.get("/settings").then((r) => r.data),
    staleTime: 60_000,
    enabled: o.items.length > 0,
  });
  const { data: products } = useLineProducts(
    o.items
      .filter(
        (it) =>
          !storedOf(it, stored) || (it.promoFreeUnits && it.unitPrice !== it.originalUnitPrice),
      )
      .map((it) => it.productId),
  );
  const { data: categories } = useTrackedCategories(undefined, {
    enabled: o.items.some((it) => needsLiveCategory(rateSource(it, stored, products) ?? {})),
  });
  // the plan says whether a customer can have a price of their own
  const { data: plan } = useSubscription({ staleTime: 60_000 });
  const priceToday = (it: EditItemState) => {
    const product = products.find((p) => p.id === it.productId);
    return product && plan ? o.priceFor(product) : null;
  };
  const items = o.items.map((it) => ({ ...it, priceToday: priceToday(it) }));
  const totals: Totals = orderEditTotals(items, stored, {
    ...{ products, categories, shipping: o.shipping, isTaxExempt: o.isTaxExempt },
    taxPercent: settings ? Number(settings.taxRate) || 0 : order?.taxRatePercent,
    discount: Number(order?.discountAmount ?? 0),
    discountBase: wireDiscountBase(order?.discountTaxBase),
  });
  return { ...totals, priceToday };
}

const row = "flex justify-between text-sm text-navy/70 mt-1";

/** The live total under the lines while an order is edited. */
export function OrderEditTotalBox({
  order,
  totals,
  shippingFee,
  onShippingFee,
}: {
  order: Order;
  totals: Totals;
  shippingFee: number;
  onShippingFee: (fee: number) => void;
}) {
  const discount = Number(order.discountAmount ?? 0);
  return (
    <div className="ml-auto w-full max-w-xs rounded-lg border border-surface-border bg-surface-raised px-4 py-3">
      <div className="flex justify-between text-sm text-navy/70">
        <span>Subtotal</span>
        <span className="money text-navy/70">{moneyOrDash(totals.subtotal)}</span>
      </div>
      {discount > 0 && (
        <div className="flex justify-between text-sm text-success mt-1">
          <span>Discount</span>
          <span className="money">-{formatMoney(discount)}</span>
        </div>
      )}
      <div className={row}>
        <EditTaxLabel order={order} />
        <span className="money text-navy/70">{moneyOrDash(totals.regularTax)}</span>
      </div>
      {totals.categoryTax > 0 && (
        <div className={row}>
          <span>Regulated tax</span>
          <span className="money text-navy/70">{formatMoney(totals.categoryTax)}</span>
        </div>
      )}
      {/* Staff-editable shipping fee — never taxed, added after tax. */}
      <div className="flex items-center justify-between text-sm text-navy/70 mt-1">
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
        <span className="money text-[15px] text-navy">{moneyOrDash(totals.total)}</span>
      </div>
      {totals.total === null && (
        <p role="status" className="mt-1 text-xs text-navy/60">
          The new total needs figures that haven&apos;t loaded. You can still save.
        </p>
      )}
    </div>
  );
}
