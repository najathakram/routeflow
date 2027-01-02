import { RaisePoToggle } from "@/components/RaisePoToggle";
import { billItemFromRow } from "@/lib/po-prefill";
import { raisePoBlocker } from "@/lib/raise-po";
import type { LineItemRow } from "./bill-line";

/** Why these lines can't raise an order, or null (W-2994). The bill saves either way. */
export function raiseBlocker(
  supplierId: string,
  rows: LineItemRow[],
  products: ReadonlyArray<{ name: string; kind?: string | null }>,
) {
  const family = products.find((p) => p.kind === "FAMILY");
  return (
    raisePoBlocker(supplierId, rows.map(billItemFromRow)) ??
    (family ? `${family.name} is a product family. Pick one of its variants first.` : null)
  );
}

/** The order a new bill belongs to: one that exists, or one raised from its lines, never both. */
export function BillOrderField({
  orders,
  value,
  onPick,
  disabled,
  raise,
}: {
  orders: ReadonlyArray<{ id: string; poNumber: string }>;
  value: string;
  onPick: (id: string) => void;
  disabled: boolean;
  /** Left out on a bill opened from an order. */
  raise?: React.ComponentProps<typeof RaisePoToggle>;
}) {
  return (
    <>
      <div>
        <label className="mb-1.5 block text-sm font-medium text-navy/80">
          PO # <span className="text-navy/70 font-normal">(optional)</span>
        </label>
        <select
          value={value}
          onChange={(e) => {
            onPick(e.target.value);
            raise?.onChange(false);
          }}
          disabled={disabled}
          className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-50"
        >
          <option value="">No linked PO</option>
          {orders.map((po) => (
            <option key={po.id} value={po.id}>
              {po.poNumber}
            </option>
          ))}
        </select>
      </div>
      {raise && !value && <RaisePoToggle {...raise} />}
    </>
  );
}
