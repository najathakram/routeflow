import * as React from "react";
import { InvoiceStatusBadge } from "@/lib/invoice-status-display";
import { fmtCalendarDate } from "@/lib/formatting";

/**
 * W-1470 PR-2 (R-356 F4): the status row of the order page's invoice card. Staff read the shared invoice status tone; a
 * customer keeps master's Badge (ruling 7210882888). Moved out of `orders/[id]/page.tsx`, which sits at its size cap.
 */
export function OrderInvoiceStatusLine({
  status,
  dueDate,
  staff,
}: {
  status: string;
  dueDate?: string | null;
  staff: boolean;
}) {
  return (
    <div className="flex items-center gap-2">
      <InvoiceStatusBadge status={status} staff={staff} />
      {dueDate && <span className="text-xs text-navy/70">Due {fmtCalendarDate(dueDate)}</span>}
    </div>
  );
}
