"use client";

import * as React from "react";
import { Button, Modal } from "@routeflow/ui/web";
import { API_ERROR_CODES } from "@routeflow/types";
import type { Invoice } from "@/lib/api/invoices";
import { fmtCalendarDate } from "@/lib/formatting";
import { genericToastCopy } from "@/lib/generic-toast-copy";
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
  const [dueDate, setDueDate] = React.useState("");
  const [paymentTermsLabel, setPaymentTermsLabel] = React.useState("");
  const [referenceNumber, setReferenceNumber] = React.useState("");
  const [subject, setSubject] = React.useState("");
  // R-345d N5: a custom days box showing an error holds Save (the create and edit forms do the same).
  const [termsInvalid, setTermsInvalid] = React.useState(false);

  React.useEffect(() => {
    if (!isOpen) return;
    setDueDate(invoice.dueDate ? invoice.dueDate.slice(0, 10) : "");
    setPaymentTermsLabel(invoice.paymentTermsLabel ?? "");
    setReferenceNumber(invoice.referenceNumber ?? "");
    setSubject(invoice.subject ?? "");
  }, [isOpen, invoice]);

  // W-1487 item 22: the due date and terms are sent only when they changed, and only by a caller who may change them
  // (the API refuses the others with 403). An unchanged stored label is never re-sent, so it is never re-validated.
  const termsHeld = canChangeTerms === false;
  const storedDueDate = invoice.dueDate ? invoice.dueDate.slice(0, 10) : "";
  const storedLabel = invoice.paymentTermsLabel ?? "";

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (termsInvalid) return;
    onConfirm({
      // dueDate stays undefined-when-empty: the DTO takes an ISO date and this
      // modal never clears a due date.
      ...(!termsHeld && dueDate && dueDate !== storedDueDate ? { dueDate } : {}),
      // The text fields are sent even when empty: "" is how this modal CLEARS a stale
      // label / reference / subject (the server maps it to null). Collapsing them to
      // undefined would make the server treat a deliberately blanked field as "leave
      // unchanged" and the old value would reappear on the next refetch.
      ...(!termsHeld && paymentTermsLabel !== storedLabel ? { paymentTermsLabel } : {}),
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
              onChange={(e) => setDueDate(e.target.value)}
              className={inputCls}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy/80">Terms</label>
            <PaymentTermsSelect
              aria-label="Payment terms"
              disabled={termsHeld}
              value={paymentTermsLabel}
              emptyLabel="Select terms…"
              onInvalidChange={setTermsInvalid}
              onChange={(label) => {
                setPaymentTermsLabel(label);
                // The client-reported bug: changing the term used to leave the old due
                // date in place, persisting "Net 60" over Net-30 arithmetic. A known term
                // recomputes from the ISSUE date (the anchor the server itself uses);
                // picking "Select terms…" leaves the date alone for a manual correction.
                const days = getDaysForTerms(label);
                if (days != null && invoice.issueDate) {
                  setDueDate(addDaysIso(String(invoice.issueDate).slice(0, 10), days));
                }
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
            You can&apos;t change the due date or payment terms. Ask an admin to switch it on for
            you.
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
            onChange={(e) => setReferenceNumber(e.target.value)}
            className={inputCls}
          />
        </div>
        <div>
          <label className="mb-1.5 block text-sm font-medium text-navy/80">Subject</label>
          <input
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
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
