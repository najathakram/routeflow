"use client";

import * as React from "react";
import { Search, X } from "lucide-react";
import { Button, Card, Modal, useToast } from "@routeflow/ui/web";
import {
  API_ERROR_CODES,
  INVOICE_CUSTOMER_MOVE_COPY,
  INVOICE_CUSTOMER_MOVE_SENT_NOTICE,
  MAX_INVOICE_CUSTOMER_MOVE_REASON,
  INVOICE_CUSTOMER_MOVE_VOID_FILED_PERIOD_COPY,
  invoiceCustomerMoveInactiveMessage,
  invoiceCustomerMoveNotice,
  invoiceCustomerMoveVoidMoved,
  invoiceCustomerMoveVoidNotice,
  invoiceCustomerMoveVoidReopened,
  unvoidAmendedPeriodNote,
  type InvoiceCustomerMoveNextStep,
  type InvoiceCustomerMoveRefusal,
} from "@routeflow/types";
import { useCustomers } from "@/lib/api/customers";
import { useDebounce } from "@/lib/hooks/useDebounce";
import { isOpenInvoiceStatus } from "@/lib/open-invoice-status";
import { useRestrictionWarningRetry } from "@/lib/use-restriction-warning-retry";
import type { IdWithAck } from "@/lib/api/restriction-warning";
import { unvoidRefusalCopy } from "@/lib/unvoid-refusal-copy";
import { writtenOffLockedCopy } from "@/lib/written-off-locked";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useChangeInvoiceCustomer, type Invoice } from "@/lib/api/invoices";

/**
 * W-1850: "Change" beside Bill To. A DRAFT invoice moves to the picked customer; a sent one shows why it cannot and offers
 * Revert to draft first (owner: two steps). Prices stay as they are, so the dialog says so. A refusal stays inside the
 * dialog with its next step, and the picked customer and the reason stay put.
 * W-1909: a VOID invoice moves too and stays void; the dialog then stays open on "Moved to {new}. It's still void." with
 * Unvoid now (the page's own unvoid call) and Done.
 */
interface PickedCustomer {
  id: string;
  businessName: string;
  contactName?: string | null;
}
interface Refusal {
  message: string;
  nextStep: InvoiceCustomerMoveNextStep | null;
}

/** SENT, VIEWED and OVERDUE: issued with nothing paid, so Revert to draft is the step before a move (PARTIAL has payments). */
const revertable = (status: string) => isOpenInvoiceStatus(status) && status !== "PARTIAL";

/** The words this screen owns for an unvoid refusal by code, never the server's raw message (B986). */
function unvoidCodeCopy(e: any): string {
  const code = e?.response?.data?.code;
  if (code === API_ERROR_CODES.ORDER_CUSTOMER_CHANGED)
    return "This invoice's order now belongs to another customer. Change this invoice's customer to match, then unvoid.";
  if (code === API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY)
    return "This invoice changed while you were working. Reload it, check the customer, then unvoid.";
  if (code === API_ERROR_CODES.UNVOID_ORDER_CANCELLED)
    return "This invoice's order was cancelled, so the invoice can't be restored. Create a new invoice instead.";
  return "Could not unvoid. Try again.";
}

function refusalOf(e: any, status?: string, targetName?: string): Refusal {
  const body = e?.response?.data ?? {};
  // The words come from the shared copy table keyed by the refusal reason, never from the server's raw message (B986).
  let copy: { message: string; nextStep: InvoiceCustomerMoveNextStep | null } | undefined =
    body.code === API_ERROR_CODES.INVOICE_CUSTOMER_MOVE_REFUSED
      ? INVOICE_CUSTOMER_MOVE_COPY[body.reason as InvoiceCustomerMoveRefusal]
      : undefined;
  const isVoid = status === "VOID";
  if (isVoid && body.reason === "FILED_PERIOD") copy = INVOICE_CUSTOMER_MOVE_VOID_FILED_PERIOD_COPY;
  if (body.reason === "TARGET_INACTIVE" && targetName && copy)
    copy = { ...copy, message: invoiceCustomerMoveInactiveMessage(targetName) };
  return {
    message: copy?.message ?? "The customer could not be changed. Try again.",
    // A void invoice has no "void it" step left to offer.
    nextStep: isVoid && copy?.nextStep === "VOID_INVOICE" ? null : (copy?.nextStep ?? null),
  };
}

/**
 * The full-screen sheet under 768 px. The Modal base animates from (-50%,-48%); the sheet is pinned to the corner, so its
 * open and close slides start and end at 0 (R-2622) instead of sweeping in from the upper left.
 */
