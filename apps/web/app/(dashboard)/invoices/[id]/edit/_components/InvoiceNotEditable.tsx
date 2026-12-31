import { Button } from "@routeflow/ui/web";
import type { InvoiceEditBlockReason } from "@routeflow/types";
import { VOID_ORDER_CANCELLED_COPY, invoiceLockedCopy } from "@/lib/invoice-edit-refusal-copy";
import { useInvoiceFirstBusiness } from "@/lib/invoice-first-business";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";
import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";

/**
 * W-1722: what the edit page says for an invoice that is not a draft and has no edit to offer. When the server sent a
 * reason (an issued-edit tenant) the sentence is that reason's fixed copy, e.g. the credit lock a memo just made;
 * otherwise the plain draft-only line. No reason map lives here.
 */
export function InvoiceNotEditable({
  invoiceId,
  reason,
  orderId,
  orderStatus,
}: {
  invoiceId: string;
  reason?: InvoiceEditBlockReason | null;
  orderId?: string | null;
  orderStatus?: string | null;
}) {
  // The invoice page's own rule for its order link, plus the person's ORDERS permission.
  const invoiceFirst = useInvoiceFirstBusiness();
  const { limited } = useStaffAccess(); // W-3599: orders are not in a ready-made access
  const mayOpen = !useDeniedGroups().includes("ORDERS") && !invoiceFirst && !limited;
  const copy = reason
    ? invoiceLockedCopy(reason, orderStatus)
    : "Only draft invoices can be edited.";
  return (
    <div className="flex flex-col items-center gap-4 p-12 text-center">
      <p className="text-base font-medium text-navy">
        {limited && reason === "ORDER_LINKED" ? STAFF_ACCESS_COPY.followsOrder : copy}
      </p>
      <Button variant="secondary" href={`/invoices/${invoiceId}`}>
        Back to invoice
      </Button>
      {reason === "ORDER_LINKED" && orderId && mayOpen && (
        <Button variant="secondary" href={`/orders/${orderId}`}>
          Open order
        </Button>
      )}
      {copy === VOID_ORDER_CANCELLED_COPY && (
        <>
          <WriteButton variant="secondary" href="/invoices/new">
            New invoice
          </WriteButton>
          <ReadOnlyHint />
        </>
      )}
    </div>
  );
}
