import * as React from "react";
import { InvoiceStatusBadge, invoiceTwoFactInput } from "@/lib/invoice-status-display";
import { fmtCalendarDate } from "@/lib/formatting";
import { useTenantToday } from "@/lib/tenant-timezone";

/**
 * W-1470 PR-2 (R-356 F4): the status row of the order page's invoice card. Staff read the shared invoice status tone; a
 * customer keeps master's Badge (ruling 7210882888). Moved out of `orders/[id]/page.tsx`, which sits at its size cap.
 */
export function OrderInvoiceStatusLine({
  status,
  dueDate: dueDateProp,
  staff,
  facts,
}: {
  status: string;
  dueDate?: string | null;
  staff: boolean;
  /** W-1995: the server's own figures (staff reads only); without them the badge keeps the stored word. */
  facts?: {
    total?: number | string | null;
    balanceDue?: number | string | null;
    isOverdue?: boolean | null;
    dueDate?: string | null;
    emailed?: boolean | null;
  };
}) {
  const dueDate = dueDateProp ?? facts?.dueDate;
  const tenantDay = useTenantToday(staff);
  const twoFact = invoiceTwoFactInput({ ...facts, dueDate }, tenantDay);
  return (
    <div className="flex items-center gap-2">
      <InvoiceStatusBadge status={status} staff={staff} twoFact={twoFact} />
      {dueDate && <span className="text-xs text-navy/70">Due {fmtCalendarDate(dueDate)}</span>}
    </div>
  );
}
