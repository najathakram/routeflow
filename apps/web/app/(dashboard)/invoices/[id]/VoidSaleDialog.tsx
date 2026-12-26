"use client";

// IF-1S.5 PR 5b: "Void sale" on an invoice-led sale. Own file so the invoice page takes one menu item and one mount.
// The server decides which lines shipped (409 INVOICE_VOID_SALE_ANSWER_MISSING names them) and refuses a came-back answer
// for a delivery a driver recorded (409 LINE_ALREADY_DELIVERED); nothing is worked out here.
// W-2588: a sale with money received sends takeBack (that money becomes the customer's credit) and the page's token.
import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { isNsfLine } from "@routeflow/pricing";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import {
  API_ERROR_CODES,
  isPostDeliveryOrderStatus,
  staffMay,
  type PaymentMethod,
  type ShippedLineAnswerValue,
  type VoidSaleTakeBackResult,
} from "@routeflow/types";
import { useCreditNotes } from "@/lib/api/credit-notes";
import { invalidateInvoiceMoney, useVoidSale, type Invoice } from "@/lib/api/invoices";
import { useReadOnlyGate } from "@/lib/read-only-gate";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useOptionalAuth } from "@/lib/auth-context";
import { fmt } from "@/lib/formatting";
import {
  genericToastCopy,
  VOID_SALE_FALLBACK_COPY,
  voidSaleSentence,
} from "@/lib/generic-toast-copy";
import { ReasonField } from "@/components/audit/ReasonField";

type Err = {
  response?: { status?: unknown; data?: { code?: unknown; orderItemIds?: unknown } };
};
const bodyOf = (err: unknown) => (err as Err | null)?.response?.data;
const statusOf = (err: unknown) => (err as Err | null)?.response?.status;

const CHANGED_COPY = "This sale changed. Check it, then press Void sale again.";
const GENERIC_COPY = "Couldn't void this sale. Try again.";

type SaleInvoice = Pick<
  Invoice,
  | "id"
  | "invoiceNumber"
  | "items"
  | "updatedAt"
  | "paidAmount"
  | "customer"
  | "payments"
  | "advanceApplied"
  | "routed"
> & { order?: { counterSale?: boolean | null; fulfillPath?: string | null } | null };

type Row = NonNullable<Invoice["payments"]>[number] & {
  paymentGroupId?: string | null;
  creditNote?: { id: string } | null;
};
const isMoneyRow = (p: Row) =>
  p.status !== "VOID" && p.method !== "CREDIT_NOTE" && p.method !== "ADVANCE";
/** Cash or a check taken on a run, or a till tender: the server refuses the take-back for these (record a return). */
const countedByRunOrTill = (invoice: SaleInvoice, p: Row) =>
  (invoice.routed === true && (p.method === "CASH" || p.method === "CHECK")) ||
  ((invoice.order?.counterSale === true ||
    (invoice.order?.fulfillPath === "PICKUP" && !!p.paymentGroupId)) &&
    (["CASH", "CREDIT_CARD", "CHECK"] as PaymentMethod[]).includes(p.method as PaymentMethod) &&
    !(p.method === "CHECK" && !!p.checkStatus && p.checkStatus !== "RECORDED"));

