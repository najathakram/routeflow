"use client";

// W-2627: "Issue invoice" and "Discard draft" on a saved invoice-first draft; W-2860: "Mark delivered" on a sale saved to
// deliver later. Own file so the invoice page takes one hook. The server's `issueSaleOffered` decides; nothing is derived here.
import * as React from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { API_ERROR_CODES, type IssueSaleResult } from "@routeflow/types";
import { formatLineWord, summarizeLineCounts } from "@routeflow/pricing";
import { invalidateInvoiceMoney, useInvoice, useIssueSale, type Invoice } from "@/lib/api/invoices";
import { useDeleteOrder } from "@/lib/api/orders";
import { fmt, isInternalEmail } from "@/lib/formatting";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { orderErrorText } from "@/lib/order-error-text";
import { ReadOnlyHint, WriteButton, useReadOnlyGate } from "@/lib/read-only-gate";
import { ownedErrorToast, readOnlyToastShown } from "@/lib/read-only-refusal";
import type { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import type { useCreditLimitGuard } from "@/components/CreditLimitGuardDialog";
import { useInvoiceLicenseGuard } from "../new/_components/InvoiceLicenseGuard";
import { GoodsStillOutSign } from "./GoodsStillOut";
import { useVoidSaleMenu } from "./VoidSaleDialog";

const CHANGED_CODES: string[] = [
  API_ERROR_CODES.INVOICE_STALE,
  API_ERROR_CODES.ORDER_REVISION_STALE,
  API_ERROR_CODES.CONCURRENT_UPDATE,
  API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
];
const CHANGED_COPY = "This invoice changed after you opened it.";
const UNKNOWN_COPY =
  "We don't know yet whether this invoice was issued. Trying again is safe: it is issued once, and nothing is sold twice.";

const isIssuable = (inv: Invoice | undefined): inv is Invoice =>
  inv?.issueSaleOffered === true && inv.status === "DRAFT";

/**
 * The invoice page's share of the draft sale: its bar button and notice, plus the More-menu items and dialogs of this and
 * "Void sale". The page's own restriction and credit-limit dialogs answer those refusals, as they do for Send.
 */
export function useIssueDraftSale(
  invoice: Invoice | undefined,
  {
    invoiceFirst,
    rw,
    credit,
  }: {
    invoiceFirst: boolean | undefined;
    rw: ReturnType<typeof useRestrictionWarningRetry>;
    credit: ReturnType<typeof useCreditLimitGuard>;
  },
) {
  const voidSaleUi = useVoidSaleMenu(invoice, invoiceFirst);
  const query = useInvoice(invoice?.id ?? "");
  const issueSale = useIssueSale();
  const removeOrder = useDeleteOrder({ localErrorToast: true });
  const license = useInvoiceLicenseGuard(invoice?.customer);
  const { readOnly } = useReadOnlyGate();
  const { toast } = useToast();
  const router = useRouter();
  const qc = useQueryClient();
  // Each dialog holds the ONE read it opened on: a refetch behind it changes neither its words nor what is sent.
  const [confirm, setConfirm] = React.useState<Invoice | null>(null);
  const [discard, setDiscard] = React.useState<Invoice | null>(null);
  const [error, setError] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [waiting, setWaiting] = React.useState(false);
  const sending = React.useRef(false); // a second click before the first settles is dropped
  const unknown = React.useRef(false); // no answer: re-read when the confirm closes

  const issuable = isIssuable(invoice);
  // The goods can be gone already: a repeating run that could not email leaves a delivered sale's draft.
  const delivered = invoice?.order?.status === "DELIVERED";
  const deliver = invoice?.deliverLater === true;
  const confirmDelivers = confirm?.deliverLater === true;

  const open = async () => {
    setNotice("");
    let read = invoice;
    if (query.isFetching) {
      setWaiting(true);
      const answer = await query.refetch({ cancelRefetch: false }); // joins the read already running
      setWaiting(false);
      if (answer.isError) {
        // A toast, not the page line: a failed read turns the whole page into "Invoice not found".
        ownedErrorToast(toast, answer.error, () => ({
          title: "Couldn't read this invoice. Refresh and try again.",
          variant: "error",
        }));
        return;
      }
      read = answer.data;
    }
    if (!isIssuable(read)) {
      setNotice(
        `This invoice can't be ${deliver ? "marked delivered" : "issued"} now. Check it first.`,
      );
      return;
    }
    setError("");
    setConfirm(read);
  };

  const send = async (read: Invoice) => {
    if (sending.current) return;
    sending.current = true;
    setError("");
    setConfirm(read); // also re-opens it for a "Sell anyway" or "license added" re-send
    try {
      const saved: Invoice & IssueSaleResult = await issueSale.mutateAsync(
        rw.attach({
          id: read.id,
          expectedUpdatedAt: read.updatedAt,
          expectedOrderRevisionNumber: read.orderRevisionNumber as number,
        }),
      );
      unknown.current = false;
      setConfirm(null);
      toast({
        title: confirmDelivers ? "Marked delivered and invoice issued" : "Invoice issued",
        // goods an invoice voided earlier had billed: back on a draft nobody has checked yet
        ...(saved?.leftAsDraft?.length
          ? {
              description: `${read.invoiceNumber} was issued. ${saved.leftAsDraft
                .map(
                  (d) =>
                    `${fmt(d.total)} on this sale isn't billed yet, see draft ${d.invoiceNumber}.`,
                )
                .join(" ")}`,
            }
          : {}),
        variant: "success",
      });
    } catch (err) {
      refused(err, read);
    } finally {
      sending.current = false;
    }
  };

  /** One message per refused press. */
  const refused = (err: unknown, read: Invoice) => {
    if (readOnlyToastShown(err)) return;
    const res = (err as { response?: { status?: number; data?: { code?: string } } }).response;
    const code = res?.data?.code ?? "";
    const notOffered = code === API_ERROR_CODES.INVOICE_ISSUE_NOT_AVAILABLE;
    if (notOffered || CHANGED_CODES.includes(code)) {
      setConfirm(null);
      setNotice(notOffered ? genericToastCopy(err) : CHANGED_COPY);
      void query.refetch();
      return;
    }
    const again = () => send(read);
    if (rw.handle(err, again) || license.handle(err, again, read.orderId) || credit.caught(err)) {
      setConfirm(null); // that dialog owns the screen
      return;
    }
    unknown.current = !res || (res.status ?? 0) >= 500;
    setError(unknown.current ? UNKNOWN_COPY : genericToastCopy(err));
  };

  const closeConfirm = () => {
    if (issueSale.isPending) return;
    if (unknown.current && confirm) invalidateInvoiceMoney(qc, confirm.id);
    unknown.current = false;
    setConfirm(null);
  };

  const drop = async (orderId: string) => {
    if (sending.current) return;
    sending.current = true;
    setError("");
    try {
      await removeOrder.mutateAsync(orderId);
      router.push("/invoices"); // leave before the refresh: the deleted invoice would read as "not found"
      invalidateInvoiceMoney(qc);
      toast({ title: "Draft discarded", variant: "success" });
      setDiscard(null);
    } catch (err) {
      if (!readOnlyToastShown(err)) setError(orderErrorText(err));
    } finally {
      sending.current = false;
    }
  };
  const closeDiscard = () => {
    if (!removeOrder.isPending) setDiscard(null);
  };

  const errorLine = error ? (
    <p role="alert" className="text-red-700">
      {error}
    </p>
  ) : null;
  const email = confirm?.customer?.email;
  const noEmail = !email || isInternalEmail(email);

  return {
    issuable,
    deliver: issuable && deliver,
    // why a draft takes no payment yet: names "Mark delivered" only where the button above reads that
    paymentHint: `A draft cannot take a payment yet.${
      issuable && deliver
        ? " Mark it delivered first, then record the payment here."
        : deliver
          ? ""
          : " Send the invoice first, then record the payment here."
    }`,
    noPlainVoid: voidSaleUi.noPlainVoid,
    button: issuable ? (
      <>
        <WriteButton size="sm" loading={waiting} disabled={waiting} onClick={() => void open()}>
          {deliver ? "Mark delivered" : "Issue invoice"}
        </WriteButton>
        <ReadOnlyHint />
      </>
    ) : null,
    notice: notice ? (
      <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm">
        {notice}
      </p>
    ) : invoice?.goodsStillOut ? (
      <GoodsStillOutSign
        invoiceId={invoice.id}
        goods={invoice.goodsStillOut}
        mayPutBack={voidSaleUi.mayVoid}
      />
    ) : null,
    items:
      issuable && !delivered // the server never deletes a delivered order
        ? [
            ...voidSaleUi.items,
            {
              label: "Discard draft",
              onClick: () => {
                setError("");
                setDiscard(invoice);
              },
              danger: true,
              disabled: readOnly,
            },
          ]
        : voidSaleUi.items,
    dialog: (
      <>
        {voidSaleUi.dialog}
        {license.dialog}
        {confirm ? (
          <Modal
            open
            onClose={closeConfirm}
            title={
              confirmDelivers
                ? `Mark invoice ${confirm.invoiceNumber} delivered?`
                : `Issue invoice ${confirm.invoiceNumber}`
            }
            className="max-w-md"
            footer={
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="secondary"
                  className="min-h-11"
                  disabled={issueSale.isPending}
                  onClick={closeConfirm}
                >
                  Not yet
                </Button>
                <WriteButton
                  className="min-h-11"
                  loading={issueSale.isPending}
                  disabled={issueSale.isPending}
                  onClick={() => void send(confirm)}
                >
                  {confirmDelivers ? "Mark delivered" : "Issue invoice"}
                </WriteButton>
              </div>
            }
          >
            <div className="space-y-2 text-sm">
              <p className="font-medium">{confirm.customer?.businessName}</p>
              <p>
                {fmt(Number(confirm.total))} ·{" "}
                {formatLineWord(summarizeLineCounts(confirm.items ?? []).lines)}
              </p>
              {confirmDelivers ? (
                <p>
                  The goods count as delivered today and the invoice is issued. Stock already went
                  out when you saved it.{" "}
                  {noEmail
                    ? "This customer has no email on file."
                    : "The customer gets your usual invoice notice."}
                </p>
              ) : (
                <p>
                  {confirm.order?.status === "DRAFT"
                    ? "Stock goes out now, the invoice is marked sent"
                    : "Stock already went out. The invoice is marked sent"}
                  {noEmail
                    ? ". This customer has no email on file."
                    : ", and the customer gets your usual invoice notice."}
                </p>
              )}
              {errorLine}
            </div>
          </Modal>
        ) : null}
        {discard ? (
          <Modal
            open
            onClose={closeDiscard}
            title={`Discard draft ${discard.invoiceNumber}?`}
            className="max-w-md"
            footer={
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  variant="secondary"
                  className="min-h-11"
                  disabled={removeOrder.isPending}
                  onClick={closeDiscard}
                >
                  Keep draft
                </Button>
                <WriteButton
                  variant="danger"
                  className="min-h-11"
                  loading={removeOrder.isPending}
                  disabled={removeOrder.isPending}
                  onClick={() => void drop(discard.orderId as string)}
                >
                  Discard draft
                </WriteButton>
              </div>
            }
          >
            <div className="space-y-2 text-sm">
              <p>
                {discard.order?.status === "DRAFT"
                  ? "This deletes the draft invoice."
                  : "This deletes the draft invoice and puts the goods back in stock."}{" "}
                You can&apos;t undo this.
              </p>
              {errorLine}
            </div>
          </Modal>
        ) : null}
      </>
    ),
  };
}
