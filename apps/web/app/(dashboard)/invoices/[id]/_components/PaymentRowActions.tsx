import * as React from "react";
import { Pencil, XCircle } from "lucide-react";
import { TAP_TARGET, cn } from "@routeflow/ui/web";
import type { InvoicePayment, InvoiceStatus } from "@/lib/api/invoices";

/** A staff-editable payment row: not a credit note or advance, not void, on any invoice but a void or written-off one. */
export function isPaymentEditable(pmt: InvoicePayment, status: InvoiceStatus): boolean {
  const isVoided = pmt.status === "VOID";
  return (
    pmt.method !== "CREDIT_NOTE" &&
    pmt.method !== "ADVANCE" &&
    !isVoided &&
    status !== "VOID" &&
    status !== "WRITTEN_OFF"
  );
}

/** The Edit and Void buttons on a payment row (staff, editable rows only). */
export function PaymentRowActions({
  payment,
  invoiceStatus,
  saleInvoice = false,
  isStaff,
  onEdit,
  onVoid,
}: {
  payment: InvoicePayment;
  invoiceStatus: InvoiceStatus;
  saleInvoice?: boolean;
  isStaff: boolean;
  onEdit: (payment: InvoicePayment) => void;
  onVoid: (payment: InvoicePayment) => void;
}) {
  if (!(isStaff && isPaymentEditable(payment, invoiceStatus))) return null;
  // W-3635: no Edit for a payment made online on a Paid invoice, except a sale, where staff enter a provider's refund
  const fixed = invoiceStatus === "PAID" && payment.paidOnline && !saleInvoice;
  return (
    <>
      {!fixed && (
        <button
          onClick={() => onEdit(payment)}
          className={cn(
            TAP_TARGET,
            "rounded p-1 text-navy/70 transition-colors hover:text-brand-500",
          )}
          title="Edit payment"
          aria-label="Edit payment"
        >
          <Pencil className="h-3.5 w-3.5" />
        </button>
      )}
      <button
        onClick={() => onVoid(payment)}
        className={cn(TAP_TARGET, "rounded p-1 text-navy/70 transition-colors hover:text-danger")}
        title="Void payment"
        aria-label="Void payment"
      >
        <XCircle className="h-3.5 w-3.5" />
      </button>
    </>
  );
}
