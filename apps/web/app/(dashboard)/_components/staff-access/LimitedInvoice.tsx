"use client";

import * as React from "react";
import Link from "next/link";
import { Download, Pencil, Printer } from "lucide-react";
import { Button, Card, useToast } from "@routeflow/ui/web";
import { API_ERROR_CODES } from "@routeflow/types";
import { emailedOf } from "@routeflow/types/invoice-send-state";
import { formatInvoiceLineCounts } from "@routeflow/pricing";
import { useCreditLimitGuard } from "@/components/CreditLimitGuardDialog";
import { EmailInvoiceAction } from "@/components/invoices/EmailInvoiceAction";
import { LineNote } from "@/components/LineNote";
import {
  deriveInvoiceVariant,
  useDownloadInvoicePdf,
  useInvoice,
  useSendInvoice,
  useSendInvoiceEmail,
  type Invoice,
} from "@/lib/api/invoices";
import { downloadCsvBlob } from "@/lib/export";
import { fmtCalendarDate, isInternalEmail } from "@/lib/formatting";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { invoiceLineQtyText } from "@/lib/invoice-line-unit";
import { isPendingMirrorInvoice, mayIssueAgain } from "@/lib/invoice-pending-mirror";
import { alreadyEmailedToast } from "@/lib/invoice-email-copy";
import {
  emailedNotRecordedToast,
  isEmailedNotRecorded,
  sendFailedCopy,
} from "@/lib/invoice-send-refusal";
import { canEmailAgain, invoiceSendStateLine, sendsAfterLabel } from "@/lib/invoice-send-state";
import { SEND_STOPPED_TOAST, isInvoiceStale } from "@/lib/invoice-stale";
import { InvoiceStatusText } from "@/lib/invoice-status-display";
import { usePageTitle } from "@/lib/page-title-context";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { STAFF_ACCESS_COPY, useStaffAccess } from "@/lib/staff-access";
import { useTenantToday } from "@/lib/tenant-timezone";
import { useInvoiceTaxSplit } from "@/lib/use-invoice-tax-split";
import { usePrintInvoice } from "@/lib/use-print-invoice";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import { InvoiceAddress } from "../../invoices/[id]/_components/InvoiceAddress";
import { MovedPricesNote } from "../../invoices/[id]/_components/MovedPricesNote";
import { FailedReloadNotice } from "../../invoices/[id]/FailedReloadNotice";
import { InvoiceTotalsSummary } from "../../invoices/[id]/InvoiceTotalsSummary";
import { useIssueDraftSale } from "../../invoices/[id]/IssueDraftSale";
import {
  IssueInvoiceAction,
  canIssueDraft,
  useFocusAfterIssue,
} from "../../invoices/[id]/IssueInvoiceAction";
import { LineTable } from "../LinkedDocPreviewModal";
import { InvoicePayments, useInvoicePaymentForm } from "./InvoicePayments";
import { Facts, RecordState, type FactRow } from "./LimitedRecords";

/** The invoice page of an invoicing access: the document, and only the actions that are his. */
export function LimitedInvoice({ id }: { id: string }) {
  const { setTitle } = usePageTitle();
  const query = useInvoice(id);
  const invoice = query.data;
  React.useEffect(
    () => setTitle(invoice?.invoiceNumber ?? "Invoice", { pageHasH1: !!invoice }),
    [setTitle, invoice],
  );
  if (!invoice) return <RecordState query={query} what="invoice" back="/invoices" />;
  return (
    <div className="space-y-4 p-4 sm:p-6">
      <FailedReloadNotice query={query} />
      <InvoiceBody invoice={invoice} />
    </div>
  );
}

