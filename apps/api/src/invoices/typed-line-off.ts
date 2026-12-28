import { computeLineSubtotal, roundMoney } from "@routeflow/pricing";
import { priorUnitsPerBoxMap } from "./pack-at-sale";

/** What a stored invoice's rebuild tells the line builder; `invoiceId` is that invoice. */
export interface LineBuildOpts {
  priorBilledQty?: number;
  priorPack?: number | null;
  invoiceId?: string;
}

/** The options of every line of one stored invoice. */
export const rebuildOptsOf = (invoiceId: string, items: any[]) => {
  const packs = priorUnitsPerBoxMap(items);
  return (lineId: string): LineBuildOpts => ({ priorPack: packs.get(lineId), invoiceId });
};

/**
 * W-3359: an amount typed off a line billed short belongs to the pieces on that invoice, so the order line is its full price
 * less those amounts, and a part of it is priced from the full price. `own` is what this invoice's row took off. Null:
 * nothing typed, the whole line billed, or an order line whose money doesn't hold the amount (another rule priced it).
 */
export function typedOffOf(li: any, billQty: number, invoiceId?: string) {
  const qty = Number(li.qty);
  const rows: any[] = (li.invoiceItems ?? []).filter((r: any) => Number(r.qty) < qty);
  const sum = (of: any[]) => roundMoney(of.reduce((n, r) => n + Number(r.discount), 0));
  const off = sum(rows);
  if (!(off > 0) || !(billQty < qty)) return null;
  const full = computeLineSubtotal({
    ...li,
    qty,
    unitPrice: Number(li.unitPrice),
    unitsPerBox: Number(li.unitsPerBox ?? 0),
    freeUnits: Number(li.promoFreeUnits ?? 0),
  });
  if (roundMoney(Number(li.subtotal) + off) !== full) return null;
  return { full, own: sum(rows.filter((r) => r.invoiceId === invoiceId)) };
}
