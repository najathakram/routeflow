"use client";

import { Download, Printer } from "lucide-react";
import { Button, Modal } from "@routeflow/ui/web";
import type { sendFailedCopy } from "@/lib/invoice-send-refusal";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";

// ─── Send-blocked recovery modal (no email on file / email send failed) ───────

export function NoEmailModal({
  reason,
  onClose,
  customerName,
  onMarkSent,
  onDownload,
  onPrint,
  isPending,
}: {
  reason: null | { kind: "no-email" } | ReturnType<typeof sendFailedCopy>;
  onClose: () => void;
  customerName: string;
  onMarkSent: () => void;
  onDownload: () => void;
  onPrint: () => void;
  isPending: boolean;
}) {
  const sendFailed = reason?.kind === "send-failed";
  const alreadySent = reason?.kind === "send-failed" && reason.alreadySent;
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
          : `${customerName} has no email address saved. You can download or print the invoice to send it manually, or mark it as sent to update its status.`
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
              Mark as Sent
            </Button>
          )}
        </>
      }
    >
      {!alreadySent && (
        <p className="text-sm text-navy/70">
          {sendFailed
            ? "Marking as sent only updates the invoice status — no email goes out."
            : "Add an email address to this customer's profile to send invoices by email in the future."}
        </p>
      )}
    </Modal>
  );
}
