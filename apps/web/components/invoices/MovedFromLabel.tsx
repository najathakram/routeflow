import type { InvoiceMovedFrom } from "@routeflow/types";
import { invoiceMovedFromLabel } from "./invoice-move-copy";

/** W-1949: a small label under an invoice that was moved in from another customer (the invoice lists). Renders nothing otherwise. */
export function MovedFromLabel({ movedFrom }: { movedFrom?: InvoiceMovedFrom | null }) {
  if (!movedFrom?.businessName) return null;
  const text = invoiceMovedFromLabel(movedFrom.businessName);
  // A long name is clipped with an ellipsis on a phone card; the tooltip (and a long press) carries the full words.
  return (
    <span
      className="block truncate text-xs font-normal text-navy/60"
      data-testid="moved-from"
      title={text}
    >
      {text}
    </span>
  );
}
