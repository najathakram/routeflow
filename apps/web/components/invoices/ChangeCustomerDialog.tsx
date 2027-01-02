"use client";

import * as React from "react";
import { Search, X } from "lucide-react";
import { QueryClientContext } from "@tanstack/react-query";
import { Button, Card, Modal, useToast } from "@routeflow/ui/web";
import {
  API_ERROR_CODES,
  INVOICE_CUSTOMER_MOVE_EXTERNAL_PAYMENT_COPY,
  INVOICE_CUSTOMER_MOVE_SENT_PAYMENT_COPY,
  INVOICE_CUSTOMER_MOVE_PAID_REOPEN_COPY,
  INVOICE_CUSTOMER_MOVE_PAID_REOPEN_ORDER_COPY,
  INVOICE_CUSTOMER_MOVE_COUNTER_SALE_COPY,
  INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY,
  INVOICE_CUSTOMER_MOVE_PAID_NOTICE,
  INVOICE_CUSTOMER_MOVE_ADMIN_HINT,
  INVOICE_CUSTOMER_MOVE_ASK_ADMIN_MESSAGE,
  INVOICE_CUSTOMER_MOVE_ONE_STEP_NOTICE,
  INVOICE_CUSTOMER_MOVE_NOT_SURE_HINT,
  INVOICE_CUSTOMER_MOVE_NEEDS_STOP_NOTE,
  INVOICE_CUSTOMER_MOVE_WHO_PAID_NO_AMOUNT,
  INVOICE_CUSTOMER_MOVE_PAID_BY_VALUES,
  INVOICE_CUSTOMER_MOVE_REASON_EXAMPLE,
  MAX_INVOICE_CUSTOMER_MOVE_REASON,
  invoiceCustomerMoveCheckNotice,
  invoiceCustomerMovePaidByLabel,
  invoiceCustomerMoveCopy,
  invoiceCustomerMoveWhoPaidQuestion,
  invoiceCustomerMoveNotice,
  invoiceCustomerMoveSentBackLabel,
  invoiceCustomerMoveSentMoved,
  invoiceCustomerMoveSentUndone,
  invoiceCustomerMoveSentNotice,
  invoiceCustomerMoveVoidMoved,
  invoiceCustomerMoveVoidNotice,
  invoiceCustomerMoveVoidReopened,
  invoiceCustomerMoveTogetherMoved,
  invoiceCustomerMoveUndoDrafts,
  invoiceCustomerMoveUndoRecorded,
  unvoidAmendedPeriodNote,
  type InvoiceCustomerMoveNextStep,
  type InvoiceCustomerMovePaidBy,
  type InvoiceCustomerMoveRefusalBody,
} from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import { sellableEmptyText, useSellableCustomers } from "@/lib/api/sellable-customers";
import { useChangeCustomerOn } from "@/lib/client-switches";
import { useInvoiceLedSwitch } from "@/lib/invoice-first-business";
import { getTenantCookie } from "@/lib/tenant-cookie";
import { useDebounce } from "@/lib/hooks/useDebounce";
import { isOpenInvoiceStatus } from "@/lib/open-invoice-status";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import type { IdWithAck } from "@/lib/api/restriction-warning";
import { emailedOf } from "@routeflow/types/invoice-send-state";
import { moveFailureCopy } from "@/lib/invoice-customer-move-failure-copy";
import { saleChangedMeanwhile } from "@/lib/sale-changed-meanwhile";
import { unvoidFailureCopy } from "@/lib/unvoid-refusal-copy";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { fetchInvoice, useChangeInvoiceCustomer, type Invoice } from "@/lib/api/invoices";
import { issuedBeforeUndo, SaleMoveList, SaleSourceNotes, useSaleToMove } from "./SaleMoveList";
import { useOptionalAuth } from "@/lib/auth-context";
import { fmt, fmtDate } from "@/lib/formatting";
import {
  CreditMemoForm,
  useCreditMemoModes,
} from "@/app/(dashboard)/credit-notes/_components/CreditMemoForm";
import { useInvoiceLicenseGuard } from "@/app/(dashboard)/invoices/new/_components/InvoiceLicenseGuard";
import { invoiceTakesCredit } from "@/app/(dashboard)/credit-notes/_components/memo-invoice-status";

/**
 * W-1850: "Change" beside Bill To. A DRAFT invoice moves to the picked customer; a sent one says who it went to and offers
 * Revert to draft first (owner: two steps for staff who are not admins), and the dialog reopens once it is a draft. A paid
 * or part-paid one says a payment keeps it where it is and offers Void this invoice. Prices stay as they are, so the
 * dialog says so. A refusal stays inside the dialog with its sentence and next step, and the picked customer and the
 * reason stay put.
 * W-1909: a VOID invoice moves too and stays void; the dialog then stays open on "Moved to {new}. It's still void." with
 * Unvoid now (the page's own unvoid call), Undo (back to the previous customer) and Done.
 */
