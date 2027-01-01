"use client";

import * as React from "react";
import { AlertTriangle } from "lucide-react";
import { Button, Modal } from "@routeflow/ui/web";
import { WriteButton } from "@/lib/read-only-gate";
import { fmt } from "@/lib/formatting";
import { usePaymentVoidImpact } from "@/lib/api/invoices";
import { roundMoney } from "@routeflow/pricing";
import {
  writtenOffDoorCopy,
  writtenOffGrowConfirmCopy,
} from "@routeflow/types/payment-refusal-copy";
import { paidBackCreditCopy } from "@routeflow/types/payment-void-reason-copy";

/**
 * Mark check bounced (NSF). W-1797 (owner box 1): on a WRITTEN_OFF invoice the same dialog stays, and its description is
 * the confirm line (the amount joins the write-off); the page then sends the request with `ackWriteOffGrow: true`.
 */
export function MarkBouncedModal({
  isOpen,
  onClose,
  onConfirm,
  amount,
  isPending,
  writtenOffInvoiceNumber,
  invoiceId,
  paymentId,
  feeOnOwnInvoice,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (nsfFeeAmount: number) => void;
  amount: number;
  isPending: boolean;
  /** Set when the invoice is WRITTEN_OFF: the description becomes the confirm line. */
  writtenOffInvoiceNumber?: string;
  invoiceId: string;
  paymentId?: string;
  /** W-3415: the invoice bills paid-out credit, so the fee is billed on its own invoice. */
  feeOnOwnInvoice?: boolean;
}) {
  // W-3415: what the bounce bills again. Only words: a bounce never waits for this read, and works when it fails.
  const impact = usePaymentVoidImpact(invoiceId, isOpen ? paymentId : undefined).data;
  const [fee, setFee] = React.useState("");

  React.useEffect(() => {
    if (isOpen) setFee("");
  }, [isOpen]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const parsed = parseFloat(fee);
    onConfirm(writtenOffInvoiceNumber || !fee || isNaN(parsed) || parsed < 0 ? 0 : parsed);
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Mark Check as Bounced?"
      description={
        writtenOffInvoiceNumber
          ? writtenOffGrowConfirmCopy(writtenOffInvoiceNumber, roundMoney(amount))
          : `This check for ${fmt(amount)} will be voided (NSF) and the invoice balance will re-open.`
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <WriteButton variant="danger" type="submit" form="mark-bounced-form" loading={isPending}>
            Mark Bounced
          </WriteButton>
        </>
      }
    >
      <form id="mark-bounced-form" onSubmit={handleSubmit} className="space-y-3">
        <div className="flex items-start gap-2 rounded-lg bg-danger/5 p-3">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
          <p className="text-sm text-danger">
            This payment will be voided and no longer counts toward the paid amount. This action
            cannot be undone.
          </p>
        </div>
        {impact?.paidOut ? (
          <p className="text-sm text-navy">
            {paidBackCreditCopy(fmt(impact.paidOut), impact.paidOutBillable)}
          </p>
        ) : null}
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            NSF Fee ($, optional)
          </label>
          <input
            type="number"
            step="0.01"
            min="0"
            placeholder="0.00"
            value={writtenOffInvoiceNumber ? "" : fee}
            disabled={!!writtenOffInvoiceNumber}
            onChange={(e) => setFee(e.target.value)}
            className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
          />
          <p className="mt-1 text-xs text-navy/70">
            {writtenOffInvoiceNumber
              ? writtenOffDoorCopy("bounce-fee", writtenOffInvoiceNumber)
              : feeOnOwnInvoice
                ? "The fee goes on its own invoice."
                : "Adds a non-taxable fee line to the invoice for the returned-check charge."}
          </p>
        </div>
      </form>
    </Modal>
  );
}