export const CHANGE_CUSTOMER_SHEET_CLASS =
  "max-md:fixed max-md:inset-0 max-md:top-0 max-md:h-[100dvh] max-md:max-h-none max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none max-md:data-[state=open]:slide-in-from-left-0 max-md:data-[state=open]:slide-in-from-top-0 max-md:data-[state=closed]:slide-out-to-left-0 max-md:data-[state=closed]:slide-out-to-top-0";

const STEP_LABEL: Record<InvoiceCustomerMoveNextStep, string> = {
  REVERT_TO_DRAFT: "Revert to draft",
  OPEN_ORDER: "Open the order",
  VOID_INVOICE: "Void this invoice",
};

export function ChangeCustomerDialog({
  open,
  onClose,
  invoice,
  onNextStep,
  onMoved,
  onUnvoid,
}: {
  open: boolean;
  onClose: () => void;
  invoice: Pick<Invoice, "id" | "status" | "updatedAt" | "orderId" | "customer">;
  /** REVERT_TO_DRAFT and VOID_INVOICE hand back to the page, which owns those flows. */
  onNextStep: (step: "REVERT_TO_DRAFT" | "VOID_INVOICE") => void;
  /** After a move lands: the page re-reads the invoice (new token, the new customer's price hints). */
  onMoved?: () => void;
  /** W-1909: the page's own unvoid call, for "Unvoid now" after a void invoice moved. */
  onUnvoid?: (v: IdWithAck) => Promise<unknown>;
}) {
  const { toast } = useToast();
  const move = useChangeInvoiceCustomer();
  const rw = useRestrictionWarningRetry(); // the new customer's selling restrictions: warn, acknowledge, resend
  const [picked, setPicked] = React.useState<PickedCustomer | null>(null);
  const [term, setTerm] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [refusal, setRefusal] = React.useState<Refusal | null>(null);
  /** W-1909: after a VOID move the dialog stays on its result (moved, then reopened) whatever the invoice reads next. */
  const [phase, setPhase] = React.useState<{
    kind: "moved" | "reopened";
    name: string;
    note?: string | null;
  } | null>(null);
  const [unvoiding, setUnvoiding] = React.useState(false);
  const isVoid = invoice.status === "VOID";
  const canMove = invoice.status === "DRAFT" || isVoid;
  const oldName = invoice.customer?.businessName ?? "the old customer";

  const debounced = useDebounce(term, 300);
  React.useEffect(() => {
    if (open) return;
    setPicked(null);
    setTerm("");
    setReason("");
    setRefusal(null);
    setPhase(null);
    setUnvoiding(false);
  }, [open]);

  const { data } = useCustomers(
    { search: debounced || undefined, limit: 50, status: "ACTIVE" }, // an inactive customer cannot be billed (W-1909)
    { enabled: open && canMove },
  );
  const shown: PickedCustomer[] = (data?.data ?? []).filter(
    (c: PickedCustomer) => c.id !== invoice.customer?.id,
  );

  const step = (s: InvoiceCustomerMoveNextStep) => {
    if (s === "OPEN_ORDER") return;
    onClose();
    onNextStep(s);
  };

  const submit = () => {
    if (!picked) return;
    setRefusal(null);
    const target = picked;
    move.mutate(
      rw.attach({
        id: invoice.id,
        customerId: target.id,
        expectedUpdatedAt: invoice.updatedAt,
        reason: reason.trim() || undefined,
      }),
      {
        onSuccess: (moved) => {
          if (isVoid) {
            // Stays void: the dialog stays open on its result, with Unvoid now (W-1909).
            setPhase({ kind: "moved", name: target.businessName });
            onMoved?.();
            return;
          }
          onClose();
          onMoved?.();
          const back = invoice.customer?.id;
          toast({
            title: `Moved to ${target.businessName}.`,
            variant: "success",
            duration: 8000,
            action: back
              ? {
                  label: "Undo",
                  // mutateAsync: the dialog is unmounted by the time Undo is tapped, so per-call callbacks would not fire.
                  onClick: () =>
                    move
                      .mutateAsync({
                        id: invoice.id,
                        customerId: back,
                        expectedUpdatedAt: moved.updatedAt,
                      })
                      .then(() => {
                        onMoved?.(); // the page re-reads the invoice: its token moved again
                        toast({ title: `Back to ${oldName}.`, variant: "success" });
                      })
                      .catch((e) =>
                        toast({
                          title: "Could not undo",
                          description: refusalOf(e).message,
                          variant: "error",
                        }),
                      ),
                }
              : undefined,
          });
        },
        onError: (e) => {
          if (rw.handle(e, submit)) return;
          setRefusal(refusalOf(e, invoice.status, target.businessName));
        },
      },
    );
  };

  /** W-1909: unvoid the moved invoice now; the same acknowledgement flow as the page's own Unvoid. */
  const unvoidNow = () => {
    if (!onUnvoid || phase?.kind !== "moved") return;
    const name = phase.name;
    setRefusal(null);
    setUnvoiding(true);
    const run = (): Promise<unknown> =>
      onUnvoid(rw.attach(invoice.id))
        .then((res) => {
          setPhase({
            kind: "reopened",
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
            message: unvoidRefusalCopy(e) ?? writtenOffLockedCopy(e) ?? unvoidCodeCopy(e),
            nextStep: null,
          });
        })
        .finally(() => setUnvoiding(false));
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
            <Button variant="secondary" onClick={onClose} disabled={unvoiding}>
              Done
            </Button>
            {phase.kind === "moved" && onUnvoid ? (
              <Button variant="primary" onClick={unvoidNow} loading={unvoiding}>
                Unvoid now
              </Button>
            ) : null}
          </>
        ) : canMove ? (
          <>
            <Button variant="secondary" onClick={onClose} disabled={move.isPending}>
              Cancel
            </Button>
            <Button variant="primary" onClick={submit} disabled={!picked} loading={move.isPending}>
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
            {phase.kind === "moved"
              ? invoiceCustomerMoveVoidMoved(phase.name)
              : invoiceCustomerMoveVoidReopened(phase.name)}
          </p>
          {phase.note ? <p className="text-navy/70">{phase.note}</p> : null}
          {refusal && (
            <div
              role="alert"
              className="space-y-2 rounded-lg border border-danger/40 bg-danger/5 p-3"
            >
              <p>{refusal.message}</p>
            </div>
          )}
        </div>
      ) : !canMove ? (
        <div className="space-y-3 text-sm text-navy">
          <p>{INVOICE_CUSTOMER_MOVE_SENT_NOTICE}</p>
          {revertable(invoice.status) ? (
            <Button variant="secondary" size="sm" onClick={() => step("REVERT_TO_DRAFT")}>
              Revert to draft
            </Button>
          ) : null}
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
                onClick={() => setPicked(null)}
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
                    <li className="px-3 py-2 text-navy/70">No customers found.</li>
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
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-navy/70">Reason (optional)</span>
            <input
              type="text"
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
              <p>{refusal.message}</p>
              {refusal.nextStep === "OPEN_ORDER" && invoice.orderId ? (
                <a
                  className="inline-flex items-center text-brand-600 underline"
                  href={`/orders/${invoice.orderId}`}
                >
                  {STEP_LABEL.OPEN_ORDER}
                </a>
              ) : refusal.nextStep && refusal.nextStep !== "OPEN_ORDER" ? (
                <Button variant="secondary" size="sm" onClick={() => step(refusal.nextStep!)}>
                  {STEP_LABEL[refusal.nextStep]}
                </Button>
              ) : null}
            </div>
          )}
        </div>
      )}
      {rw.dialog}
    </Modal>
  );
}

