"use client";

// W-1504 PR-8a: the invoice page's Void and Unvoid confirm dialogs, each with the shared reason field. They live here
// (not in the page body) so the page stays under its size ratchet. The reason is required (W-1504 Flip): Confirm stays
// off until one is typed, and the API refuses a blank one at the same door.
import * as React from "react";
import { RotateCcw } from "lucide-react";
import { Button, Modal } from "@routeflow/ui/web";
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
  cancelsSale,
}: ConfirmProps & {
  /** W-2860: the server says this void cancels the sale (`voidCancelsSale`). */
  cancelsSale?: boolean;
}) {
  const [reason, setReason] = useReasonText(isOpen);
  // F3/F4: a void is a write: a WriteButton, disabled up front (with the shared line) while read-only.
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Void invoice?"
      description={`Invoice ${invoiceNumber} will be marked as void. This action cannot be undone.`}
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
        {cancelsSale ? " The sale is cancelled too, and the goods go back in stock." : null}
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
  sale,
}: ConfirmProps & {
  /** W-2697: the void cancelled a sale, so Unvoid brings the whole sale back. */
  sale?: boolean;
}) {
  const [reason, setReason] = useReasonText(isOpen);
  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Unvoid invoice?"
      description={
        sale
          ? `Invoice ${invoiceNumber} will come back with its sale.`
          : `Invoice ${invoiceNumber} will be moved back to Draft status.`
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <WriteButton
            variant="primary"
            onClick={() => onConfirm(reason.trim())}
            loading={isPending}
            disabled={!reason.trim()}
          >
            <RotateCcw className="mr-1.5 h-4 w-4" />
            Unvoid
          </WriteButton>
        </>
      }
    >
      <p className="mb-3 text-sm text-navy/70">
        {sale
          ? "This brings back the sale. Items that came back leave your stock again, and what the customer paid goes back on the invoice."
          : "Are you sure you want to unvoid this invoice? It will return to Draft status and can be edited and re-sent."}
      </p>
      <ReasonField
        question="Why are you unvoiding this invoice?"
        value={reason}
        onChange={setReason}
        disabled={isPending}
        required
      />
    </Modal>
  );
}
