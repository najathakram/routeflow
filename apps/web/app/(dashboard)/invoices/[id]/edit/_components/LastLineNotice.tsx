"use client";

import * as React from "react";
import { WriteButton, useReadOnlyGate } from "@/lib/read-only-gate";
import type { Invoice } from "@/lib/api/invoices";
import { CreditMemoForm } from "../../../../credit-notes/_components/CreditMemoForm";
import { useVoidSaleMenu } from "../../VoidSaleDialog";

/**
 * W-2583: a sent sale can't be saved with no lines. ONE home for that message and its way out (M3+W3 replaces it):
 * unpaid and voidable = the existing Void sale dialog, otherwise the existing New credit memo form.
 */
export function LastLineNotice({ invoice, onDone }: { invoice: Invoice; onDone: () => void }) {
  const { readOnly } = useReadOnlyGate();
  const voidSale = useVoidSaleMenu(invoice);
  const [memo, setMemo] = React.useState(false);
  const unpaid = !(Number(invoice.paidAmount ?? 0) > 0) && invoice.status !== "PARTIAL";
  const voidItem = unpaid && invoice.status !== "PAID" ? voidSale.items[0] : undefined;
  const { customer } = invoice;
  return (
    <div
      role="status"
      className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
    >
      <p>
        Everything came back? Give a credit memo instead. Profit will still count the cost of these
        goods.
      </p>
      <WriteButton
        className="mt-2"
        size="sm"
        variant="secondary"
        disabled={readOnly}
        onClick={voidItem ? voidItem.onClick : () => setMemo(true)}
      >
        {voidItem ? "Void sale" : "Give credit memo"}
      </WriteButton>
      {voidSale.dialog}
      {memo && customer && (
        <CreditMemoForm
          open
          onClose={() => setMemo(false)}
          onSuccess={onDone}
          customer={{ id: customer.id, businessName: customer.businessName }}
          invoice={{
            id: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            orderId: invoice.orderId ?? null,
            status: invoice.status,
          }}
        />
      )}
    </div>
  );
}
