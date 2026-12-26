"use client";

import * as React from "react";
import { RotateCcw } from "lucide-react";
import { useHasAddon } from "@/lib/api/tobacco";
import { ORDERS_INLINE_RETURNS_ADDON } from "@/lib/api/addons";
import type { Invoice } from "@/lib/api/invoices";
import { WriteButton } from "@/lib/read-only-gate";
import { invoiceTakesCredit } from "../../credit-notes/_components/memo-invoice-status";
import { useReturnsAllowed } from "../../customers/[id]/_components/CustomerReturnsTab";
import { RecordReturnAction } from "../../returns/_components/RecordReturnAction";
import { GiveCreditAction } from "./GiveCreditAction";

/**
 * W-3140: what the invoice page offers when goods or money go back: "Give credit", and "Record return" (the order page's
 * own form, this invoice's sale set). Both are writes, so both are disabled while the workspace is read-only.
 */
export function InvoiceCreditActions({
  invoice,
  readOnly,
}: {
  invoice: Invoice;
  readOnly: boolean;
}) {
  return (
    // 44 px on a phone for both; their forms are portaled, so only the two buttons are direct children.
    <div className="contents max-md:[&>button]:min-h-11">
      <GiveCreditAction invoice={invoice} readOnly={readOnly} />
      {invoice.orderId && invoice.customer && invoiceTakesCredit(invoice.status) && (
        <InvoiceReturn orderId={invoice.orderId} customer={invoice.customer} readOnly={readOnly} />
      )}
    </div>
  );
}

function InvoiceReturn({
  orderId,
  customer,
  readOnly,
}: {
  orderId: string;
  customer: NonNullable<Invoice["customer"]>;
  readOnly: boolean;
}) {
  const allowed = useReturnsAllowed();
  const hasReturns = useHasAddon(ORDERS_INLINE_RETURNS_ADDON);
  const [open, setOpen] = React.useState(false);
  if (!allowed || !hasReturns) return null;
  return (
    <>
      <WriteButton
        size="sm"
        variant="secondary"
        leftIcon={<RotateCcw className="h-3.5 w-3.5" />}
        disabled={readOnly}
        onClick={() => setOpen(true)}
      >
        Record return
      </WriteButton>
      <RecordReturnAction
        customerId={customer.id}
        customerName={customer.businessName}
        orderId={orderId}
        allowRefund
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}
