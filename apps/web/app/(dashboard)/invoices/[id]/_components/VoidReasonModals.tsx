"use client";

// W-1504 PR-8a: the invoice page's Void and Unvoid confirm dialogs, each with the shared reason field. They live here
// (not in the page body) so the page stays under its size ratchet. Void's reason is required (W-1504 Flip): Confirm
// stays off until one is typed, and the API refuses a blank one at the same door. Unvoid's is optional (W-3626).
import * as React from "react";
import { RotateCcw } from "lucide-react";
import { Button, Modal } from "@routeflow/ui/web";
import type { Invoice } from "@/lib/api/invoices";
import { WriteButton } from "@/lib/read-only-gate";
import { ReasonField, useReasonText } from "@/components/audit/ReasonField";

type ConfirmProps = {
  isOpen: boolean;
  onClose: () => void;
  /** The trimmed reason ("" when none was typed). */
  onConfirm: (reason: string) => void;
  invoiceNumber: string;
  isPending: boolean;
};

/** The message after a void. W-2860: `saleStays` when the box said the sale would be cancelled and the server could not. */
export const voidedToast = (invoiceNumber: string, saleStays: boolean | undefined) =>
  saleStays
    ? {
        title: "Invoice voided",
        description:
          "The sale was not cancelled and its goods are still out. To cancel it, open its order.",
        variant: "warning" as const,
      }
    : {
        title: "Invoice voided",
        description: `Invoice ${invoiceNumber} has been voided.`,
        variant: "info" as const,
      };

export function VoidConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  invoiceNumber,
  isPending,
  sale,
}: ConfirmProps & {
  /** The invoice. W-2860: `voidCancelsSale` is the server saying this void cancels the sale. */
  sale: Pick<Invoice, "voidCancelsSale" | "order">;
}) {
  const [reason, setReason] = useReasonText(isOpen);
  // F3/F4: a void is a write: a WriteButton, disabled up front (with the shared line) while read-only.
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Void invoice?"
      description={`Invoice ${invoiceNumber} will be marked as void.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <WriteButton
            variant="danger"
            onClick={() => onConfirm(reason.trim())}
            loading={isPending}
            disabled={!reason.trim()}
          >
            Void invoice
          </WriteButton>
        </>
      }
    >
      <p className="mb-3 text-sm text-navy/70">
        Voiding this invoice will mark it as cancelled. No further payments can be recorded on it.
        {sale.voidCancelsSale
          ? " The sale is cancelled too, and the goods go back in stock."
          : sale.order?.status === "DELIVERED"
            ? " Voiding the invoice doesn't put the goods back in stock."
            : null}
      </p>
      <ReasonField
        question="Why are you voiding this invoice?"
        value={reason}
        onChange={setReason}
        disabled={isPending}
        required
      />
    </Modal>
  );
}

export function UnvoidConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  invoiceNumber,
  isPending,
  saleWord,
}: ConfirmProps & {
  saleWord?: string | null; // W-3626: what comes back with the invoice ("order" or "sale"), when it was cancelled
}) {
  const [reason, setReason] = useReasonText(isOpen);
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Unvoid invoice?"
      description={`Invoice ${invoiceNumber} will be moved back to Draft status.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => onConfirm(reason.trim())} loading={isPending}>
            <RotateCcw className="mr-1.5 h-4 w-4" />
            Unvoid
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-navy/70">
        Are you sure you want to unvoid this invoice? It will return to Draft status and can be
        edited and re-sent.
        {saleWord ? ` The ${saleWord} comes back too, with the stock it took.` : null} Any money or
        credit that paid it goes back on the invoice when you send it, unless it was used since, the
        customer changed, or you take a payment or lower it first.
      </p>
      <ReasonField
        question="Why are you unvoiding this invoice?"
        value={reason}
        onChange={setReason}
        disabled={isPending}
      />
    </Modal>
  );
}
