"use client";

import * as React from "react";
import { Button, Modal } from "@routeflow/ui/web";
import {
  PAYMENT_VOID_CLIENT_REASON_VALUES,
  type PaymentVoidClientReason,
  type PaymentVoidImpact,
} from "@routeflow/types";
import {
  PAYMENT_VOID_DEFAULT_REASON,
  PAYMENT_VOID_REASON_COPY,
  paymentVoidReasonIntro,
} from "@routeflow/types/payment-void-reason-copy";
import { fmt } from "@/lib/formatting";

/**
 * W-1503 H-3w: the staff confirm for voiding a payment. The api's payment DELETE voids (H-3): the row stays on the invoice,
 * struck through, and the balance is recomputed. W-1503 K2w: when the void read says the payment's receipt kept credit
 * (`impact.reasonRequired`), the dialog also asks why (never arrived, or went on the wrong invoice) and hands the answer
 * to `onConfirm`; any other payment asks nothing and confirms with no reason.
 */
export function VoidPaymentModal({
  isOpen,
  onClose,
  onConfirm,
  amount,
  isPending,
  impact,
  impactLoading,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (reason: PaymentVoidClientReason | undefined) => void;
  amount: number;
  isPending: boolean;
  impact: PaymentVoidImpact | undefined;
  impactLoading: boolean;
}) {
  const [reason, setReason] = React.useState<PaymentVoidClientReason>(PAYMENT_VOID_DEFAULT_REASON);
  React.useEffect(() => {
    if (isOpen) setReason(PAYMENT_VOID_DEFAULT_REASON);
  }, [isOpen]);
  const asksWhy = !!impact?.reasonRequired;
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Void payment?"
      description={`Void the payment of ${fmt(amount)} on this invoice?`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            variant="danger"
            onClick={() => onConfirm(asksWhy ? reason : undefined)}
            loading={isPending}
            disabled={impactLoading}
          >
            Void payment
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/70">
        The payment stays on the invoice, struck through, and the balance due goes back up. To take
        the money again, use Record again on the voided row.
      </p>
      {asksWhy && impact && (
        <fieldset className="mt-4 space-y-3 text-sm">
          <legend className="mb-2 text-navy">{paymentVoidReasonIntro(fmt(impact.credit))}</legend>
          {PAYMENT_VOID_CLIENT_REASON_VALUES.map((v) => (
            <label key={v} className="flex items-start gap-2">
              <input
                type="radio"
                name="void-reason"
                className="mt-1"
                checked={reason === v}
                onChange={() => setReason(v)}
              />
              <span>
                {PAYMENT_VOID_REASON_COPY[v].label}
                <span className="block text-xs text-navy/70">
                  {PAYMENT_VOID_REASON_COPY[v].hint}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
    </Modal>
  );
}