/** "Change" beside Bill To: FINANCE staff, on a DRAFT, VOID, SENT, VIEWED or OVERDUE invoice. */
export function ChangeCustomerAction({
  invoice,
  readOnly,
  onRevert,
  onVoid,
  onUnvoid,
}: {
  invoice: Pick<Invoice, "id" | "status" | "updatedAt" | "orderId" | "customer">;
  readOnly: boolean;
  onRevert: () => void;
  onVoid: () => void;
  /** W-1909: the page's unvoid call, for "Unvoid now" after a void invoice moved. */
  onUnvoid?: (v: IdWithAck) => Promise<unknown>;
}) {
  const [open, setOpen] = React.useState(false);
  const denied = useDeniedGroups().includes("FINANCE");
  if (
    denied ||
    !(invoice.status === "DRAFT" || invoice.status === "VOID" || revertable(invoice.status))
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
          onNextStep={(s) => (s === "REVERT_TO_DRAFT" ? onRevert() : onVoid())}
          onUnvoid={onUnvoid}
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
  invoice: Pick<Invoice, "id" | "status" | "updatedAt" | "orderId" | "customer">;
  dirty: boolean;
  onNextStep: (step: "REVERT_TO_DRAFT" | "VOID_INVOICE") => void;
  onMoved?: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const denied = useDeniedGroups().includes("FINANCE");
  if (denied || invoice.status !== "DRAFT") return null;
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
        />
      )}
    </Card>
  );
}
