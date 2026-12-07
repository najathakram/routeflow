"use client";

import * as React from "react";
import { Search, X } from "lucide-react";
import { Button, Card, Modal, useToast } from "@routeflow/ui/web";
import {
  API_ERROR_CODES,
  INVOICE_CUSTOMER_MOVE_SENT_NOTICE,
  MAX_INVOICE_CUSTOMER_MOVE_REASON,
  invoiceCustomerMoveNotice,
  type InvoiceCustomerMoveNextStep,
} from "@routeflow/types";
import { useCustomers } from "@/lib/api/customers";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { useChangeInvoiceCustomer, type Invoice } from "@/lib/api/invoices";

/**
 * W-1850: "Change" beside Bill To. A DRAFT invoice moves to the picked customer; a sent one shows why it cannot and offers
 * Revert to draft first (owner: two steps). Prices stay as they are, so the dialog says so. A refusal stays inside the
 * dialog with its next step, and the picked customer and the reason stay put.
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

function refusalOf(e: any): Refusal {
  const body = e?.response?.data ?? {};
  const message = typeof body.message === "string" ? body.message : "";
  return {
    message: message || "The customer could not be changed. Try again.",
    nextStep:
      body.code === API_ERROR_CODES.INVOICE_CUSTOMER_MOVE_REFUSED ? (body.nextStep ?? null) : null,
  };
}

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
}: {
  open: boolean;
  onClose: () => void;
  invoice: Pick<Invoice, "id" | "status" | "updatedAt" | "orderId" | "customer">;
  /** REVERT_TO_DRAFT and VOID_INVOICE hand back to the page, which owns those flows. */
  onNextStep: (step: "REVERT_TO_DRAFT" | "VOID_INVOICE") => void;
}) {
  const { toast } = useToast();
  const move = useChangeInvoiceCustomer();
  const [picked, setPicked] = React.useState<PickedCustomer | null>(null);
  const [term, setTerm] = React.useState("");
  const [debounced, setDebounced] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [refusal, setRefusal] = React.useState<Refusal | null>(null);
  const isDraft = invoice.status === "DRAFT";
  const oldName = invoice.customer?.businessName ?? "the old customer";

  React.useEffect(() => {
    const t = setTimeout(() => setDebounced(term), 300);
    return () => clearTimeout(t);
  }, [term]);
  React.useEffect(() => {
    if (open) return;
    setPicked(null);
    setTerm("");
    setDebounced("");
    setReason("");
    setRefusal(null);
  }, [open]);

  const { data } = useCustomers(
    { search: debounced || undefined, limit: 50 },
    { enabled: open && isDraft },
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
      {
        id: invoice.id,
        customerId: target.id,
        expectedUpdatedAt: invoice.updatedAt,
        reason: reason.trim() || undefined,
      },
      {
        onSuccess: (moved) => {
          onClose();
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
                      .then(() => toast({ title: `Back to ${oldName}.`, variant: "success" }))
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
        onError: (e) => setRefusal(refusalOf(e)),
      },
    );
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Change customer"
      className="max-md:fixed max-md:inset-0 max-md:top-0 max-md:h-[100dvh] max-md:max-h-none max-md:max-w-none max-md:translate-y-0 max-md:rounded-none"
      footer={
        isDraft ? (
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
      {!isDraft ? (
        <div className="space-y-3 text-sm text-navy">
          <p>{INVOICE_CUSTOMER_MOVE_SENT_NOTICE}</p>
          {invoice.status === "SENT" ||
          invoice.status === "VIEWED" ||
          invoice.status === "OVERDUE" ? (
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
                          setDebounced("");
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
    </Modal>
  );
}

/** "Change" beside Bill To: FINANCE staff, on a DRAFT, SENT, VIEWED or OVERDUE invoice. */
export function ChangeCustomerAction({
  invoice,
  readOnly,
  onRevert,
  onVoid,
}: {
  invoice: Pick<Invoice, "id" | "status" | "updatedAt" | "orderId" | "customer">;
  readOnly: boolean;
  onRevert: () => void;
  onVoid: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const denied = useDeniedGroups().includes("FINANCE");
  if (denied || !["DRAFT", "SENT", "VIEWED", "OVERDUE"].includes(invoice.status)) return null;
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
}: {
  invoice: Pick<Invoice, "id" | "status" | "updatedAt" | "orderId" | "customer">;
  dirty: boolean;
  onNextStep: (step: "REVERT_TO_DRAFT" | "VOID_INVOICE") => void;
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
        />
      )}
    </Card>
  );
}