export function VoidSaleDialog({
  open,
  invoice,
  invoiceFirst = false,
  onClose,
  onVoided,
}: {
  open: boolean;
  invoice: SaleInvoice;
  invoiceFirst?: boolean;
  onClose: () => void;
  /** `credit`: what the server says it turned into customer credit, when it did. */
  onVoided: (credit?: number) => void;
}) {
  const voidSale = useVoidSale();
  const queryClient = useQueryClient();
  // any money row, cleared or not: the server refuses an uncleared one in words ("Mark it cleared...")
  const rows: Row[] = invoice.payments ?? [];
  const takeBack = rows.some(isMoneyRow);
  const promisesCredit =
    Number(invoice.paidAmount ?? 0) > 0 &&
    !invoice.customer?.isWalkIn &&
    !rows.some((p) => isMoneyRow(p) && countedByRunOrTill(invoice, p));
  // the memos that name this invoice are voided with it, used or not; an invoice read does not say which those are
  const customerId = invoice.customer?.id;
  const memos = useCreditNotes({ customerId, limit: 1000 }, { enabled: open && !!customerId }).data
    ?.data;
  const ownMemos = memos?.filter((m) => m.invoiceId === invoice.id && m.status !== "VOID") ?? [];
  const otherCredit =
    Number(invoice.advanceApplied ?? 0) > 0 ||
    (!!memos &&
      rows.some(
        (p) =>
          p.method === "CREDIT_NOTE" &&
          p.status === "PAID" &&
          !ownMemos.some((m) => m.id === p.creditNote?.id),
      ));
  const cameBack = takeBack ? "Back on the shelf" : "Came back to the shelf";
  const [reason, setReason] = React.useState("");
  const [asked, setAsked] = React.useState<string[]>([]); // the shipped lines the server named
  const [answers, setAnswers] = React.useState<Record<string, ShippedLineAnswerValue>>({});
  const [refused, setRefused] = React.useState<string[]>([]); // lines the server refused Came back for (a driver recorded them)
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    if (open) return;
    setReason("");
    setAsked([]);
    setAnswers({});
    setRefused([]);
    setError("");
  }, [open]);
  const sending = React.useRef(false); // a second click before the first settles is dropped
  const delivered = React.useRef<HTMLFieldSetElement>(null);
  React.useEffect(() => {
    if (asked.length > 0) delivered.current?.focus();
  }, [asked.length]);

  const nameOf = (orderItemId: string) =>
    invoice.items?.find((i) => i.orderItemId === orderItemId)?.description ?? "Item";
  const unanswered = asked.some((id) => !answers[id]);

  const close = () => {
    if (voidSale.isPending) return;
    onClose();
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (sending.current || unanswered || !reason.trim()) return; // Enter in the form must not skip the disabled button
    sending.current = true;
    setError("");
    const text = reason.trim();
    try {
      const saved: Invoice & VoidSaleTakeBackResult = await voidSale.mutateAsync({
        id: invoice.id,
        ...(text ? { reason: text } : {}),
        ...(takeBack ? { takeBack: true, expectedUpdatedAt: invoice.updatedAt } : {}),
        ...(asked.length > 0
          ? {
              shippedLines: asked.map((orderItemId) => ({
                orderItemId,
                answer: answers[orderItemId],
              })),
            }
          : {}),
      });
      onVoided(saved?.takeBackCredit);
    } catch (err) {
      const body = bodyOf(err);
      if (body?.code === API_ERROR_CODES.INVOICE_VOID_SALE_ANSWER_MISSING) {
        const ids = Array.isArray(body.orderItemIds) ? (body.orderItemIds as string[]) : [];
        setAsked((a) => [...new Set([...a, ...ids])]); // after a reload the server names only the new lines
        if (takeBack)
          // preset "Back on the shelf"; a line a driver recorded stays unanswered
          setAnswers((a) => ({
            ...Object.fromEntries(
              ids.filter((id) => !refused.includes(id)).map((id) => [id, "CAME_BACK" as const]),
            ),
            ...a,
          }));
      } else if (body?.code === API_ERROR_CODES.INVOICE_STALE) {
        // nothing was written: reload; the answers already given stay
        setError(voidSaleSentence(err) ?? genericToastCopy(err, GENERIC_COPY));
        invalidateInvoiceMoney(queryClient, invoice.id);
      } else if (body?.code === API_ERROR_CODES.LINE_ALREADY_DELIVERED) {
        // an older server names no lines: block Came back only on the lines this attempt answered Came back
        const ids = Array.isArray(body.orderItemIds)
          ? (body.orderItemIds as string[])
          : asked.filter((id) => answers[id] === "CAME_BACK");
        setRefused((r) => [...new Set([...r, ...ids])]);
        setAnswers((a) =>
          Object.fromEntries(
            Object.entries(a).filter(([id, v]) => !(ids.includes(id) && v === "CAME_BACK")),
          ),
        );
        setError("A driver recorded this delivery, so it can't be taken back here. Choose Kept.");
      } else {
        // a payment that landed on a sale this page showed as unpaid: reload, so the next try takes it back
        if (!body?.code && statusOf(err) === 400) {
          invalidateInvoiceMoney(queryClient, invoice.id);
          // the server names the lines again, so an old answer is never re-sent
          setAsked([]);
          setAnswers({});
        }
        // B986: never the server's text. The payments refusal (cancelBlockers) is the one UNCODED 400; everything
        // else goes through the shared genericToastCopy (code table, key conflicts, status lines), with this
        // dialog's line for any other uncoded refusal.
        setError(
          !body?.code && statusOf(err) === 400
            ? takeBack // with the take-back payments don't refuse, so it was something else
              ? VOID_SALE_FALLBACK_COPY
              : CHANGED_COPY
            : (voidSaleSentence(err) ?? genericToastCopy(err, GENERIC_COPY)),
        );
      }
    } finally {
      sending.current = false;
    }
  };

  return (
    <Modal
      open={open}
      onClose={close}
      title={`Void sale ${invoice.invoiceNumber}`}
      className="max-w-md"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="secondary"
            className="min-h-11"
            disabled={voidSale.isPending}
            onClick={close}
          >
            Keep sale
          </Button>
          <Button
            type="submit"
            form="void-sale-form"
            variant="danger"
            className="min-h-11"
            disabled={voidSale.isPending || unanswered || !reason.trim()}
          >
            {voidSale.isPending ? "Voiding" : "Void sale"}
          </Button>
        </div>
      }
    >
      <form id="void-sale-form" className="space-y-3 text-sm" onSubmit={submit} noValidate>
        <p>
          This cancels the {invoiceFirst ? "sale" : "order"} and voids invoice{" "}
          {invoice.invoiceNumber} in one step. You can undo this from the invoice.
          {ownMemos.length > 0 ? " Undo doesn't bring the memo back." : null}
        </p>
        {promisesCredit ? (
          <p className="font-medium">What the customer paid becomes customer credit.</p>
        ) : null}
        {otherCredit ? <p>Credit used on this sale goes back to the customer.</p> : null}
        {ownMemos.length > 0 ? (
          <p>Unused credit from this invoice&apos;s credit memo is cancelled with it.</p>
        ) : null}
        {invoice.items?.some((i) => isNsfLine(i)) ? (
          <p>This also cancels the returned-check fee.</p>
        ) : null}
        <p>Any stock taken for goods that never went out is put back.</p>
        <p role="status" aria-live="polite" className="sr-only">
          {asked.length > 0
            ? "Some of this sale was already delivered. Choose what happens to each item."
            : ""}
        </p>
        {asked.length > 0 ? (
          <fieldset ref={delivered} tabIndex={-1} className="space-y-3">
            <legend className="font-semibold">Some of this sale was already delivered</legend>
            <p className="text-navy/70">
              For each item, choose Kept by the customer or {cameBack}. If a driver recorded the
              delivery, it can&apos;t be taken back here: choose Kept.
            </p>
            {asked.map((id) => (
              <div key={id} role="group" aria-label={nameOf(id)} className="space-y-1">
                <p className="font-medium">{nameOf(id)}</p>
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="radio"
                    name={`answer-${id}`}
                    aria-label={`${nameOf(id)}: Kept`}
                    checked={answers[id] === "KEPT"}
                    onChange={() => setAnswers((a) => ({ ...a, [id]: "KEPT" }))}
                  />
                  Kept by the customer
                </label>
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="radio"
                    name={`answer-${id}`}
                    aria-label={`${nameOf(id)}: ${takeBack ? "Back on the shelf" : "Came back"}`}
                    disabled={refused.includes(id)}
                    checked={answers[id] === "CAME_BACK"}
                    onChange={() => setAnswers((a) => ({ ...a, [id]: "CAME_BACK" }))}
                  />
                  {cameBack}
                </label>
              </div>
            ))}
          </fieldset>
        ) : null}
        <ReasonField
          question="Why are you voiding this sale?"
          value={reason}
          onChange={setReason}
          disabled={voidSale.isPending}
          required
        />
        {error ? (
          <p role="alert" className="text-red-700">
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}

/** W-2588 rule 11: true where Void sale replaces plain "Void invoice". Never true where that would leave no way to void. */
const plainVoidGone = (
  invoice:
    | (Pick<Invoice, "voidSaleOffered" | "orderId"> & {
        status?: string;
        order?: { status?: string | null } | null;
      })
    | undefined,
) =>
  invoice?.voidSaleOffered === true &&
  invoice.status !== "DRAFT" &&
  !!invoice.orderId &&
  isPostDeliveryOrderStatus(invoice.order?.status);

/**
 * The page's whole share of this feature: the More-menu item (only where the server offered it: `voidSaleOffered`; disabled
 * while read-only, like every write) and the dialog it opens. The page spreads `items` into its menu and renders `dialog`.
 */
export function useVoidSaleMenu(
  invoice:
    (SaleInvoice & Pick<Invoice, "voidSaleOffered" | "order" | "orderId" | "status">) | undefined,
  invoiceFirst = false,
  after?: () => void,
) {
  const [open, setOpen] = React.useState(false);
  const { readOnly } = useReadOnlyGate();
  const denied = useDeniedGroups();
  const role = useOptionalAuth()?.user?.role;
  const till = invoice?.order?.counterSale === true || invoice?.order?.fulfillPath === "PICKUP";
  // the route is FINANCE's, and a till sale also needs VOID_SALE (the server still decides)
  const mayVoid = !denied.includes("FINANCE") && (!till || staffMay(role, "VOID_SALE", denied));
  const { toast } = useToast();
  const items =
    invoice?.voidSaleOffered && mayVoid
      ? [{ label: "Void sale", onClick: () => setOpen(true), danger: true, disabled: readOnly }]
      : [];
  // W-2588 rule 11: a delivered sale has no plain void (the server refuses it), but only where Void sale stands in its place;
  // a business that starts with invoices never showed it there, to anyone.
  const noPlainVoid = (invoiceFirst || items.length > 0) && plainVoidGone(invoice);
  const dialog = invoice ? (
    <VoidSaleDialog
      open={open}
      invoice={invoice}
      invoiceFirst={invoiceFirst}
      onClose={() => setOpen(false)}
      onVoided={(credit) => {
        setOpen(false);
        const money = credit ? ` ${fmt(credit)} is now customer credit.` : "";
        toast({
          title: "Sale voided",
          description: `Invoice ${invoice.invoiceNumber} is void${invoiceFirst ? "." : " and its order is cancelled."}${money}`,
          variant: "info",
        });
        after?.();
      }}
    />
  ) : null;
  return { items, dialog, noPlainVoid };
}
