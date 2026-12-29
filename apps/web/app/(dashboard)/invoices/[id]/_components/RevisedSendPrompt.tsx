"use client";

import * as React from "react";
import { Button } from "@routeflow/ui/web";
import { SendInvoiceDialog } from "@/components/invoices/SendInvoiceDialog";
import { ccShownFor } from "@/components/invoices/InvoiceCcLine";

/**
 * IF-2.13: offered after an issued edit when the invoice changed since it was emailed. Never sends by itself.
 * IF-8b (R-1766, R-2042): the email carries the business's CC list, so this send goes the way every other invoice send
 * does: with a CC list it asks first and shows who is copied (each can be dropped for this send); while the list is
 * still being read, or when the read failed, the button waits (a failed read offers Try again).
 */
export function RevisedSendPrompt({
  show,
  sending,
  onSend,
  onNotNow,
  ccRecipients,
  to,
  ccPending,
  ccFailed,
  onCcRetry,
}: {
  show: boolean;
  sending: boolean;
  onSend: (ccRemove?: string[]) => void;
  onNotNow: () => void;
  /** The business CC list as read; the customer's own address is never shown as a CC. */
  ccRecipients?: readonly string[];
  /** The customer's address this send goes to. */
  to?: string | null;
  ccPending?: boolean;
  ccFailed?: boolean;
  onCcRetry?: () => void;
}) {
  const [asking, setAsking] = React.useState<typeof onSend | null>(null); // W-3455: the send as the dialog opened
  if (!show) return null;
  const cc = ccShownFor(ccRecipients, to);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm">
      <span>Saved. The customer still has the earlier version.</span>
      {ccFailed && (
        <span className="inline-flex items-center gap-2 text-xs text-navy/70" role="alert">
          Couldn&apos;t check who is copied on invoices.
          <Button size="sm" variant="secondary" onClick={() => onCcRetry?.()}>
            Try again
          </Button>
        </span>
      )}
      <Button size="sm" variant="secondary" onClick={onNotNow}>
        Not now
      </Button>
      <Button
        size="sm"
        onClick={() => (cc.length > 0 ? setAsking(() => onSend) : onSend())}
        loading={sending}
        disabled={sending || ccPending || ccFailed}
      >
        Email updated invoice
      </Button>
      {cc.length > 0 && (
        <SendInvoiceDialog
          open={asking !== null}
          onClose={() => setAsking(null)}
          onSend={(ccRemove) => {
            setAsking(null);
            asking?.(ccRemove);
          }}
          title="Email updated invoice"
          intro={
            to
              ? `The customer still has the earlier version. Email the updated invoice to ${to}.`
              : "The customer still has the earlier version. Email the updated invoice."
          }
          confirmLabel="Email updated invoice"
          recipients={cc}
          loading={sending}
        />
      )}
    </div>
  );
}
