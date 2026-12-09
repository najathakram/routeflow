import { Button } from "@routeflow/ui/web";
import type { InvoiceEditBlockReason } from "@routeflow/types";
import { invoiceEditRefusalCopy } from "@/lib/invoice-edit-refusal-copy";

/**
 * W-1722: what the edit page says for an invoice that is not a draft and has no edit to offer. When the server sent a
 * reason (an issued-edit tenant) the sentence is that reason's fixed copy, e.g. the credit lock a memo just made;
 * otherwise the plain draft-only line. No reason map lives here.
 */
export function InvoiceNotEditable({
  invoiceId,
  reason,
}: {
  invoiceId: string;
  reason?: InvoiceEditBlockReason | null;
}) {
  return (
    <div className="flex flex-col items-center gap-4 p-12 text-center">
      <p className="text-base font-medium text-navy">
        {reason ? invoiceEditRefusalCopy(reason) : "Only draft invoices can be edited."}
      </p>
      <Button variant="secondary" href={`/invoices/${invoiceId}`}>
        Back to invoice
      </Button>
    </div>
  );
}
