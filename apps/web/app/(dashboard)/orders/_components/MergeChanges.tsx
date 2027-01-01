import type { ActiveOrderSummary } from "@/lib/api/orders";
import { formatMoney, formatQty } from "@/lib/format";

interface TypedLine {
  productId: string;
  productName: string;
  qty: number;
  unitsPerBox?: number;
  /** The price a person typed (or the page filled in from the last sale); none: the open order's price stays. */
  discountedPrice?: number;
  priceType: string;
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
  for (const li of mayPrice ? lines : []) {
    const price = li.discountedPrice;
    if (price == null || !["DISCOUNTED", "MANUAL"].includes(li.priceType)) continue;
    const pack = Number(li.unitsPerBox ?? 0) > 1 ? li.unitsPerBox : null;
    const was = open.lines?.find(
      (l) => l.productId === li.productId && (l.unitsPerBox ?? pack) === pack,
    );
    if (!was || formatMoney(was.unitPrice) === formatMoney(price)) continue;
    const all = pack ? "all" : `all ${formatQty(was.qty + li.qty)}`; // a boxed price is per box, its quantity in pieces
    says.push(
      `${li.productName}: ${all} at ${formatMoney(price)} (was ${formatMoney(was.unitPrice)}).`,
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
