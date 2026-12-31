import * as React from "react";
import Link from "next/link";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { canEmailAgain } from "@/lib/invoice-send-state";
import { InvoiceStatusBadge, invoiceTwoFactInput } from "@/lib/invoice-status-display";
import { fmtCalendarDate } from "@/lib/formatting";
import { tenantDateOf, useTenantTimeZone, useTenantToday } from "@/lib/tenant-timezone";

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
    id?: string;
    /** W-3704: when the email that counts went out, only on an invoice that changed after it. */
    changedSinceEmailedAt?: string | null;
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
    <>
      <div className="flex items-center gap-2">
        <InvoiceStatusBadge status={status} staff={staff} twoFact={twoFact} />
        {dueDate && <span className="text-xs text-navy/70">Due {fmtCalendarDate(dueDate)}</span>}
      </div>
      {staff && facts?.changedSinceEmailedAt && (
        <ChangedSinceEmailed id={facts.id} at={facts.changedSinceEmailedAt} status={status} />
      )}
    </>
  );
}

/** W-3704: the link leads to the invoice, where the Email button stands; the same statuses have one there. */
function ChangedSinceEmailed({ id, at, status }: { id?: string; at: string; status: string }) {
  const zone = useTenantTimeZone();
  const mayEmail = !useDeniedGroups().includes("FINANCE");
  return (
    <p className="text-xs text-navy/70">
      Changed since you emailed it on {fmtCalendarDate(tenantDateOf(at, zone))}.{" "}
      {mayEmail && (status === "DRAFT" || canEmailAgain(status)) && (
        <Link href={`/invoices/${id}`} className="font-medium text-brand-500 hover:underline">
          Email it again
        </Link>
      )}
    </p>
  );
}
