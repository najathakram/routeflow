import { packFromOwnSplit } from "@routeflow/pricing";
import type { InvoiceItem } from "@/lib/api/invoices";

/** W-3965: a stored line's price is for another box than today's. */
export function OldBoxNote({ line }: { line?: InvoiceItem }) {
  const sold = Number(line?.unitsPerBox ?? (line && packFromOwnSplit(line)));
  const today = Number(line?.product?.unitsPerBox);
  if (line?.unitLabel || !(sold > 1 && today > 1) || sold === today) return null;
  const text = `For a box of ${sold}. Today's box is ${today}.`;
  return <p className="text-right text-xs text-navy/70">{text}</p>;
}
