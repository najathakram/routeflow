"use client";

import * as React from "react";
import { Button, Modal } from "@routeflow/ui/web";
import { PAYMENT_VOID_CLIENT_REASON_VALUES, type PaymentVoidClientReason } from "@routeflow/types";
import {
  PAYMENT_VOID_DEFAULT_REASON,
  PAYMENT_VOID_IMPACT_FAILED_COPY,
  PAYMENT_VOID_MISAPPLIED_UNCLEARED_COPY,
  PAYMENT_VOID_REASON_COPY,
  paidBackCreditCopy,
  paymentVoidReasonIntro,
} from "@routeflow/types/payment-void-reason-copy";
import { usePaymentVoidImpact, type InvoicePayment } from "@/lib/api/invoices";
import { fmt } from "@/lib/formatting";

/**
 * W-1503 H-3w: the staff confirm for voiding a payment. The api's payment DELETE voids (H-3): the row stays on the invoice,
 * struck through, and the balance is recomputed. W-1503 K2w: the dialog reads what the void would undo when it opens; when
 * the payment's receipt kept credit (`impact.reasonRequired`) it also asks why (never arrived, or went on the wrong
 * invoice) and hands the answer to `onConfirm`; any other payment asks nothing and confirms with no reason. Confirm waits
 * for the read, and stays off if the read fails (with a retry), so a void never goes without the answer the server needs.
 */
export function VoidPaymentModal({
  isOpen,
  onClose,
  onConfirm,
  payment,
  invoiceId,
  isPending,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (reason: PaymentVoidClientReason | undefined) => void;
  payment: Pick<InvoicePayment, "id" | "amount" | "method" | "checkStatus" | "status"> | null;
  invoiceId: string;
  isPending: boolean;
}) {
  const [reason, setReason] = React.useState<PaymentVoidClientReason>(PAYMENT_VOID_DEFAULT_REASON);
  React.useEffect(() => {
    if (isOpen) setReason(PAYMENT_VOID_DEFAULT_REASON);
  }, [isOpen]);
  // Read only while open; the hook keeps no cache after close, so a reopened dialog never shows an old answer.
  const read = usePaymentVoidImpact(invoiceId, isOpen ? payment?.id : undefined);
  const impact = read.data;
  const asksWhy = !!impact?.reasonRequired;
  // The server refuses MISAPPLIED on a check that has not cleared (the money may never arrive).
  const misappliedBlocked = payment?.method === "CHECK" && payment.checkStatus !== "CLEARED";
  const failed = read.isError;
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Void payment?"
      description={`Void the payment of ${fmt(Number(payment?.amount ?? 0))} on this invoice?`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={() => onConfirm(asksWhy ? reason : undefined)}
            loading={isPending}
            disabled={read.isFetching || failed}
          >
            Void payment
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">
        {payment?.status && payment.status !== "PAID"
          ? "This payment hasn't counted yet, so the balance due doesn't change. It stays on the invoice, struck through."
          : "The payment stays on the invoice, struck through, and the balance due goes back up. To take the money again, use Record again on the voided row."}
      </p>
      {failed && (
        <div className="mt-4 space-y-2 text-sm text-navy" role="alert">
          <p>{PAYMENT_VOID_IMPACT_FAILED_COPY}</p>
          <Button variant="secondary" onClick={() => void read.refetch()}>
            Try again
          </Button>
        </div>
      )}
      {asksWhy && impact && !read.isFetching && (
        <fieldset className="mt-4 space-y-3 text-sm">
          <legend className="mb-2 text-navy">{paymentVoidReasonIntro(fmt(impact.credit))}</legend>
          {PAYMENT_VOID_CLIENT_REASON_VALUES.map((v) => {
            const off = v === "MISAPPLIED" && misappliedBlocked;
            return (
              <label key={v} className={`flex items-start gap-2 ${off ? "opacity-60" : ""}`}>
                <input
                  type="radio"
                  name="void-reason"
                  className="mt-1"
                  checked={reason === v}
                  disabled={off}
                  onChange={() => setReason(v)}
                />
                <span>
                  {PAYMENT_VOID_REASON_COPY[v].label}
                  <span className="block text-xs text-navy/70">
                    {off
                      ? PAYMENT_VOID_MISAPPLIED_UNCLEARED_COPY
                      : PAYMENT_VOID_REASON_COPY[v].hint}
                  </span>
                </span>
              </label>
            );
          })}
          {reason === "STAFF_VOID" && impact.paidOut ? (
            <p className="text-navy">
              {paidBackCreditCopy(fmt(impact.paidOut), impact.paidOutBillable)}
            </p>
          ) : null}
        </fieldset>
      )}
    </Modal>
  );
}
