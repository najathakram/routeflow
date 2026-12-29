import { InvoiceNote } from "@/components/InvoiceNote";
import type { Invoice } from "@/lib/api/invoices";

/** The end of the invoice: the notes the customer reads, then, for staff, their private one (W-3530). */
export function InvoiceNotes({ invoice, staff }: { invoice: Invoice; staff: boolean }) {
  return (
    <>
      {invoice.notes && (
        <div className="mt-6 border-t border-surface-border pt-4">
          <p className="eyebrow-label mb-1.5">{staff ? "Customer notes" : "Notes"}</p>
          <p className="text-sm text-navy/70 whitespace-pre-line">{invoice.notes}</p>
        </div>
      )}
      {staff && (
        <div className="mt-6 border-t border-surface-border pt-4 print:hidden">
          <p className="eyebrow-label mb-1.5">Private note</p>
          <InvoiceNote key={invoice.id} invoiceId={invoice.id} note={invoice.staffNote} />
        </div>
      )}
    </>
  );
}