interface PickedCustomer {
  id: string;
  businessName: string;
  contactName?: string | null;
}
interface Refusal {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
  /** A void invoice whose order has a live invoice: the link goes to that invoice. */
  openInvoice?: { id: string; invoiceNumber: string };
}

/** SENT, VIEWED and OVERDUE: issued with nothing paid, so Revert to draft is the step before a move (PARTIAL has payments). */
const revertable = (status: string) => isOpenInvoiceStatus(status) && status !== "PARTIAL";

/**
 * What the recorded payments mean for the next step: voidInvoice refuses cash, check or card money (cleared or not), and
 * Revert to draft is refused for any payment row. "unknown" = the page did not load the payments (treated as money for a
 * paid invoice, as none for a sent one: the server still decides).
 */
type HeldPayments = "unknown" | "none" | "credit" | "external" | "uncleared";
const heldPayments = (payments: Invoice["payments"]): HeldPayments => {
  if (!payments) return "unknown";
  const live = payments.filter((p) => p.status !== "VOID");
  if (live.length === 0) return "none";
  const ext = live.filter((p) => p.method !== "CREDIT_NOTE" && p.method !== "ADVANCE");
  if (ext.length === 0) return "credit";
  return ext.some((p) => p.status !== "PAID") ? "uncleared" : "external";
};

function refusalOf(
  e: any,
  status?: string,
  targetName?: string,
  from?: "order",
  oldName?: string,
): Refusal {
  const body: Partial<InvoiceCustomerMoveRefusalBody> = e?.response?.data ?? {};
  // The words come from the shared copy function keyed by the refusal reason and detail, never from the server's raw
  // message (B986); a failure that is not a refusal has its own sentence, and the retry line is for the rest.
  const copy =
    body.code === API_ERROR_CODES.INVOICE_CUSTOMER_MOVE_REFUSED
      ? invoiceCustomerMoveCopy({
          reason: body.reason,
          detail: body.detail,
          status,
          from,
          targetName,
          oldName,
          externalPayment: body.externalPayment === true,
          paymentUncleared: body.paymentUncleared === true,
          creditOnly: body.creditOnly === true,
          walkInSale: body.walkInSale === true,
          orderLinked: body.orderLinked === true,
          orderStatus: body.orderStatus,
          onRoad: body.onRoad === true,
          atStop: body.atStop === true,
          saleStep: body.saleStep,
          otherInvoice: body.otherInvoice,
          otherStatus: body.otherStatus,
        })
      : undefined;
  return {
    message:
      copy?.message ??
      moveFailureCopy(e, targetName) ??
      "The customer could not be changed. Try again.",
    nextStep: copy?.nextStep ?? null,
    openInvoice: copy?.openInvoice,
  };
}

/**
 * The full-screen sheet under 768 px. The Modal base animates from (-50%,-48%); the sheet is pinned to the corner, so its
 * open and close slides start and end at 0 (R-2622) instead of sweeping in from the upper left.
 */
export const CHANGE_CUSTOMER_SHEET_CLASS =
  "max-md:fixed max-md:inset-0 max-md:top-0 max-md:h-[100dvh] max-md:max-h-none max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none max-md:data-[state=open]:slide-in-from-left-0 max-md:data-[state=open]:slide-in-from-top-0 max-md:data-[state=closed]:slide-out-to-left-0 max-md:data-[state=closed]:slide-out-to-top-0";

const USE_VOID_SALE = "Use Void sale, then make a new invoice for the right customer.";

const STEP_LABEL: Record<InvoiceCustomerMoveNextStep, string> = {
  REVERT_TO_DRAFT: "Revert to draft",
  OPEN_ORDER: "Open the order",
  OPEN_INVOICE: "Open the invoice",
  VOID_INVOICE: "Void this invoice",
  CREDIT_MEMO: "Give credit",
};

