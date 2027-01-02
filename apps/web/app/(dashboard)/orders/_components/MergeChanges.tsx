import type { ActiveOrderSummary } from "@/lib/api/orders";
import { formatMoney, formatQty } from "@/lib/format";

interface TypedLine {
  productId: string;
  productName: string;
  qty: number;
  unitsPerBox?: number;
  /** The price a person typed (or the page filled in from the last sale); none: the open order's price stays. */
  discountedPrice?: number;
  listPrice: number;
  specialPrice?: number;
}

/** What a merge changes besides the goods (W-3487): only the lines that change something, in the save's own rules. */
export function MergeChanges(props: {
  open: ActiveOrderSummary;
  shippingFee: number;
  notes?: string;
  urgent?: boolean;
  lines: TypedLine[];
  /** Without the right to change prices the open order's price stays. */
  mayPrice: boolean;
  /** POS mode sends no urgent mark. */
  pos?: boolean;
}) {
  const { open, shippingFee, notes, urgent, lines, mayPrice, pos } = props;
  const says: string[] = [];
  if (shippingFee > 0 && open.shippingFee != null)
    says.push(
      shippingFee > open.shippingFee
        ? `Shipping becomes ${formatMoney(shippingFee)}.`
        : `Shipping stays ${formatMoney(open.shippingFee)}.`,
    );
  if (notes?.trim()) says.push("Your note is added.");
  if (urgent && !pos && !open.urgent) says.push("The order is marked urgent.");
  const held = open.lines ?? [];
  const packOf = (li: TypedLine) => (Number(li.unitsPerBox ?? 0) > 1 ? li.unitsPerBox : null);
  const joins = (li: TypedLine) =>
    held.find((l) => l.productId === li.productId && (l.unitsPerBox ?? packOf(li)) === packOf(li));
  for (const was of mayPrice ? held : []) {
    const added = lines.filter((li) => joins(li) === was);
    const typed = added.filter((li) => li.discountedPrice != null);
    const last = typed[typed.length - 1]; // the newest price counts for the whole line
    if (!last || formatMoney(was.unitPrice) === formatMoney(last.discountedPrice!)) continue;
    const alone = held.filter((l) => l.productId === was.productId).length === 1;
    const qty = added.reduce((sum, li) => sum + li.qty, was.qty);
    const today = last.discountedPrice === (last.specialPrice ?? last.listPrice); // no new price: free units stay
    // a boxed price is per box, its quantity in pieces
    const which = [alone && "all ", !packOf(last) && `${formatQty(qty)} `].filter(Boolean).join("");
    says.push(
      `${last.productName}: ${which}at ${formatMoney(last.discountedPrice!)} (was ${formatMoney(was.unitPrice)}).${was.freeUnits && !today ? " It no longer gets free units." : ""}`,
    );
  }
  if (!says.length) return null;
  return (
    <ul data-testid="merge-changes" className="space-y-1 break-words text-sm text-navy">
      {says.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}
