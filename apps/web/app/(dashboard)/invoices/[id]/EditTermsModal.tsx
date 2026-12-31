"use client";

import * as React from "react";
import { Button, Modal } from "@routeflow/ui/web";
import { API_ERROR_CODES } from "@routeflow/types";
import type { Invoice } from "@/lib/api/invoices";
import { fmtCalendarDate } from "@/lib/formatting";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { useKeepTyped } from "@/lib/hooks/useKeepTyped";
import { getDaysForTerms, addDaysIso } from "@/lib/invoice-terms";
import { PaymentTermsSelect } from "@/components/PaymentTermsSelect";

// ─── Edit terms modal (WP3 PATCH /invoices/:id/terms) ─────────────────────────
export interface EditTermsFields {
  dueDate?: string;
  paymentTermsLabel?: string;
  referenceNumber?: string;
  subject?: string;
}

export function EditTermsModal({
  isOpen,
  onClose,
  onConfirm,
  invoice,
  isPending,
  canChangeTerms,
}: {
  isOpen: boolean;
  onClose: () => void;
  onConfirm: (fields: EditTermsFields) => void;
  invoice: Invoice;
  isPending: boolean;
  /** W-1487 item 22: may this caller change the due date and payment terms (an admin, or any editor on a DRAFT)? */
  canChangeTerms?: boolean;
}) {
  const storedDueDate = invoice.dueDate ? invoice.dueDate.slice(0, 10) : "";
  const storedLabel = invoice.paymentTermsLabel ?? "";
  const [form, change] = useKeepTyped(isOpen, {
    dueDate: storedDueDate,
    paymentTermsLabel: storedLabel,
    referenceNumber: invoice.referenceNumber ?? "",
    subject: invoice.subject ?? "",
  });
  const { referenceNumber, subject } = form;
  // The date a term gives from the ISSUE date (the anchor the server itself uses); null when either is missing.
  const dueFor = (label: string) => {
    const days = getDaysForTerms(label);
    return days != null && invoice.issueDate
      ? addDaysIso(String(invoice.issueDate).slice(0, 10), days)
      : null;
  };
  // A picked term and its date are one choice: `form.dueDate` then holds the TERM, so the date follows the issue date.
  // Someone who may not change the terms sees the stored ones; what was typed stays underneath.
  const termsHeld = canChangeTerms === false;
  const picked = getDaysForTerms(form.dueDate) != null;
  const dueDate = termsHeld
    ? storedDueDate
    : picked
      ? (dueFor(form.dueDate) ?? storedDueDate)
      : form.dueDate;
  const paymentTermsLabel = termsHeld
    ? storedLabel
    : picked
      ? form.dueDate
      : form.paymentTermsLabel;
  // R-345d N5: a custom days box showing an error holds Save (the create and edit forms do the same).
  const [termsInvalid, setTermsInvalid] = React.useState(false);

  // W-1487 item 22: the due date and terms are sent only when they changed, and only by a caller who may change them
  // (the API refuses the others with 403). An unchanged stored label is never re-sent, so it is never re-validated.
  // A changed term goes with the date on screen, or the server would work out its own.
  const termChanged = paymentTermsLabel !== storedLabel;
  const sendDueDate =
    dueDate !== storedDueDate || (termChanged && getDaysForTerms(paymentTermsLabel) != null);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (termsInvalid) return;
    onConfirm({
      // dueDate stays undefined-when-empty: the DTO takes an ISO date and this
      // modal never clears a due date.
      ...(dueDate && sendDueDate ? { dueDate } : {}),
      // The text fields are sent even when empty: "" is how this modal CLEARS a stale
      // label / reference / subject (the server maps it to null). Collapsing them to
      // undefined would make the server treat a deliberately blanked field as "leave
      // unchanged" and the old value would reappear on the next refetch.
      ...(termChanged ? { paymentTermsLabel } : {}),
      referenceNumber: referenceNumber.trim(),
      subject: subject.trim(),
    });
  }

  const inputCls =
    "h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500";

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title="Edit terms"
      description={`Correct the due date, payment terms, reference, or subject on invoice ${invoice.invoiceNumber}. Line items, discounts, and payments are untouched.`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isPending}>
            Cancel
          </Button>
          <Button type="submit" form="edit-terms-form" loading={isPending} disabled={termsInvalid}>
            Save
          </Button>
        </>
      }
    >
      <form id="edit-terms-form" onSubmit={handleSubmit} className="space-y-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy/80">Due Date</label>
            <input
              type="date"
              aria-label="Due date"
              disabled={termsHeld}
              value={dueDate}
              onChange={(e) => change({ dueDate: e.target.value })}
              className={inputCls}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy/80">Terms</label>
            <PaymentTermsSelect
              key={String(termsHeld)} // a half-typed custom term must not hold Save behind a grey field
              aria-label="Payment terms"
              disabled={termsHeld}
              value={paymentTermsLabel}
              emptyLabel="Select terms…"
              onInvalidChange={setTermsInvalid}
              onChange={(label) => {
                // The client-reported bug: changing the term used to leave the old due date in place, persisting
                // "Net 60" over Net-30 arithmetic. A known term brings its date; "Select terms…" leaves the date
                // alone for a manual correction. Set back to exactly what is stored, it is no choice any more.
                const due = dueFor(label);
                const setBack = label === storedLabel && due === storedDueDate;
                change({
                  paymentTermsLabel: label,
                  dueDate: due === null ? dueDate : setBack ? due : label,
                });
              }}
              className={inputCls}
            />
          </div>
        </div>
        {/* Only promise the recalculation when there IS an issue date to anchor
            it — the onChange above is a no-op without one, so the copy would
            otherwise describe behavior the user cannot get. */}
        {termsHeld ? (
          <p className="text-xs text-navy/60">
            Only an admin can change the due date or payment terms.
          </p>
        ) : invoice.issueDate ? (
          <p className="text-xs text-navy/50">
            Picking a term recalculates the due date from the issue date (
            {fmtCalendarDate(invoice.issueDate)}).
          </p>
        ) : null}
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">
            Reference / PO Number
          </label>
          <input
            type="text"
            value={referenceNumber}
            onChange={(e) => change({ referenceNumber: e.target.value })}
            className={inputCls}
          />
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Subject</label>
          <input
            type="text"
            value={subject}
            onChange={(e) => change({ subject: e.target.value })}
            className={inputCls}
          />
        </div>
      </form>
    </Modal>
  );
}

/**
 * W-1487 item 22: the description of a failed terms save. The 403 for a non-admin is fixed copy; anything else goes
 * through `genericToastCopy` (B986: never the server's raw sentence), with this action's own refusal as the fallback.
 */
export function editTermsErrorCopy(err: unknown): string {
  const code = (err as { response?: { data?: { code?: unknown } } })?.response?.data?.code;
  if (code === API_ERROR_CODES.INVOICE_TERMS_ADMIN_ONLY)
    return "Only an admin can change the payment terms of an issued invoice.";
  return genericToastCopy(err, "Couldn't save the terms. Refresh and try again.");
}
