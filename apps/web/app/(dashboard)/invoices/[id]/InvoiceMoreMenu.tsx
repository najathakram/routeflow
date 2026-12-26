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
import { alreadyReturned, useSaleReturns } from "./InvoiceReturns";
import { OrdersMoreMenu } from "../../orders/_components/OrdersMoreMenu";
import { RecordReturnAction } from "../../returns/_components/RecordReturnAction";

export { InvoiceReturns } from "./InvoiceReturns";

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
  // said as it stood when the form opened, so the saved screen does not count itself
  const [past, setPast] = React.useState("");
  const returns = useSaleReturns(invoice.orderId);
  const box = React.useRef<HTMLSpanElement>(null);
  const qc = useQueryClient();
  const { orderId, customer } = invoice;
  const offered =
    allowed && hasReturns && !!orderId && !!customer && invoiceTakesCredit(invoice.status);
  const record = {
    label: "Record return",
    onSelect: afterMenuCloses(() => {
      setPast(alreadyReturned(returns));
      setOpen(true);
    }),
    disabled: readOnly,
    hint: readOnly ? (line ?? undefined) : undefined,
  };
  // above the destructive entries (Void, Write off), after the everyday ones
  const danger = items.findIndex((i) => i.danger);
  const at = danger < 0 ? items.length : danger;
  return (
    <>
      <span ref={box} className="contents">
        <OrdersMoreMenu
          {...menu}
          items={offered ? [...items.slice(0, at), record, ...items.slice(at)] : items}
        />
      </span>
      {offered && (
        <RecordReturnAction
          customerId={customer.id}
          customerName={customer.businessName}
          orderId={orderId}
          allowRefund
          open={open}
          onOpenChange={setOpen}
          // the menu entry that opened the form is gone: focus goes back to the menu's button
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            box.current?.querySelector("button")?.focus();
          }}
          note={`This form shows the whole sale, not only this invoice.${past}`}
          // a refund or store credit chosen after the save changes money again
          onRecorded={() => {
            invalidateInvoiceMoney(qc);
            qc.invalidateQueries({ queryKey: ["returns"] }); // the card: a refund is its own call
          }}
        />
      )}
    </>
  );
}
