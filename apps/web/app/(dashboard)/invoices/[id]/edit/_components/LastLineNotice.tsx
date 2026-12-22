"use client";

import { isNsfLine } from "@routeflow/pricing";
import { Button } from "@routeflow/ui/web";
import { useReadOnlyGate } from "@/lib/read-only-gate";
import type { Invoice } from "@/lib/api/invoices";
import { useInvoiceFirstBusiness } from "@/lib/invoice-first-business";
import { GiveCreditAction } from "../../GiveCreditAction";
import { useVoidSaleMenu } from "../../VoidSaleDialog";

/**
 * W-2583: a sent sale can't be saved with no lines. ONE home for that message and its way out (M3+W3 replaces it):
 * unpaid and voidable = the existing Void sale, otherwise the existing credit memo.
 */
export function LastLineNotice({ invoice, onDone }: { invoice: Invoice; onDone: () => void }) {
  const { readOnly } = useReadOnlyGate();
  const voidSale = useVoidSaleMenu(invoice, useInvoiceFirstBusiness(), onDone);
  const voidItem = Number(invoice.paidAmount ?? 0) > 0 ? undefined : voidSale.items[0];
  return (
    <div
      role="status"
      className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
    >
      <p>
        {voidItem
          ? `Everything came back? Void this sale instead.${invoice.items?.some((i) => isNsfLine(i)) ? " This also cancels the returned-check fee." : ""}`
          : "Everything came back? Give a credit memo instead. Profit will still count the cost of these goods."}
      </p>
      {voidItem ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={voidItem.disabled}
          onClick={voidItem.onClick}
        >
          Void sale
        </Button>
      ) : (
        <GiveCreditAction
          invoice={invoice}
          readOnly={readOnly}
          label="Give credit memo"
          onGiven={onDone}
        />
      )}
      {voidSale.dialog}
    </div>
  );
}