export function ChangeCustomerDialog({
  plainVoid = true,
  open,
  onClose: onCloseProp,
  invoice,
  onNextStep,
  onMoved,
  onUnvoid,
  onReopen,
  from,
  canMoveSent = false,
  onGiveCredit,
}: {
  open: boolean;
  onClose: () => void;
  invoice: Pick<
    Invoice,
    | "id"
    | "status"
    | "updatedAt"
    | "orderId"
    | "customer"
    | "payments"
    | "sendState"
    | "voidSaleOffered"
    | "recurringInvoiceId"
  >;
  /** W-1909 PR-3: a tenant admin may move a SENT, unpaid invoice in one step (the server decides; this only shows the picker). */
  canMoveSent?: boolean;
  /** W-1913: opens the Give credit form for this invoice; absent where the tenant cannot issue credit memos. */
  onGiveCredit?: () => void;
  /** W-2588: false where the page offers no plain void, so no "Void this invoice" button either. */
  plainVoid?: boolean;
  /** "order": opened from the order page, so a refusal never links back to the page the user is on. */
  from?: "order";
  /** REVERT_TO_DRAFT and VOID_INVOICE hand back to the page, which owns those flows. */
  onNextStep: (step: "REVERT_TO_DRAFT" | "VOID_INVOICE") => void;
  /** After a move lands: the page re-reads the invoice (new token, the new customer's price hints). */
  onMoved?: () => void;
  /** W-1909: the page's own unvoid call, for "Unvoid now" after a void invoice moved. */
  onUnvoid?: (v: IdWithAck) => Promise<unknown>;
  /** The page's Reopen invoice flow, offered on a PAID invoice that holds cash, check or card money. */
  onReopen?: () => void;
}) {
  const { toast } = useToast();
  const move = useChangeInvoiceCustomer();
  const qc = React.useContext(QueryClientContext); // optional: a bare render has no provider
  // W-1954: after "turned off" the switch is re-read only once the user closes the dialog, so the sentence stays readable
  // (the parents hide the control when the switch reads off).
  const switchedOff = React.useRef(false);
  const onClose = () => {
    if (switchedOff.current) {
      switchedOff.current = false;
      void qc?.invalidateQueries({ queryKey: ["tenant", getTenantCookie(), "features"] });
    }
    onCloseProp();
  };
  const rw = useRestrictionWarningRetry(); // the new customer's selling restrictions: warn, acknowledge, resend
  const [picked, setPicked] = React.useState<PickedCustomer | null>(null);
  const licence = useInvoiceLicenseGuard(picked); // W-3620: the licence question a new order for this customer gets
  const [term, setTerm] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [refusal, setRefusal] = React.useState<Refusal | null>(null);
  /** W-1909: after a VOID move the dialog stays on its result (moved, then reopened) whatever the invoice reads next. */
  const [phase, setPhase] = React.useState<{
    kind: "moved" | "reopened";
    id: string;
    name: string;
    note?: string | null;
    /** Undo, and the customer it left: takes the move back and answers what to say under "Back to {old}". */
    takeBack?: () => Promise<string | undefined>;
    backName?: string;
    /** One-step: the date the old customer's copy went out (apple-ux P06/P07). */
    sentOn?: string;
    /** One-step result (its own words, Move back, no Unvoid). */
    oneStep?: boolean;
  } | null>(null);
  const [working, setWorking] = React.useState(false);
  /** W-1913: an admin on a PAID invoice answers who paid (no default); only "the new customer" moves it. */
  const paidId = React.useId();
  const [paidBy, setPaidBy] = React.useState<InvoiceCustomerMovePaidBy | null>(null);
  const isVoid = invoice.status === "VOID";
  // W-2616: an invoice-led sale is edited as it stands; no Revert to draft or Reopen is ever its next step.
  const ledOn = useInvoiceLedSwitch({ enabled: !!invoice.orderId }) === true;
  const sale = ledOn && !!invoice.orderId;
  // One step: an admin, a sent invoice and no payment row of any status on the page (an NSF line is the server's call).
  // On a sale, voided rows don't count.
  const oneStep =
    canMoveSent &&
    revertable(invoice.status) &&
    (invoice.payments ?? []).every((p) => sale && p.status === "VOID");
  const together = useSaleToMove(invoice, open && !!picked);
  const paidOthers = together.others.filter((i) => i.status === "PAID");
  const paidAdmin = canMoveSent && (invoice.status === "PAID" || paidOthers.length > 0);
  const canMove = invoice.status === "DRAFT" || isVoid || oneStep || paidAdmin;
  const livePaid = (invoice.payments ?? []).filter((p) => p.status !== "VOID");
  const paidTotal = roundMoney(
    livePaid.reduce((sum, p) => sum + Number(p.amount), 0) +
      paidOthers.reduce((sum, i) => sum + Number(i.total), 0),
  );
  const paidByCheck = livePaid.some((p) => p.method === "CHECK" && p.checkStatus !== "CLEARED"); // a bounce can only come from a check not yet cleared
  const oldName = invoice.customer?.businessName ?? "the old customer";
  const held = heldPayments(invoice.payments);
  const sentenceFor = (r: Refusal) =>
    !plainVoid && r.nextStep === "VOID_INVOICE" ? USE_VOID_SALE : r.message;

  const debounced = useDebounce(term, 300);
  React.useEffect(() => {
    if (open) return;
    setPicked(null);
    setTerm("");
    setReason("");
    setPaidBy(null);
    setRefusal(null);
    setPhase(null);
    setWorking(false);
  }, [open]);

  // W-3910: read again, the sale is already with the customer picked here (another window, or an answer that got lost).
  const already = !phase && !move.isPending && !!picked && picked.id === invoice.customer?.id;
  React.useEffect(() => {
    if (!already) return;
    setPicked(null);
    setPaidBy(null);
    setRefusal({ message: `This sale is already billed to ${oldName}.`, nextStep: null });
  }, [already, oldName]);

  // An inactive customer cannot be billed (W-1909): the one sellable-customers rule, shared with every picker.
  const { data, inactiveMatches, inactiveFirst, pending } = useSellableCustomers(
    { search: debounced || undefined, limit: 50 },
    { enabled: open && canMove, scope: "active" },
  );
  const shown: PickedCustomer[] = (data?.data ?? []).filter(
    (c: PickedCustomer) => c.id !== invoice.customer?.id,
  );

  const step = (s: "REVERT_TO_DRAFT" | "VOID_INVOICE") => {
    onClose();
    onNextStep(s);
  };

  /** Money taken after the move, on this invoice or another of the sale: an Undo can't answer who paid. */
  const undoRecorded = (e: any): string | null => {
    const b: Partial<InvoiceCustomerMoveRefusalBody> = e?.response?.data ?? {};
    return b.reason === "NOT_DRAFT" && (b.otherInvoice ? b.otherStatus === "PAID" : paidAdmin)
      ? invoiceCustomerMoveUndoRecorded(b.otherInvoice?.invoiceNumber ?? "this invoice")
      : null;
  };

  const submit = () => {
    if (!picked) return;
    setRefusal(null);
    const target = picked;
    const allMoved = together.others.length
      ? invoiceCustomerMoveTogetherMoved(together.others.length + 1, target.businessName)
      : null;
    move.mutate(
      rw.attach({
        id: invoice.id,
        customerId: target.id,
        expectedUpdatedAt: invoice.updatedAt,
        reason: reason.trim() || undefined,
        ...(paidAdmin && paidBy ? { paidBy } : {}),
        ...(together.siblings && { siblings: together.siblings }),
      }),
      {
        onSuccess: (moved) => {
          const stop = moved.needsStop ? INVOICE_CUSTOMER_MOVE_NEEDS_STOP_NOTE : undefined;
          const note = [allMoved, stop].filter(Boolean).join(" ");
          const back = invoice.customer?.id;
          const takeBack = async () => {
            const drafts = together.order ? await issuedBeforeUndo(invoice.id, together.order) : [];
            // mutateAsync: the dialog is unmounted by the time Undo is tapped, so per-call callbacks would not fire.
            const undo = move.mutateAsync({
              id: invoice.id,
              customerId: back!,
              expectedUpdatedAt: moved.updatedAt,
              ...(moved.customerMoveId ? { undoOf: moved.customerMoveId } : {}),
            });
            const undone: Awaited<typeof undo> = await undo.catch(async (e) => {
              // W-3910: only the answer may have got lost; a sale that is back with the old customer is undone.
              const now = await fetchInvoice(invoice.id).catch(() => null);
              if (!now || now.customer?.id !== back) throw e;
              return now;
            });
            const named = drafts.length > 0 && invoiceCustomerMoveUndoDrafts(drafts, oldName);
            const needsStop = undone.needsStop && INVOICE_CUSTOMER_MOVE_NEEDS_STOP_NOTE;
            return [named, needsStop].filter(Boolean).join(" ") || undefined;
          };
          if (oneStep || isVoid) {
            const mail = invoice.sendState;
            // Stays open on the result, no timer: Move back and Done (apple-ux #4), a void one with Unvoid now (W-1909).
            setPhase({
              kind: "moved",
              id: target.id,
              name: target.businessName,
              note,
              takeBack: back ? takeBack : undefined,
              backName: oldName,
              oneStep,
              sentOn: emailedOf(mail) && mail?.lastSentAt ? fmtDate(mail.lastSentAt) : undefined,
            });
            onMoved?.();
            return;
          }
          onClose();
          onMoved?.();
          toast({
            title: allMoved ?? `Moved to ${target.businessName}.`,
            description: stop,
            variant: "success",
            duration: 8000,
            action: back
              ? {
                  label: "Undo",
                  onClick: () =>
                    takeBack()
                      .then((description) => {
                        onMoved?.(); // the page re-reads the invoice: its token moved again
                        toast({
                          title: `Back to ${oldName}.`,
                          description,
                          variant: "success",
                        });
                      })
                      .catch((e) =>
                        toast({
                          title: "Could not undo",
                          description: undoRecorded(e) ?? refusalOf(e).message,
                          variant: "error",
                        }),
                      ),
                }
              : undefined,
          });
        },
        onError: (e) => {
          if (rw.handle(e, submit) || licence.handle(e, submit, invoice.orderId ?? undefined))
            return;
          // W-1954: re-read the switch on close (see onClose), not now.
          if ((e as any)?.response?.data?.code === API_ERROR_CODES.CHANGE_CUSTOMER_OFF)
            switchedOff.current = true;
          // The sale is read again; the answer was for what it held before.
          if (saleChangedMeanwhile(e)) setPaidBy(null);
          setRefusal(refusalOf(e, invoice.status, target.businessName, from, oldName));
        },
      },
    );
  };

  /** W-1909: Undo in the moved view puts the invoice back with the customer it left (the fresh token, and still void). */
  const undoMove = () => {
    if (phase?.kind !== "moved" || !phase.takeBack) return;
    const { backName } = phase;
    setRefusal(null);
    setWorking(true);
    phase
      .takeBack()
      .then((description) => {
        onMoved?.();
        onClose();
        toast({
          title: phase.oneStep
            ? invoiceCustomerMoveSentUndone(backName ?? oldName)
            : `Back to ${backName}.`,
          description,
          variant: "success",
        });
      })
      .catch((e) => {
        const message = undoRecorded(e);
        setRefusal(
          message ? { message, nextStep: null } : refusalOf(e, invoice.status, undefined, from),
        );
      })
      .finally(() => setWorking(false));
  };

  /** W-1909: unvoid the moved invoice now; the same acknowledgement flow as the page's own Unvoid. */
  const unvoidNow = () => {
    if (!onUnvoid || phase?.kind !== "moved") return;
    // The name as the page re-read it after the move (a rename since is picked up), else the name picked.
    const id = phase.id;
    const name = invoice.customer?.id === id ? invoice.customer.businessName : phase.name;
    setRefusal(null);
    // Each run, a "Sell anyway" re-send included, holds the buttons until it answers.
    const run = (): Promise<unknown> => {
      setWorking(true);
      return onUnvoid(rw.attach(invoice.id))
        .then((res) => {
          setPhase({
            kind: "reopened",
            id,
            name,
            note: unvoidAmendedPeriodNote(
              (res as { amendedPeriod?: never } | undefined)?.amendedPeriod,
            ),
          });
          onMoved?.();
        })
        .catch((e: any) => {
          if (rw.handle(e, run)) return;
          setRefusal({
            message: unvoidFailureCopy(e),
            // The order now belongs to another customer: the way on is the order, never a customer change that cannot work.
            nextStep:
              e?.response?.data?.code === API_ERROR_CODES.ORDER_CUSTOMER_CHANGED
                ? "OPEN_ORDER"
                : null,
          });
        })
        .finally(() => setWorking(false));
    };
    void run();
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Change customer"
      className={CHANGE_CUSTOMER_SHEET_CLASS}
      footer={
        phase ? (
          <>
            <Button variant="secondary" onClick={onClose} disabled={working}>
              Done
            </Button>
            {phase.kind === "moved" && phase.takeBack ? (
              <Button variant="secondary" onClick={undoMove} disabled={working}>
                {phase.oneStep
                  ? invoiceCustomerMoveSentBackLabel(phase.backName ?? oldName)
                  : "Undo"}
              </Button>
            ) : null}
            {phase.kind === "moved" && onUnvoid && !phase.oneStep ? (
              <Button variant="primary" onClick={unvoidNow} loading={working}>
                Unvoid now
              </Button>
            ) : null}
          </>
        ) : canMove ? (
          <>
            <Button variant="secondary" onClick={onClose} disabled={move.isPending}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={submit}
              disabled={!picked || (paidAdmin && paidBy === null)}
              loading={move.isPending || together.loading}
            >
              {picked ? `Move to ${picked.businessName}` : "Move"}
            </Button>
          </>
        ) : (
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        )
      }
    >
      {phase ? (
        <div className="space-y-3 text-sm text-navy">
          <p>
            {phase.kind === "moved" && phase.oneStep
              ? invoiceCustomerMoveSentMoved(phase.name, phase.backName ?? oldName, phase.sentOn)
              : phase.kind === "moved"
                ? invoiceCustomerMoveVoidMoved(phase.name)
                : invoiceCustomerMoveVoidReopened(phase.name)}
          </p>
          {phase.note ? <p className="text-navy/70">{phase.note}</p> : null}
          {refusal && (
            <div
              role="alert"
              className="space-y-2 rounded-lg border border-danger/40 bg-danger/5 p-3"
            >
              <p>{sentenceFor(refusal)}</p>
              {refusal.nextStep === "OPEN_ORDER" && invoice.orderId ? (
                <a
                  className="inline-flex items-center text-brand-600 underline"
                  href={`/orders/${invoice.orderId}`}
                >
                  {STEP_LABEL.OPEN_ORDER}
                </a>
              ) : null}
            </div>
          )}
        </div>
      ) : !canMove ? (
        <div className="space-y-3 text-sm text-navy">
          {(() => {
            const sent = revertable(invoice.status);
            const walkIn = invoice.orderId != null && invoice.customer?.isWalkIn === true;
            if (invoice.status === "PAID" && walkIn && held !== "none" && held !== "credit")
              return <p>{INVOICE_CUSTOMER_MOVE_COUNTER_SALE_COPY.message}</p>;
            // W-2616: on a sale, anyone who can't move it here is sent to an admin at once, never to a step first.
            if (sale && !canMoveSent && invoice.status !== "WRITTEN_OFF")
              return <p>{INVOICE_CUSTOMER_MOVE_ASK_ADMIN_MESSAGE}</p>;
            if (sent && (held === "none" || held === "unknown"))
              return (
                <>
                  <p>{invoiceCustomerMoveSentNotice(oldName)}</p>
                  {!canMoveSent && (invoice.payments?.length ?? 0) === 0 ? (
                    <p>{INVOICE_CUSTOMER_MOVE_ADMIN_HINT}</p>
                  ) : null}
                  <Button variant="secondary" size="sm" onClick={() => step("REVERT_TO_DRAFT")}>
                    {STEP_LABEL.REVERT_TO_DRAFT}
                  </Button>
                </>
              );
            // no plain void here means the page offers Void sale: never send them to void the invoice
            if (!plainVoid && (invoice.status === "PARTIAL" || held === "credit"))
              return <p>{USE_VOID_SALE}</p>;
            if (held === "uncleared" && invoice.status !== "PAID")
              return <p>{INVOICE_CUSTOMER_MOVE_UNCLEARED_COPY.message}</p>;
            if (held === "external" && sent)
              return <p>{INVOICE_CUSTOMER_MOVE_SENT_PAYMENT_COPY.message}</p>;
            if (
              invoice.status === "PAID" &&
              (held === "external" || held === "unknown" || held === "uncleared")
            )
              return (
                <>
                  <p>
                    {!onReopen
                      ? `This invoice is paid, so its customer can't change.${invoice.voidSaleOffered === true ? ` ${USE_VOID_SALE}` : ""}`
                      : invoice.orderId
                        ? INVOICE_CUSTOMER_MOVE_PAID_REOPEN_ORDER_COPY.message
                        : INVOICE_CUSTOMER_MOVE_PAID_REOPEN_COPY.message}
                  </p>
                  {onReopen ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        onClose();
                        onReopen();
                      }}
                    >
                      Reopen invoice
                    </Button>
                  ) : null}
                </>
              );
            if (held === "external" || held === "unknown")
              return <p>{INVOICE_CUSTOMER_MOVE_EXTERNAL_PAYMENT_COPY.message}</p>;
            return (
              <>
                <p>{INVOICE_CUSTOMER_MOVE_PAID_NOTICE}</p>
                {plainVoid && (
                  <Button variant="secondary" size="sm" onClick={() => step("VOID_INVOICE")}>
                    {STEP_LABEL.VOID_INVOICE}
                  </Button>
                )}
              </>
            );
          })()}
        </div>
      ) : (
        <div className="space-y-4 text-sm text-navy">
          <p className="text-navy/70">Now billed to {oldName}.</p>
          {picked ? (
            <div className="flex items-center justify-between rounded-lg border border-brand-300 bg-brand-50 px-3 py-2.5">
              <span className="font-medium">{picked.businessName}</span>
              <button
                type="button"
                title="Pick a different customer"
                aria-label="Pick a different customer"
                className="rounded p-1 text-navy/70 hover:text-danger"
                onClick={() => {
                  setPicked(null);
                  setPaidBy(null);
                }}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          ) : (
            <div>
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-navy/30" />
                <input
                  type="search"
                  aria-label="Search customers"
                  placeholder="Search by business name…"
                  value={term}
                  onChange={(e) => setTerm(e.target.value)}
                  className="h-10 w-full rounded-lg border border-surface-border bg-white pl-9 pr-3 text-sm text-navy"
                />
              </div>
              {term && debounced && (
                <ul className="mt-1 max-h-56 overflow-y-auto rounded-lg border border-surface-border bg-white">
                  {shown.length === 0 && (
                    <li className="px-3 py-2 text-navy/70">
                      {pending
                        ? "Searching…"
                        : inactiveMatches === 1 && inactiveFirst?.businessName
                          ? `${inactiveFirst.businessName} is inactive. Reactivate them in Customers to move this invoice to them.`
                          : (sellableEmptyText(inactiveMatches) ?? "No customers found.")}
                    </li>
                  )}
                  {shown.slice(0, 8).map((c) => (
                    <li key={c.id}>
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 px-3 py-2.5 text-left hover:bg-surface-raised"
                        onClick={() => {
                          setPicked(c);
                          setTerm("");
                          setRefusal(null);
                        }}
                      >
                        {c.businessName}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {picked && isVoid && (
            <p role="note" className="rounded-lg bg-surface-raised px-3 py-2 text-navy/80">
              {invoiceCustomerMoveVoidNotice(picked.businessName)}
            </p>
          )}
          {picked && (
            <p role="note" className="rounded-lg bg-surface-raised px-3 py-2 text-navy/80">
              {invoiceCustomerMoveNotice(oldName)}
            </p>
          )}
          {picked && (
            <SaleMoveList
              pressedId={invoice.id}
              order={together.order}
              newName={picked.businessName}
            />
          )}
          {picked && (
            <SaleSourceNotes
              order={together.order}
              recurring={!!invoice.recurringInvoiceId}
              newName={picked.businessName}
            />
          )}
          {picked && oneStep && (
            <p role="note" className="rounded-lg bg-surface-raised px-3 py-2 text-navy/80">
              {INVOICE_CUSTOMER_MOVE_ONE_STEP_NOTICE}
            </p>
          )}
          {picked && paidAdmin && (
            <fieldset className="space-y-2">
              <legend id={`${paidId}-q`} className="text-sm font-medium text-navy">
                {paidTotal > 0
                  ? invoiceCustomerMoveWhoPaidQuestion(fmt(paidTotal))
                  : INVOICE_CUSTOMER_MOVE_WHO_PAID_NO_AMOUNT}
              </legend>
              <div
                className="flex flex-col gap-2 md:flex-row"
                role="radiogroup"
                aria-labelledby={`${paidId}-q`}
              >
                {INVOICE_CUSTOMER_MOVE_PAID_BY_VALUES.map((v) => (
                  <Button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={paidBy === v}
                    variant={paidBy === v ? "primary" : "secondary"}
                    className="w-full md:w-auto"
                    onClick={() => setPaidBy(v)}
                  >
                    {invoiceCustomerMovePaidByLabel(v, { oldName, newName: picked.businessName })}
                  </Button>
                ))}
              </div>
              {paidBy === "NOT_SURE" ? (
                <p className="text-xs text-navy/70">{INVOICE_CUSTOMER_MOVE_NOT_SURE_HINT}</p>
              ) : null}
            </fieldset>
          )}
          {picked && paidAdmin && paidByCheck && (
            <p role="note" className="rounded-lg bg-surface-raised px-3 py-2 text-navy/80">
              {invoiceCustomerMoveCheckNotice(picked.businessName)}
            </p>
          )}
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-navy/70">Reason (optional)</span>
            <input
              type="text"
              placeholder={INVOICE_CUSTOMER_MOVE_REASON_EXAMPLE}
              value={reason}
              maxLength={MAX_INVOICE_CUSTOMER_MOVE_REASON}
              onChange={(e) => setReason(e.target.value)}
              className="h-10 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy"
            />
          </label>
          {refusal && (
            <div
              role="alert"
              className="space-y-2 rounded-lg border border-danger/40 bg-danger/5 p-3"
            >
              <p>
                {refusal.nextStep === "CREDIT_MEMO" && !onGiveCredit
                  ? `The invoice stays with ${oldName}${paidBy === "OLD_CUSTOMER" ? ", who paid it" : ""}.`
                  : sentenceFor(refusal)}
              </p>
              {refusal.openInvoice ? (
                <a
                  className="inline-flex items-center text-brand-600 underline"
                  href={`/invoices/${refusal.openInvoice.id}`}
                >
                  {`Open ${refusal.openInvoice.invoiceNumber}`}
                </a>
              ) : (refusal.nextStep === "OPEN_ORDER" && invoice.orderId) ||
                refusal.nextStep === "OPEN_INVOICE" ? (
                <a
                  className="inline-flex items-center text-brand-600 underline"
                  href={
                    refusal.nextStep === "OPEN_INVOICE"
                      ? `/invoices/${invoice.id}`
                      : `/orders/${invoice.orderId}`
                  }
                >
                  {STEP_LABEL[refusal.nextStep]}
                </a>
              ) : refusal.nextStep === "CREDIT_MEMO" ? (
                onGiveCredit ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      onClose();
                      onGiveCredit();
                    }}
                  >
                    {`${STEP_LABEL.CREDIT_MEMO} to ${oldName}`}
                  </Button>
                ) : null
              ) : (refusal.nextStep === "VOID_INVOICE" && plainVoid) ||
                refusal.nextStep === "REVERT_TO_DRAFT" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => step(refusal.nextStep as "REVERT_TO_DRAFT" | "VOID_INVOICE")}
                >
                  {STEP_LABEL[refusal.nextStep]}
                </Button>
              ) : null}
            </div>
          )}
        </div>
      )}
      {rw.dialog}
      {licence.dialog}
    </Modal>
  );
}

