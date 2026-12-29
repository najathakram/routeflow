"use client";

import { Download, Printer } from "lucide-react";
import { Button, Modal } from "@routeflow/ui/web";
import type { sendFailedCopy } from "@/lib/invoice-send-refusal";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";

// ─── Send-blocked recovery modal (no email on file / email send failed) ───────

export type SendBlocked =
  { kind: "no-email"; alreadySent: boolean } | ReturnType<typeof sendFailedCopy>;

export function NoEmailModal({
  reason,
  onClose,
  customerName,
  onMarkSent,
  onDownload,
  onPrint,
  isPending,
}: {
  reason: SendBlocked | null;
  onClose: () => void;
  customerName: string;
  onMarkSent: () => void;
  onDownload: () => void;
  onPrint: () => void;
  isPending: boolean;
}) {
  const sendFailed = reason?.kind === "send-failed";
  const alreadySent = reason?.alreadySent;
  const returnFocus = useFocusReturn(undefined, { focusFirst: true });
  return (
    <Modal
      open={reason !== null}
      onClose={onClose}
      {...returnFocus}
      title={sendFailed ? reason.title : "No email on file"}
      description={
        sendFailed
          ? reason.description
          : `${customerName} has no email address saved. ${
              alreadySent
                ? "You can print or download the invoice instead."
                : "You can issue the invoice without an email, then print or download it."
            }`
      }
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button
            variant="secondary"
            leftIcon={<Printer className="h-4 w-4" />}
            onClick={onPrint}
            disabled={isPending}
          >
            Print
          </Button>
          <Button
            variant="secondary"
            leftIcon={<Download className="h-4 w-4" />}
            onClick={onDownload}
            disabled={isPending}
          >
            Download PDF
          </Button>
          {!alreadySent && (
            <Button variant="primary" onClick={onMarkSent} loading={isPending}>
              Issue invoice
            </Button>
          )}
        </>
      }
    >
      {!(sendFailed && alreadySent) && (
        <p className="text-sm text-navy/70">
          {sendFailed
            ? "Issuing doesn't send an email."
            : "Add an email address to this customer's profile to send invoices by email in the future."}
        </p>
      )}
    </Modal>
  );
}
