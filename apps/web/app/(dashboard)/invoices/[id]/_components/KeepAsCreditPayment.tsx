"use client";

import * as React from "react";
import {
  CustomerRecordPaymentModal,
  type PaymentStart,
} from "@/components/CustomerRecordPaymentModal";

/** W-2858: the customer payment form on this one invoice, so the rest of what was received is credit. */
export function KeepAsCreditPayment({
  invoice,
  balanceDue,
  start,
  onClose,
}: {
  invoice: { id: string; customerId: string; customer?: { businessName?: string } | null };
  balanceDue: number;
  start: PaymentStart;
  onClose: () => void;
}) {
  const settled = React.useRef(false);
  return (
    <CustomerRecordPaymentModal
      customerId={invoice.customerId}
      customerName={invoice.customer?.businessName}
      focusInvoiceId={invoice.id}
      invoiceIds={[invoice.id]}
      start={start}
      onClose={onClose}
      onSuccess={(paid) => {
        settled.current = paid >= balanceDue;
      }}
      // Record payment, unless it is gone (or about to go: the invoice was just paid off)
      returnFocus={() => {
        const bar = document.querySelector('[data-testid="invoice-action-bar"]');
        const pay = Array.from(bar?.querySelectorAll("button") ?? []).find(
          (b) => b.textContent?.trim() === "Record payment",
        );
        return (
          (!settled.current && pay) ||
          bar?.querySelector<HTMLElement>('[aria-label="More actions"]') ||
          null
        );
      }}
    />
  );
}
