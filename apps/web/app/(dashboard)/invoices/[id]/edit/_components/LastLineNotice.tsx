"use client";

import * as React from "react";
import { isNsfLine } from "@routeflow/pricing";
import { isPostDeliveryOrderStatus, type VoidInvoiceResult } from "@routeflow/types";
import { Button, useToast } from "@routeflow/ui/web";
import { useReadOnlyGate, WriteButton } from "@/lib/read-only-gate";
import { useVoidInvoice, type Invoice } from "@/lib/api/invoices";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { voidFailureToast } from "@/lib/invoice-void-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { useRouter } from "next/navigation";
import { VoidConfirmModal, voidedToast } from "../../_components/VoidReasonModals";
import { useInvoiceFirstBusiness } from "@/lib/invoice-first-business";
import { GiveCreditAction } from "../../GiveCreditAction";
import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";
import { useVoidSaleMenu } from "../../VoidSaleDialog";
import { EditOnOrderLink, useTakenOnOrder } from "../../_components/EditOnOrder";

/**
 * W-2583: a sent sale can't be saved with no lines. ONE home for that message and its way out (M3+W3 replaces it):
 * unpaid and voidable = the existing Void sale, otherwise the existing credit memo.
 */
export function LastLineNotice({ invoice, onDone }: { invoice: Invoice; onDone: () => void }) {
  const { readOnly } = useReadOnlyGate();
  const voidSale = useVoidSaleMenu(invoice, useInvoiceFirstBusiness(), onDone);
  const { limited } = useStaffAccess();
  const voidItem = Number(invoice.paidAmount ?? 0) > 0 ? undefined : voidSale.items[0];
  if (limited)
    return (
      <p
        role="status"
        className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy"
      >
        {STAFF_ACCESS_COPY.lastLine}
      </p>
    );
  return (
    <div
      role="status"
      className="scroll-mb-14 space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy [&_:is(a,button)]:scroll-mb-14"
    >
      <p>
        {voidItem
          ? `Everything came back? Void this sale instead.${invoice.items?.some((i) => isNsfLine(i)) ? " This also cancels the returned-check fee." : ""}`
          : "Everything came back? Give a credit memo instead."}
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
      {!isPostDeliveryOrderStatus(invoice.order?.status) && (
        <p>
          <EditOnOrderLink invoice={invoice} />
        </p>
      )}
      {voidSale.dialog}
    </div>
  );
}

// Off screen on a phone otherwise; one stable ref, so it takes focus once per showing.
const focusOnMount = (el: HTMLElement | null) => el?.focus();

/**
 * W-2593: the last line taken off the draft of an undelivered order. The order keeps its last line while the invoice is
 * live, so the void comes first. The button only for who may void (the route is FINANCE's).
 */
export function EmptyDraftNotice({ invoice, onDone }: { invoice: Invoice; onDone: () => void }) {
  const [open, setOpen] = React.useState(false);
  const { limited } = useStaffAccess();
  const orderWay = useTakenOnOrder(invoice);
  const mayVoid = !useDeniedGroups().includes("FINANCE") && !limited;
  const voidInvoice = useVoidInvoice({ localErrorToast: true });
  const { toast } = useToast();
  const router = useRouter();
  const [only, them] =
    (invoice.items ?? []).filter((i) => i.orderItemId).length > 1
      ? ["These are the only products", "them"]
      : ["This is the only product", "it"];
  return (
    <div
      role="status"
      ref={focusOnMount}
      tabIndex={-1}
      className="scroll-mb-14 space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-navy [&_:is(a,button)]:scroll-mb-14"
    >
      <p>
        {limited
          ? STAFF_ACCESS_COPY.lastLine
          : `${only} on this invoice. ${
              invoice.voidCancelsSale
                ? "To cancel the sale, void this invoice: the goods go back in stock."
                : orderWay
                  ? `Take ${them} off on the order.`
                  : `Void this invoice, then take ${them} off on the order.`
            }`}
      </p>
      <EditOnOrderLink invoice={invoice} />
      {mayVoid && (
        <WriteButton size="sm" variant="secondary" onClick={() => setOpen(true)}>
          Void invoice
        </WriteButton>
      )}
      <VoidConfirmModal
        isOpen={open}
        onClose={() => setOpen(false)}
        onConfirm={(reason) =>
          voidInvoice.mutate(
            { id: invoice.id, reason },
            {
              onSuccess: (saved: Invoice & VoidInvoiceResult) => {
                setOpen(false);
                toast(
                  voidedToast(
                    invoice.invoiceNumber,
                    invoice.voidCancelsSale && saved?.saleNotCancelled,
                  ),
                );
                onDone();
              },
              onError: (err: unknown) =>
                ownedErrorToast(toast, err, () =>
                  voidFailureToast(err, (href) => router.push(href)),
                ),
            },
          )
        }
        invoiceNumber={invoice.invoiceNumber}
        isPending={voidInvoice.isPending}
        sale={invoice}
      />
    </div>
  );
}
