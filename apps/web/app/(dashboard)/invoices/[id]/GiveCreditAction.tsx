"use client";

import * as React from "react";
import { Receipt } from "lucide-react";
import { WriteButton } from "@/lib/read-only-gate";
import type { Invoice } from "@/lib/api/invoices";
import { CreditMemoForm, useCreditMemoModes } from "../../credit-notes/_components/CreditMemoForm";
import { invoiceTakesCredit } from "../../credit-notes/_components/memo-invoice-status";

/**
 * B1660 PR-3c: "Give credit" on the invoice. Opens the New credit memo form with this customer and this invoice set.
 * Not offered on a void, draft or written-off invoice (the one status rule) or when neither memo mode is allowed; a write, so
 * it is disabled while the workspace is read-only.
 */
export function GiveCreditAction({ invoice, readOnly }: { invoice: Invoice; readOnly: boolean }) {
  const modes = useCreditMemoModes();
  const [open, setOpen] = React.useState(false);
  const { customer } = invoice;
  if (!customer || !invoiceTakesCredit(invoice.status)) return null;
  if (!modes.products && !modes.amount) return null;
  return (
    <>
      <WriteButton
        size="sm"
        variant="secondary"
        leftIcon={<Receipt className="h-3.5 w-3.5" />}
        disabled={readOnly}
        onClick={() => setOpen(true)}
      >
        Give credit
      </WriteButton>
      <CreditMemoForm
        open={open}
        onClose={() => setOpen(false)}
        onSuccess={() => setOpen(false)}
        customer={{ id: customer.id, businessName: customer.businessName }}
        invoice={{
          id: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          orderId: invoice.orderId ?? null,
          status: invoice.status,
        }}
      />
    </>
  );
}
