"use client";

// W-3625: take a write-off back when the customer pays after all, then go straight on to Record payment.
import * as React from "react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { invoiceTwoFactView } from "@routeflow/types";
import { resolveConfirmedAmounts, roundMoney } from "@routeflow/pricing";
import { ReasonField } from "@/components/audit/ReasonField";
import { useReinstateInvoice, type Invoice } from "@/lib/api/invoices";
import { afterMenuCloses } from "@/lib/after-menu-closes";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { daysPastDue } from "@/lib/days-past-due";
import { fmt } from "@/lib/formatting";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { invoiceTwoFactInput } from "@/lib/invoice-status-display";
import { isOpenInvoiceStatus } from "@/lib/open-invoice-status";
import { WriteButton } from "@/lib/read-only-gate";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { useTenantToday } from "@/lib/tenant-timezone";

const TAKE_BACK = "Take write-off back";

/** The More menu's line, where Write off stands on an open invoice. */
export const takeBackItems = (status: string, disabled: boolean, open: () => void) =>
  status === "WRITTEN_OFF" ? [{ label: TAKE_BACK, onSelect: afterMenuCloses(open), disabled }] : [];

/**
 * The status and debt the invoice comes back with: the server's own rule (`statusFromPayments`), read before the click.
 * Once it is no longer written off, here or in another window, its own status and balance.
 */
export function reopenedView(invoice: Invoice, tenantDay: string | undefined) {
  const paid = resolveConfirmedAmounts(
    { ...invoice, totalPaid: invoice.paidAmount },
    invoice.payments ?? [],
  );
  const open = roundMoney(
    Number(invoice.total) -
      paid.cash -
      paid.creditApplied -
      paid.advanceApplied +
      (invoice.goneCredit ?? 0),
  );
  const reopened = invoice.status !== "WRITTEN_OFF";
  const owed = !reopened
    ? Math.max(0, open)
    : isOpenInvoiceStatus(invoice.status)
      ? Number(invoice.balanceDue ?? Math.max(0, open))
      : 0;
  const isOverdue = !!tenantDay && daysPastDue(tenantDay, invoice.dueDate) > 0;
  const facts = invoiceTwoFactInput({ ...invoice, balanceDue: owed, isOverdue }, tenantDay)!;
  const status = reopened ? invoice.status : open === 0 ? "PAID" : "SENT";
  return { owed, reopened, label: invoiceTwoFactView({ ...facts, status }).label };
}

export function TakeBackWriteOffModal({
  invoice,
  onClose,
  onRecordPayment,
  notice,
}: {
  invoice: Invoice;
  onClose: () => void;
  onRecordPayment: () => void;
  notice: React.ReactNode;
}) {
  const [reason, setReason] = React.useState("");
  const { toast } = useToast();
  const takeBack = useReinstateInvoice((err) =>
    ownedErrorToast(toast, err, () => ({
      title: outcomeUnknown(err) ? "Take-back not confirmed" : "Couldn't take the write-off back",
      description: genericToastCopy(err, "Refresh to see where this invoice stands."),
      variant: "error",
    })),
  );
  const { owed, label, reopened } = reopenedView(invoice, useTenantToday());
  // only a take-back ends a write-off (a void never claims one), so a reopened invoice was taken back, here or elsewhere
  const done = takeBack.isSuccess || reopened;
  const submit = () => takeBack.mutate({ id: invoice.id, reason: reason.trim() });
  return (
    <Modal
      open
      onClose={onClose}
      title={done ? "Write-off taken back" : "Take write-off back?"}
      description={`Invoice ${invoice.invoiceNumber}`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={takeBack.isPending}>
            {done ? "Done" : "Cancel"}
          </Button>
          {!done ? (
            <WriteButton onClick={submit} loading={takeBack.isPending} disabled={!reason.trim()}>
              {TAKE_BACK}
            </WriteButton>
          ) : reopened && owed > 0 ? (
            <WriteButton
              onClick={() => {
                onClose();
                onRecordPayment();
              }}
            >
              Record payment
            </WriteButton>
          ) : null}
        </>
      }
    >
      {notice}
      <p data-testid="take-back-result" className="mb-3 text-sm text-navy">
        {done && !reopened ? (
          // what it is now may differ from what was promised: another window can have gone on from there
          "Its new status shows here once the invoice is read again."
        ) : (
          <>
            {done ? "The status is now" : "The status changes to"} <strong>{label}</strong>.{" "}
            {owed > 0 ? (
              <>
                The customer owes <strong className="money">{fmt(owed)}</strong>
                {done ? "." : " again."}
              </>
            ) : (
              "Nothing is owed on it."
            )}
          </>
        )}
      </p>
      {!done && !!invoice.goneCredit && (
        <p className="mb-3 text-sm text-navy">
          {fmt(invoice.goneCredit)} of it was paid with credit from a payment that never arrived.
          That credit comes off this invoice.
        </p>
      )}
      {!done && !invoice.writtenOffAt && (
        <p className="mb-3 text-sm text-navy">
          {invoice.bookedLoss
            ? `${fmt(invoice.bookedLoss)} of this write-off was counted as a loss here, before tax. Taking it back adds that to your profit today. Any part without a date wasn't counted here.`
            : "This write-off has no date, so no profit report here counted it as a loss. Taking it back won't change your profit."}{" "}
          If your earlier books counted the loss, tell your accountant.
        </p>
      )}
      {!done && (
        <ReasonField
          question="Why are you taking it back?"
          value={reason}
          onChange={setReason}
          disabled={takeBack.isPending}
          required
        />
      )}
    </Modal>
  );
}
