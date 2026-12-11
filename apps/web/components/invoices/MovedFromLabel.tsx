import type { InvoiceMovedFrom } from "@routeflow/types";
import { invoiceMovedFromLabel } from "./invoice-move-copy";

/** W-1949: a small label under an invoice that was moved in from another customer (the invoice lists). Renders nothing otherwise. */
export function MovedFromLabel({ movedFrom }: { movedFrom?: InvoiceMovedFrom | null }) {
  if (!movedFrom?.businessName) return null;
  return (
    <span className="block text-xs font-normal text-navy/60" data-testid="moved-from">
      {invoiceMovedFromLabel(movedFrom.businessName)}
    </span>
  );
}
