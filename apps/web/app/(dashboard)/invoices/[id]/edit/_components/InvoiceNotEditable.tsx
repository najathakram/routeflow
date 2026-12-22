import { Button } from "@routeflow/ui/web";
import type { InvoiceEditBlockReason } from "@routeflow/types";
import { invoiceLockedCopy } from "@/lib/invoice-edit-refusal-copy";
import { useInvoiceFirstBusiness } from "@/lib/invoice-first-business";
import { useDeniedGroups } from "@/lib/api/my-permissions";

/**
 * W-1722: what the edit page says for an invoice that is not a draft and has no edit to offer. When the server sent a
 * reason (an issued-edit tenant) the sentence is that reason's fixed copy, e.g. the credit lock a memo just made;
 * otherwise the plain draft-only line. No reason map lives here.
 */
export function InvoiceNotEditable({
  invoiceId,
  reason,
  orderId,
}: {
  invoiceId: string;
  reason?: InvoiceEditBlockReason | null;
  orderId?: string | null;
}) {
  // The invoice page's own rule for its order link, plus the person's ORDERS permission.
  const invoiceFirst = useInvoiceFirstBusiness();
  const mayOpen = !useDeniedGroups().includes("ORDERS") && !invoiceFirst;
  return (
    <div className="flex flex-col items-center gap-4 p-12 text-center">
      <p className="text-base font-medium text-navy">
        {reason ? invoiceLockedCopy(reason) : "Only draft invoices can be edited."}
      </p>
      <Button variant="secondary" href={`/invoices/${invoiceId}`}>
        Back to invoice
      </Button>
      {reason === "ORDER_LINKED" && orderId && mayOpen && (
        <Button variant="secondary" href={`/orders/${orderId}`}>
          Open order
        </Button>
      )}
    </div>
  );
}
