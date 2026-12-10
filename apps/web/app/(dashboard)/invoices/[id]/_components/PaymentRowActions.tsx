import * as React from "react";
import { Pencil, XCircle } from "lucide-react";
import { TAP_TARGET, cn } from "@routeflow/ui/web";
import type { InvoicePayment, InvoiceStatus } from "@/lib/api/invoices";

/** A staff-editable payment row: not a credit note or advance, not void, on an open invoice. */
export function isPaymentEditable(pmt: InvoicePayment, status: InvoiceStatus): boolean {
  const isVoided = pmt.status === "VOID";
  return (
    pmt.method !== "CREDIT_NOTE" &&
    pmt.method !== "ADVANCE" &&
    !isVoided &&
    status !== "VOID" &&
    status !== "WRITTEN_OFF" &&
    status !== "PAID"
  );
}

/** The Edit and Void buttons on a payment row (staff, editable rows only). */
export function PaymentRowActions({
  payment,
  invoiceStatus,
  isStaff,
  onEdit,
  onVoid,
}: {
  payment: InvoicePayment;
  invoiceStatus: InvoiceStatus;
  isStaff: boolean;
  onEdit: (payment: InvoicePayment) => void;
  onVoid: (payment: InvoicePayment) => void;
}) {
  if (!(isStaff && isPaymentEditable(payment, invoiceStatus))) return null;
  return (
    <>
      <button
        onClick={() => onEdit(payment)}
        className={cn(
          TAP_TARGET,
          "touch-reveal rounded p-1 text-navy/30 opacity-0 transition-all group-hover:opacity-100 hover:text-brand-500",
        )}
        title="Edit payment"
      >
        <Pencil className="h-3.5 w-3.5" />
      </button>
      <button
        onClick={() => onVoid(payment)}
        className={cn(
          TAP_TARGET,
          "touch-reveal rounded p-1 text-navy/30 opacity-0 transition-all group-hover:opacity-100 hover:text-danger",
        )}
        title="Void payment"
      >
        <XCircle className="h-3.5 w-3.5" />
      </button>
    </>
  );
}
