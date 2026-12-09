"use client";

import * as React from "react";
import { Modal, Button } from "@routeflow/ui/web";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";
import { InvoiceCcLine, useCcRemoval } from "./InvoiceCcLine";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";

/**
 * IF-8b: the confirmation before an invoice email goes out when the business copies someone on its invoices. It names who
 * the customer gets it from and who is copied; staff may drop an address for this send only. A business with no CC list
 * never sees it (the send stays one click). `onSend` gets the dropped addresses for the api's `ccRemove`.
 */
export function SendInvoiceDialog({
  open,
  onClose,
  onSend,
  title,
  intro,
  confirmLabel,
  recipients,
  loading,
}: {
  open: boolean;
  onClose: () => void;
  onSend: (ccRemove: string[]) => void;
  title: string;
  /** What the send does, in words (the re-send sentence, or "Email the invoice to a@b.com."). */
  intro: string;
  confirmLabel: string;
  recipients: readonly string[];
  loading?: boolean;
}) {
  const cc = useCcRemoval();
  // W-1870 feel: opens on its first control (not the Close X); Escape / Cancel hand focus back to the opener.
  const focus = useFocusReturn(undefined, { focusFirst: true });
  // Every opening starts from the saved list: what was dropped for the last send is not remembered.
  React.useEffect(() => {
    if (!open) cc.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      className={DIALOG_FIT}
      {...focus}
      footer={
        <>
          <Button
            variant="secondary"
            className={DIALOG_FOOTER_BUTTON}
            onClick={onClose}
            disabled={loading}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            className={DIALOG_FOOTER_BUTTON}
            onClick={() => onSend(cc.removed)}
            loading={loading}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p className="text-sm text-navy/70">{intro}</p>
        <InvoiceCcLine
          recipients={recipients}
          removed={cc.removed}
          onRemove={cc.remove}
          onRestore={cc.restore}
        />
      </div>
    </Modal>
  );
}