function InvoiceBody({ invoice }: { invoice: Invoice }) {
  const { mayRecordPayments, pricesOpen } = useStaffAccess();
  const payment = useInvoicePaymentForm(invoice);
  const { toast } = useToast();
  const tenantDay = useTenantToday();
  const rw = useRestrictionWarningRetry();
  const credit = useCreditLimitGuard(invoice.customerId);
  const sale = useIssueDraftSale(invoice, { invoiceFirst: true, rw, credit });
  const issue = useSendInvoice({ localErrorToast: true });
  const sendEmail = useSendInvoiceEmail({ localErrorToast: true });
  const sending = React.useRef(false); // a second press before the first settles is dropped
  useFocusAfterIssue(invoice.status);
  const downloadPdf = useDownloadInvoicePdf();
  const printInvoice = usePrintInvoice();
  const taxSplit = useInvoiceTaxSplit(invoice);

  const variant = deriveInvoiceVariant(invoice);
  const isDraft = invoice.status === "DRAFT";
  // a finished invoice, or a draft that isn't his
  const mayEdit = isDraft
    ? !!invoice.editableByMe
    : !!pricesOpen && !!invoice.issuedEditOn && invoice.editAction === "EDIT";
  const asksAdmin = !mayEdit && invoice.status !== "VOID" && invoice.status !== "WRITTEN_OFF";
  const email = invoice.customer?.email;
  const noEmail = !email || isInternalEmail(email);
  const maySend =
    mayIssueAgain(invoice) ||
    (!sale.issuable &&
      ((isDraft && !isPendingMirrorInvoice(invoice)) ||
        canEmailAgain(invoice.status) ||
        !!invoice.sendLocked));
  const canIssue = canIssueDraft(invoice, sale);
  const sendLine = invoiceSendStateLine(invoice.sendState);

  const settles = (title: string) => ({
    onSettled: () => {
      sending.current = false;
    },
    onError: (err: unknown) =>
      ownedErrorToast(toast, err, () => {
        if (isInvoiceStale(err)) return SEND_STOPPED_TOAST;
        if (isEmailedNotRecorded(err)) return emailedNotRecordedToast(err, isDraft);
        const code = (err as { response?: { data?: { code?: string } } }).response?.data?.code;
        return {
          title,
          description:
            code === API_ERROR_CODES.EMAIL_SEND_FAILED
              ? sendFailedCopy(false, !canIssue).description
              : genericToastCopy(err),
          variant: "error",
        };
      }),
  });
  const issueOnly = () => {
    if (sending.current) return;
    sending.current = true;
    issue.mutate(invoice, {
      ...settles("Couldn't issue this invoice"),
      onSuccess: () =>
        toast({
          title: "Invoice issued",
          description: "No email was sent.",
          variant: "success",
        }),
    });
  };

  const send = (ccRemove?: string[]) => {
    if (sending.current) return;
    sending.current = true;
    sendEmail.mutate(
      { shown: invoice, variant, ccRemove },
      {
        ...settles("Couldn't email this invoice"),
        onSuccess: (res) =>
          toast(
            res.alreadyEmailed
              ? alreadyEmailedToast(res.sentTo)
              : {
                  title: "Invoice emailed",
                  description: `Sent to ${res.sentTo}.`,
                  variant: "success",
                },
          ),
      },
    );
  };
  const download = () =>
    downloadPdf.mutate(
      { id: invoice.id, variant },
      {
        onSuccess: ({ blob }) => downloadCsvBlob(`${invoice.invoiceNumber}-${variant}.pdf`, blob),
      },
    );

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-mono text-xl font-semibold tracking-tight text-navy">
            {invoice.invoiceNumber}
          </h1>
          <InvoiceStatusText
            status={invoice.status}
            dueDate={invoice.dueDate}
            tenantDay={tenantDay}
            total={mayRecordPayments ? invoice.total : undefined}
            balanceDue={mayRecordPayments ? invoice.balanceDue : undefined}
            isOverdue={invoice.isOverdue}
            emailed={emailedOf(invoice.sendState)}
          />
          {sendLine && <p className="mt-1 text-xs text-navy/70">{sendLine}</p>}
        </div>
        <div
          data-testid="invoice-action-bar"
          className="flex flex-wrap items-center gap-2 max-sm:[&_button]:min-h-11"
        >
          {sale.button}
          {canIssue && (
            <IssueInvoiceAction
              secondary={sale.issuable}
              loading={issue.isPending}
              disabled={sendEmail.isPending}
              onClick={issueOnly}
            />
          )}
          {payment.button}
          {maySend && noEmail && (
            <p className="text-sm text-navy/70">{STAFF_ACCESS_COPY.noEmail}</p>
          )}
          {maySend && !noEmail && (
            <EmailInvoiceAction
              sendState={invoice.sendState}
              draft={isDraft}
              sendLocked={invoice.sendLocked}
              lockedLabel={sendsAfterLabel(null)}
              loading={sendEmail.isPending}
              disabled={issue.isPending}
              onSend={send}
              to={email}
              primary={!payment.button && !canIssue}
            />
          )}
          {mayEdit && (
            <Button
              size="sm"
              variant="secondary"
              href={`/invoices/${invoice.id}/edit`}
              leftIcon={<Pencil className="h-3.5 w-3.5" />}
            >
              Edit
            </Button>
          )}
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<Printer className="h-3.5 w-3.5" />}
            loading={printInvoice.printing}
            onClick={() => void printInvoice.print(invoice.id, { variant })}
          >
            Print
          </Button>
          <Button
            size="sm"
            variant="secondary"
            leftIcon={<Download className="h-3.5 w-3.5" />}
            loading={downloadPdf.isPending}
            onClick={download}
          >
            PDF
          </Button>
        </div>
      </div>
      {sale.notice}
      {mayEdit && <MovedPricesNote invoice={invoice} />}

      <Card>
        <Facts
          facts={[
            [
              "Bill to",
              <Link
                key="to"
                className="font-medium underline"
                href={`/customers/${invoice.customerId}`}
              >
                {invoice.customer?.businessName ?? "Customer"}
              </Link>,
            ],
            ...(["billTo", "shipTo"] as const).map((kind): FactRow => [
              kind === "billTo" ? "Bill-to address" : "Ship to",
              (invoice[kind] || invoice.addressesEditable) && (
                <InvoiceAddress key={kind} invoice={invoice} kind={kind} />
              ),
            ]),
            ["Invoice date", fmtCalendarDate(invoice.issueDate)],
            ["Due date", invoice.dueDate && fmtCalendarDate(invoice.dueDate)],
            ["Payment terms", invoice.paymentTermsLabel],
            ["Reference", invoice.referenceNumber],
            ["Subject", invoice.subject],
          ]}
        />
        <LineTable
          rows={(invoice.items ?? []).map((item) => ({
            id: item.id,
            label: (
              <>
                {item.description}
                {item.notes && <LineNote note={item.notes} className="text-xs text-navy/60" />}
              </>
            ),
            qtyLabel: invoiceLineQtyText(item),
            unitPrice: Number(item.unitPrice),
            subtotal: Number(item.subtotal),
          }))}
        />
        <div className="mt-4 flex justify-end">
          <div className="max-w-full text-sm">
            <InvoiceTotalsSummary
              subtotal={Number(invoice.subtotal)}
              discount={Number(invoice.discount ?? 0)}
              taxAmount={taxSplit.tax}
              chargeLines={taxSplit.charges}
              shippingFee={Number(invoice.shippingFee ?? 0)}
              amountPaid={0}
              creditApplied={0}
              advanceApplied={0}
              total={Number(invoice.total)}
              paid={mayRecordPayments ? invoice.paidAmount : undefined}
              balanceDue={mayRecordPayments ? invoice.balanceDue : undefined}
              isDraft={isDraft}
              itemCount={formatInvoiceLineCounts(invoice.items ?? [])}
            />
            {!mayRecordPayments && (
              <p className="mt-2 text-navy/70">{STAFF_ACCESS_COPY.paymentsByAdmin}</p>
            )}
            {asksAdmin && (
              <p className="mt-2 text-navy/70">
                {pricesOpen && invoice.editAction === "EDIT_ORDER"
                  ? STAFF_ACCESS_COPY.followsOrder
                  : STAFF_ACCESS_COPY.needChange}
              </p>
            )}
          </div>
        </div>
        <Facts
          facts={[
            ["Notes", invoice.notes],
            ["Terms and conditions", invoice.terms],
          ]}
        />
      </Card>
      {mayRecordPayments && <InvoicePayments payments={invoice.payments} />}
      {payment.dialog}
      {sale.dialog}
      {rw.dialog}
      {credit.dialog}
    </>
  );
}
