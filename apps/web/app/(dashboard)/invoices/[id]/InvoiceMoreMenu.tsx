"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useHasAddon } from "@/lib/api/tobacco";
import { ORDERS_INLINE_RETURNS_ADDON } from "@/lib/api/addons";
import { invalidateInvoiceMoney, type Invoice } from "@/lib/api/invoices";
import { afterMenuCloses } from "@/lib/after-menu-closes";
import { useReadOnlyGate } from "@/lib/read-only-gate";
import { invoiceTakesCredit } from "../../credit-notes/_components/memo-invoice-status";
import { useReturnsAllowed } from "../../customers/[id]/_components/CustomerReturnsTab";
import { OrdersMoreMenu } from "../../orders/_components/OrdersMoreMenu";
import { RecordReturnAction } from "../../returns/_components/RecordReturnAction";

/**
 * W-3140: the invoice's "More actions" menu, with "Record return" (the order page's own form, this invoice's sale set) in
 * the first menu, where a business that works only from invoices finds it. A write, so it is off while read-only.
 */
export function InvoiceMoreMenu({
  invoice,
  items,
  ...menu
}: React.ComponentProps<typeof OrdersMoreMenu> & { invoice: Invoice }) {
  const { readOnly, line } = useReadOnlyGate();
  const allowed = useReturnsAllowed();
  const hasReturns = useHasAddon(ORDERS_INLINE_RETURNS_ADDON);
  const [open, setOpen] = React.useState(false);
  const qc = useQueryClient();
  const { orderId, customer } = invoice;
  const offered =
    allowed && hasReturns && !!orderId && !!customer && invoiceTakesCredit(invoice.status);
  const record = {
    label: "Record return",
    onSelect: afterMenuCloses(() => setOpen(true)),
    disabled: readOnly,
    hint: readOnly ? (line ?? undefined) : undefined,
  };
  // above the destructive entries (Void, Write off), after the everyday ones
  const at = items.findIndex((i) => i.danger);
  return (
    <>
      <OrdersMoreMenu
        {...menu}
        items={offered ? items.toSpliced(at < 0 ? items.length : at, 0, record) : items}
      />
      {offered && (
        <RecordReturnAction
          customerId={customer.id}
          customerName={customer.businessName}
          orderId={orderId}
          allowRefund
          open={open}
          onOpenChange={setOpen}
          note="This form shows the whole sale, not only this invoice."
          // a refund or store credit chosen after the save changes money again
          onRecorded={() => invalidateInvoiceMoney(qc)}
        />
      )}
    </>
  );
}