/**
 * "Change" beside Bill To: FINANCE staff, on a DRAFT, VOID, SENT, VIEWED, OVERDUE, PAID or PARTIAL invoice (the last two
 * open on their reason and Void this invoice). After Revert to draft from a sent invoice the dialog reopens by itself.
 */
export function ChangeCustomerAction({
  invoice,
  readOnly,
  onRevert,
  onVoid,
  onUnvoid,
  onReopen,
}: {
  invoice: Pick<
    Invoice,
    | "id"
    | "voidSaleOffered"
    | "status"
    | "updatedAt"
    | "orderId"
    | "customer"
    | "payments"
    | "sendState"
    | "invoiceNumber"
    | "routed"
  >;
  readOnly: boolean;
  /** `after(true)` once the page reverted the invoice, `after(false)` when it was cancelled or refused. */
  onRevert: (after?: (reverted: boolean) => void) => void;
  /** Absent = the page offers no plain void (W-2588). */
  onVoid?: () => void;
  /** W-1909: the page's unvoid call, for "Unvoid now" after a void invoice moved. */
  onUnvoid?: (v: IdWithAck) => Promise<unknown>;
  onReopen?: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  /** Revert to draft was chosen from this dialog: reopen it once the invoice reads DRAFT, so it is one flow. */
  const [reopen, setReopen] = React.useState(false);
  const denied = useDeniedGroups().includes("FINANCE");
  const changeOn = useChangeCustomerOn();
  const modes = useCreditMemoModes();
  const [giveCredit, setGiveCredit] = React.useState(false);
  const role = useOptionalAuth()?.user?.role; // fails closed outside an AuthProvider
  const canMoveSent = role === "TENANT_ADMIN";
  const routed = invoice.routed === true;
  // W-1913 PR-B: a delivered route order moves for admins only (the server answers 403 to anyone else).
  const adminOnly = routed && role !== "TENANT_ADMIN" && role !== "SUPER_ADMIN";
  React.useEffect(() => {
    if (reopen && invoice.status === "DRAFT") {
      setReopen(false);
      setOpen(true);
    }
  }, [reopen, invoice.status]);
  const movable = invoice.status === "DRAFT" || invoice.status === "VOID";
  const holdsPayment = invoice.status === "PAID" || invoice.status === "PARTIAL"; // opens on the payment sentence
  // W-1954 A4: "Let staff move an invoice to another customer" off hides Change; support (SUPER_ADMIN) keeps it.
  if (
    denied ||
    adminOnly ||
    (!changeOn && role !== "SUPER_ADMIN") ||
    !(movable || holdsPayment || revertable(invoice.status))
  )
    return null;
  return (
    <>
      <button
        type="button"
        disabled={readOnly}
        className="ml-2 text-xs font-normal normal-case text-brand-600 underline disabled:opacity-50"
        onClick={() => setOpen(true)}
      >
        Change
      </button>
      {open && (
        <ChangeCustomerDialog
          open
          onClose={() => setOpen(false)}
          invoice={invoice}
          onNextStep={(s) => {
            if (s === "REVERT_TO_DRAFT") onRevert((reverted) => setReopen(reverted));
            else onVoid?.();
          }}
          plainVoid={!!onVoid}
          onUnvoid={onUnvoid}
          onReopen={onReopen}
          canMoveSent={canMoveSent}
          onGiveCredit={
            invoiceTakesCredit(invoice.status) && (modes.products || modes.amount)
              ? () => setGiveCredit(true)
              : undefined
          }
        />
      )}
      {giveCredit && invoice.customer && (
        <CreditMemoForm
          open
          onClose={() => setGiveCredit(false)}
          onSuccess={() => setGiveCredit(false)}
          customer={{ id: invoice.customer.id, businessName: invoice.customer.businessName }}
          invoice={{
            id: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            orderId: invoice.orderId ?? null,
            status: invoice.status,
          }}
        />
      )}
    </>
  );
}

/** The edit page's "Customer" card (W-1850): where the user looked. Unsaved edits are never discarded silently. */
export function ChangeCustomerCard({
  invoice,
  dirty,
  onNextStep,
  onMoved,
}: {
  invoice: Pick<Invoice, "id" | "status" | "updatedAt" | "orderId" | "customer" | "payments">;
  dirty: boolean;
  onNextStep: (step: "REVERT_TO_DRAFT" | "VOID_INVOICE") => void;
  onMoved?: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const denied = useDeniedGroups().includes("FINANCE");
  const changeOn = useChangeCustomerOn();
  const role = useOptionalAuth()?.user?.role;
  if (denied || (!changeOn && role !== "SUPER_ADMIN") || invoice.status !== "DRAFT") return null;
  return (
    <Card title="Customer">
      <div className="flex items-center justify-between gap-3 text-sm text-navy">
        <span className="font-medium">{invoice.customer?.businessName ?? "—"}</span>
        <Button variant="secondary" size="sm" disabled={dirty} onClick={() => setOpen(true)}>
          Change
        </Button>
      </div>
      {dirty && <p className="mt-2 text-xs text-navy/70">Save your changes first.</p>}
      {open && (
        <ChangeCustomerDialog
          open
          onClose={() => setOpen(false)}
          invoice={invoice}
          onNextStep={onNextStep}
          onMoved={onMoved}
          canMoveSent={role === "TENANT_ADMIN"}
        />
      )}
    </Card>
  );
}
