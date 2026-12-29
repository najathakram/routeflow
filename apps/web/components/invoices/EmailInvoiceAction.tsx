"use client";

import * as React from "react";
import { Send } from "lucide-react";
import { Button } from "@routeflow/ui/web";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { SendInvoiceDialog } from "./SendInvoiceDialog";
import { ccShownFor } from "./InvoiceCcLine";
import {
  invoiceResendCopy,
  type InvoiceSendLock,
  type InvoiceSendState,
} from "@/lib/invoice-send-state";

/**
 * #2088: the invoice's Send / "Email again" action. The server decides the state (`sendState`, an exact content
 * fingerprint compare) and the lock (`sendLocked`, the pre-delivery mirror); this only words them. A first send goes
 * straight out; an invoice emailed before asks first, saying whether it changed since. A locked invoice shows WHY
 * (a disabled action with the reason), not a missing button.
 * IF-8b: when the business copies someone on its invoices (`ccRecipients`), every send asks first and shows who is copied;
 * staff may drop an address for this send only (`onSend` gets them). No CC list = nothing changes.
 */
export function EmailInvoiceAction({
  sendState,
  sendLocked,
  lockedLabel,
  loading,
  disabled,
  draft,
  onSend,
  ccRecipients,
  ccPending,
  ccFailed,
  onCcRetry,
  to,
  primary = true,
  noEmail,
}: {
  sendState?: InvoiceSendState | null;
  sendLocked?: InvoiceSendLock | null;
  /** The locked reason in the business's own words ("Sends after pickup" for a store-only business). */
  lockedLabel: string;
  loading?: boolean;
  /** W-3600: the page's "Issue invoice" is running. */
  disabled?: boolean;
  /** W-3600: emailing a draft also issues it, so the button says so. */
  draft?: boolean;
  onSend: (ccRemove?: string[]) => void;
  /** IF-8b: the business CC list (the api drops the customer's own address too, so `to` is left out here as well). */
  ccRecipients?: readonly string[];
  /** R-1766: the CC line is still being read; the send waits so it never carries a list staff did not see. */
  ccPending?: boolean;
  /** R-1766: the CC read failed; the send stays blocked (it would carry a list staff never saw) until a retry reads it. */
  ccFailed?: boolean;
  onCcRetry?: () => void;
  /** The customer's address this send goes to. */
  to?: string | null;
  /** W-1870 V8: the bar has ONE primary button; the page says when another action leads (a balance is due). */
  primary?: boolean;
  /** W-1870 V8: no email on record: never the primary, and the line says what to do. */
  noEmail?: boolean;
}) {
  const [asking, setAsking] = React.useState<typeof onSend | null>(null); // W-3455: the send as the dialog opened
  const button = React.useRef<HTMLButtonElement>(null);
  const wasLoading = React.useRef(false);
  React.useEffect(() => {
    // W-3600: the button is disabled while it sends, which drops the focus; give it back
    if (wasLoading.current && !loading && document.activeElement === document.body)
      button.current?.focus();
    wasLoading.current = !!loading;
  }, [loading]);
  const copy = invoiceResendCopy(sendState, draft);
  const cc = ccShownFor(ccRecipients, to);
  const asksFirst = Boolean(copy.confirm) || cc.length > 0;

  if (sendLocked) {
    return (
      <span className="inline-flex items-center gap-2">
        <Button
          size="sm"
          variant={primary ? "primary" : "secondary"}
          leftIcon={<Send className="h-3.5 w-3.5" />}
          disabled
          aria-describedby="send-locked-reason"
          title={`${lockedLabel}. Edit the order instead. If the invoice doesn't match the order, choose Update from order.`}
        >
          {copy.action}
        </Button>
        <span id="send-locked-reason" className="text-xs font-medium text-navy/60">
          {lockedLabel}
        </span>
      </span>
    );
  }

  return (
    <>
      <Button
        ref={button}
        size="sm"
        variant={copy.confirm || !primary ? "secondary" : "primary"}
        leftIcon={<Send className="h-3.5 w-3.5" />}
        onClick={() => (asksFirst ? setAsking(() => onSend) : onSend())}
        loading={loading}
        disabled={disabled || ccPending || ccFailed}
      >
        {copy.action}
      </Button>
      {noEmail && (
        <span className="text-xs font-medium text-navy/70">
          No email on file. Add one to this customer to email the invoice.
        </span>
      )}
      {ccFailed && (
        <span className="inline-flex items-center gap-2 text-xs text-navy/70" role="alert">
          Couldn&apos;t check who is copied on invoices.
          <Button size="sm" variant="secondary" onClick={() => onCcRetry?.()}>
            Try again
          </Button>
        </span>
      )}
      {cc.length > 0 && (
        <SendInvoiceDialog
          open={asking !== null}
          onClose={() => setAsking(null)}
          onSend={(ccRemove) => {
            setAsking(null);
            asking?.(ccRemove);
          }}
          title={copy.action}
          intro={copy.confirm ?? (to ? `Email the invoice to ${to}.` : "Email the invoice.")}
          confirmLabel={copy.confirm ? copy.confirmButton : copy.action}
          recipients={cc}
          loading={loading}
        />
      )}
      {copy.confirm && cc.length === 0 && (
        <ConfirmDialog
          open={asking !== null}
          onClose={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            asking?.();
          }}
          title={copy.action}
          description={copy.confirm}
          confirmLabel={copy.confirmButton}
          variant="secondary"
          loading={loading}
        />
      )}
    </>
  );
}
