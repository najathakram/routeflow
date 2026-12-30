"use client";

import * as React from "react";
import type { Invoice } from "@/lib/api/invoices";
import { isPendingMirrorInvoice, mayIssueAgain } from "@/lib/invoice-pending-mirror";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";

/** W-3600: issue without emailing; a draft sale has its own button, a waiting draft can't be issued yet, unless it was before (W-3620). */
export const canIssueDraft = (invoice: Invoice, sale: { issuable: boolean }) =>
  mayIssueAgain(invoice) ||
  (invoice.status === "DRAFT" &&
    !isPendingMirrorInvoice(invoice) &&
    !invoice.sendLocked &&
    !sale.issuable);

export function IssueInvoiceAction({
  secondary,
  ...props
}: {
  /** "Mark delivered" beside it is the main action. */
  secondary: boolean;
  loading: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <>
      <WriteButton size="sm" variant={secondary ? "secondary" : undefined} {...props}>
        Issue invoice
      </WriteButton>
      <ReadOnlyHint />
    </>
  );
}

/** "Issue invoice" leaves the bar once issued; focus goes to its next action, Record payment first. */
export function useFocusAfterIssue(status: string | undefined) {
  const wasDraft = React.useRef(false);
  React.useEffect(() => {
    const draft = status === "DRAFT";
    if (wasDraft.current && !draft && document.activeElement === document.body)
      document
        .querySelector<HTMLElement>('[data-testid="invoice-action-bar"] button:not([disabled])')
        ?.focus();
    wasDraft.current = draft;
  });
}
