"use client";

import * as React from "react";
import { roundMoney } from "@routeflow/pricing";
import { useRouter } from "next/navigation";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { useAuth } from "@/lib/auth-context";
import { useDuplicatePaymentWarning } from "@/lib/duplicate-payment-ref";
import { Paperclip, Wallet } from "lucide-react";
import { Button, Modal, useToast } from "@routeflow/ui/web";
import { fmt } from "@/lib/formatting";
import { useFocusReturn } from "@/lib/hooks/useFocusReturn";
import {
  useRecordPaymentStandalone,
  useUploadPaymentImage,
  type StandalonePaymentDto,
} from "@/lib/api/invoices";
import { allocationsOfPlan } from "@/lib/api/payment-preview";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import {
  PaymentPlanSection,
  handlePlanSaveError,
  planBlocked,
  shownPlan,
  usePaymentPlanForm,
} from "@/components/PaymentPlanSection";
import { tenantTodayIso, useResyncOnZone, useTenantTimeZone } from "@/lib/tenant-timezone";
import {
  PAYMENT_PHOTO_LATER_COPY,
  finishFoundPayment,
  forgetPaymentProof,
  rememberPaymentProof,
  paymentKeyScope,
  usePaymentSubmitKey,
} from "@/lib/payment-submit-key";
import { usePaymentStatusCheck } from "@/lib/use-payment-status-check";
import { PaymentStatusCheck } from "@/components/PaymentStatusCheck";
import { RECORD_ANYWAY_LABEL, canRecordAnyway, staffMay } from "@routeflow/types";
import { PAYMENT_STATUS_COPY } from "@routeflow/types/payment-submit-key";
import { type PaymentCheckFields, type SelectablePaymentMethod } from "@/lib/payment-methods";
import { PaymentMethodPicker, checkFieldsOf } from "@/components/PaymentMethodPicker";

const fieldCls =
  "w-full rounded-lg border border-surface-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500";

const BANK_DATE_LABEL = "Money received in bank";
const BANK_DATE_HELP =
  "When the funds actually landed in your account — e.g. a post-dated check's clearing date. Leave blank if unknown.";

export interface CustomerRecordPaymentModalProps {
  customerId: string;
  customerName?: string;
  onClose: () => void;
  /** `paid`: what a PAID save recorded (0 for a draft). */
  onSuccess?: (paid: number) => void;
  /** Where focus goes on close when the control that opened the form is gone. */
  returnFocus?: () => HTMLElement | null;
  /**
   * Row 661: "Mark paid" from the New order Account strip. The amount starts at that invoice's balance and the invoice
   * is pinned there (W-1503: a focus is a pin, not a sort key); without SPLIT_PAYMENT_BY_HAND the form pays that one
   * invoice. An id that is not among the open invoices is ignored (no amount is invented).
   */
  focusInvoiceId?: string;
  /** P-30 Follow up: pay only these invoices (the rows the person ticked), oldest first. */
  invoiceIds?: string[];
  /** W-2858: what was already typed on another form; its amount wins over the focused invoice's balance. */
  start?: PaymentStart;
}

export interface PaymentStart {
  amount: string;
  method: SelectablePaymentMethod;
  paidAt: string;
  settledAt: string;
  reference: string;
  notes: string;
  check?: PaymentCheckFields;
  file?: File | null;
}

/**
 * The customer-level AR entry point (PR-E WP4). It records through the same endpoint and DTO as the finance payments
 * page (`useRecordPaymentStandalone`; the writer books any excess as credit, never an error). W-1503 A5 (= M1-09 +
 * M1-11): the invoice table is the server's plan (POST /invoices/payments/preview), a typed amount is a pin, the save
 * sends each row's shown balance as `seenBalance`, and a 409 with a fresh plan redraws in place.
 */
export function CustomerRecordPaymentModal({
  customerId,
  customerName,
  onClose,
  onSuccess,
  returnFocus,
  focusInvoiceId,
  invoiceIds,
  start,
}: CustomerRecordPaymentModalProps) {
  const { toast } = useToast();
  const router = useRouter();
  const focusReturn = useFocusReturn(returnFocus, { focusFirst: true });
  const { user } = useAuth();
  const record = useRecordPaymentStandalone();
  const keyScope = paymentKeyScope.standalone(customerId);
  // SA-824: one Idempotency-Key per open, kept across a Cancel -> reopen while the outcome is unknown
  const paymentKey = usePaymentSubmitKey(true, keyScope);
  const uploadPaymentImage = useUploadPaymentImage({ localErrorToast: true });
  // A found payment's photo: no error reaches this page, so the app-wide message says why it failed.
  const uploadFoundImage = useUploadPaymentImage();
  // SA-824: an unknown outcome offers "Check payment status"; found closes like a 2xx, and attaches the
  // selected proof photo to the found payment (the same upload the 2xx path runs).
  const statusCheck = usePaymentStatusCheck(paymentKey, async (payment) => {
    const photo = await finishFoundPayment<File>(keyScope, payment, (paymentId, f) =>
      uploadFoundImage.mutateAsync({ paymentId, file: f }),
    );
    toast(
      photo === "later"
        ? { title: PAYMENT_PHOTO_LATER_COPY, variant: "info" }
        : { title: PAYMENT_STATUS_COPY.recorded, variant: "success" },
    );
    if (photo === "failed") {
      toast({
        title: "Payment saved, image upload failed",
        description: "You can attach it later from the payment detail page.",
        variant: "error",
      });
    }
    onSuccess?.(Number(totalAmount) || 0);
    onClose();
  });
  const [totalAmount, setTotalAmount] = React.useState(start?.amount ?? "");
  const [bankCharges, setBankCharges] = React.useState("");
  const zone = useTenantTimeZone(); // SA-943: the business's today, not the UTC day
  const [paidAt, setPaidAt] = React.useState(() => start?.paidAt || tenantTodayIso(zone));
  useResyncOnZone(zone, tenantTodayIso, paidAt, setPaidAt);
  const [settledAt, setSettledAt] = React.useState(start?.settledAt ?? "");
  const [method, setMethod] = React.useState<SelectablePaymentMethod>(start?.method ?? "CASH");
  const [check, setCheck] = React.useState<PaymentCheckFields>(start?.check ?? {});
  const [reference, setReference] = React.useState(start?.reference ?? "");
  const [notes, setNotes] = React.useState(start?.notes ?? "");
  const [file, setFile] = React.useState<File | null>(start?.file ?? null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  // W-2931: the form keeps the focus inside, so the duplicate refusal's "Record anyway" is offered in it too,
  // for the method and reference (a check's number) that were refused
  const [anyway, setAnyway] = React.useState<{ status: "DRAFT" | "PAID"; of: string } | null>(null);
  const refOf = JSON.stringify([method, method === "CHECK" ? check.checkNumber : reference]);
  const duplicate = useDuplicatePaymentWarning(customerId); // W-2931: opening takes the old message away

  // W-1503 A5: the plan is the server's. Typed amounts are pins; the rest spreads oldest first unless switched off.
  const deniedGroups = useDeniedGroups();
  const mayHand = staffMay(user?.role, "SPLIT_PAYMENT_BY_HAND", deniedGroups);
  const form = usePaymentPlanForm({
    customerId,
    totalAmount,
    mayHand,
    maySend: !deniedGroups.includes("FINANCE"), // the send door is FINANCE-gated
    scopeInvoiceIds: invoiceIds,
    // W-2139: without the grant a focus is a server "first invoice" (never dropped on an amount edit); grant holders pin it.
    firstInvoiceId: !invoiceIds && !mayHand ? focusInvoiceId : undefined,
  });
  const { plan, request, excess, setPins } = form;

  // Row 661: once the first plan lands, the amount starts at the focused invoice's balance (a later edit is the user's).
  const focusSeeded = React.useRef(false);
  const focusPin = React.useRef<{ id: string; value: string } | null>(null);
  React.useEffect(() => {
    if (focusSeeded.current || !focusInvoiceId || !plan) return;
    focusSeeded.current = true;
    const focus = plan.rows.find((r) => r.invoiceId === focusInvoiceId);
    if (!focus) return;
    if (!start?.amount) setTotalAmount(String(focus.balanceBefore));
    if (mayHand) {
      // W-2858: a balance raised meanwhile never takes more than was received
      const value = String(
        start?.amount
          ? Math.min(focus.balanceBefore, roundMoney(Number(start.amount)))
          : focus.balanceBefore,
      );
      focusPin.current = { id: focus.invoiceId, value };
      setPins({ [focus.invoiceId]: value });
    }
  }, [plan, focusInvoiceId, mayHand, setPins, start]);

  const { total } = form;
  const blocked = planBlocked(form) || statusCheck.unknown;

  const handleSave = async (status: "DRAFT" | "PAID", recordAnyway = false) => {
    if (paymentKey.hasUnknown()) return; // SA-824: the status check comes before any new attempt
    if (!total || total <= 0) {
      toast({ title: "Enter a valid amount", variant: "error" });
      return;
    }
    // The save sends the current answer itself (ready: nothing newer is loading), never a plan from an earlier render.
    const shown = shownPlan(form);
    if (blocked || !shown) return;
    setAnyway(null);
    // W-2931: a new save takes the old message away, so its button cannot record the same money again
    duplicate.drop();
    // X1: bind TMethod to web's enterable subset at the use site.
    const dto: StandalonePaymentDto<SelectablePaymentMethod> = {
      customerId,
      totalAmount: roundMoney(total),
      method,
      paidAt,
      settledAt: settledAt || undefined,
      bankCharges: bankCharges ? parseFloat(bankCharges) : undefined,
      ...checkFieldsOf(check),
      reference: method === "CHECK" ? undefined : reference || undefined,
      notes: notes || undefined,
      status,
      ...(recordAnyway ? { recordAnyway: true } : {}),
      allocations: allocationsOfPlan(shown),
      ...(request.scopeInvoiceIds ? { scopeInvoiceIds: request.scopeInvoiceIds } : {}),
      ...(request.firstInvoiceId ? { firstInvoiceId: request.firstInvoiceId } : {}),
    };
    rememberPaymentProof(keyScope, file); // so a status check that finds the payment can attach it
    try {
      const res = await record.mutateAsync({ ...dto, submitKey: paymentKey });
      forgetPaymentProof(keyScope);
      // Only a paid save settles it; a draft payment leaves the invoice sent and unpaid (the close toast says so).
      if (status === "PAID")
        for (const m of form.finishMarked()) {
          toast({
            title: `${m.number} was issued without an email`,
            variant: "info",
            action: {
              label: `Open ${m.number} to email it`,
              onClick: () => router.push(`/invoices/${m.id}`),
            },
          });
        }
      // Best-effort: the payment already succeeded — an image-upload failure
      // must never look like the payment itself failed.
      const createdPaymentId = res.payments[0]?.id;
      toast({
        title: `Payment ${status === "DRAFT" ? "saved as draft" : "recorded"}`,
        variant: "success",
        // M1-03: "what did it pay for?" is one click: the receipt of the payment just written.
        ...(createdPaymentId
          ? {
              duration: 8000,
              action: {
                label: "View receipt",
                onClick: () => router.push(`/finance/payments/${createdPaymentId}`),
              },
            }
          : {}),
      });
      if (file && createdPaymentId) {
        try {
          await uploadPaymentImage.mutateAsync({ paymentId: createdPaymentId, file });
        } catch (err) {
          toast({
            title: "Payment saved, image upload failed",
            description: `${genericToastCopy(err)} You can attach it later from the payment detail page.`,
            variant: "error",
          });
        }
      }
      onSuccess?.(status === "PAID" ? total : 0);
      onClose();
    } catch (err: unknown) {
      // M1-09: balances or open invoices moved since the preview; a hand split refused (W-1503 A3).
      if (handlePlanSaveError(form, err, toast)) return;
      // Row 498: a duplicate reference names the existing payment; staff may "Record anyway".
      if (duplicate.warn(err, user?.role, () => void handleSave(status, true))) {
        if (canRecordAnyway(user?.role)) setAnyway({ status, of: refOf });
        return;
      }
      toast({
        title: "Failed to record payment",
        description: genericToastCopy(err),
        variant: "error",
      });
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`Record payment${customerName ? ` — ${customerName}` : ""}`}
      titleIcon={<Wallet className="h-5 w-5 text-brand-500" />}
      description="Money already received. This does not charge a card."
      className="max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl rounded-2xl [&>div:first-child]:border-b [&>div:first-child]:border-surface-border [&>div:first-child]:pb-4 [&>div:last-child]:mt-2 [&_h2+p]:mt-0 [&_h2+p]:text-xs [&_h2]:text-base"
      {...focusReturn}
      onInteractOutside={(e) => e.preventDefault()} // a stray press never drops what was typed
      onEscapeKeyDown={(e) => {
        if (record.isPending) e.preventDefault(); // as Cancel: off while the save is pending
      }}
      footer={
        <div className="flex w-full flex-col gap-2">
          <PaymentStatusCheck status={statusCheck} />
          {anyway?.of === refOf && (
            <Button
              variant="secondary"
              onClick={() => void handleSave(anyway.status, true)}
              loading={record.isPending}
              // off whenever that save is off, so a press is never silent
              disabled={blocked || (anyway.status === "DRAFT" && excess > 0.001)}
            >
              {RECORD_ANYWAY_LABEL}
            </Button>
          )}
          <div className="flex items-center justify-end gap-3">
            <Button variant="secondary" onClick={onClose} disabled={record.isPending}>
              Cancel
            </Button>
            <Button
              variant="secondary"
              onClick={() => void handleSave("DRAFT")}
              loading={record.isPending}
              // B1385: a draft cannot carry a leftover (it would become spendable credit)
              disabled={blocked || excess > 0.001}
              title={excess > 0.001 ? "Allocate the full amount to save as a draft" : undefined}
            >
              Save as draft
            </Button>
            <Button
              onClick={() => void handleSave("PAID")}
              loading={record.isPending}
              disabled={blocked}
            >
              Save as paid
            </Button>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy">Amount Received *</label>
            <input
              type="number"
              step="0.01"
              min="0"
              value={totalAmount}
              onChange={(e) => {
                setTotalAmount(e.target.value);
                // W-2134: the focus invoice only suggested the first amount; a new amount spreads oldest first again.
                const seeded = focusPin.current;
                focusPin.current = null;
                if (seeded)
                  setPins((prev) => {
                    const { [seeded.id]: kept, ...rest } = prev;
                    return kept === seeded.value ? rest : prev;
                  });
              }}
              placeholder="0.00"
              className={fieldCls}
            />
            {start && form.ready && !form.refusal && excess > 0.001 && (
              <p className="mt-1 text-xs text-navy/70">{fmt(excess)} will be kept as credit.</p>
            )}
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy">Bank Charges</label>
            <input
              type="number"
              step="0.01"
              min="0"
              value={bankCharges}
              onChange={(e) => setBankCharges(e.target.value)}
              placeholder="0.00"
              className={fieldCls}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-sm font-medium text-navy">Payment Date *</label>
            <input
              type="date"
              value={paidAt}
              onChange={(e) => setPaidAt(e.target.value)}
              className={fieldCls}
            />
            <label className="mb-1.5 mt-3 block text-sm font-medium text-navy/60">
              {BANK_DATE_LABEL}
            </label>
            <input
              type="date"
              value={settledAt}
              onChange={(e) => setSettledAt(e.target.value)}
              className={fieldCls}
            />
            <p className="mt-1 text-xs text-navy/50">{BANK_DATE_HELP}</p>
          </div>
          <PaymentMethodPicker
            method={method}
            onMethodChange={setMethod}
            check={check}
            onCheckChange={setCheck}
            storedMethod={start?.method}
            applyDefault={!start} // a carried method was already chosen
            customerId={customerId}
            settled={!!reference || record.isPending}
          />
          {method !== "CHECK" && (
            <div>
              <label className="mb-1.5 block text-sm font-medium text-navy">Reference #</label>
              <input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="Transaction ID…"
                className={fieldCls}
              />
            </div>
          )}
          <div className="sm:col-span-2">
            <label className="mb-1.5 block text-sm font-medium text-navy">Notes (internal)</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              className={`${fieldCls} resize-none`}
              placeholder="Internal notes…"
            />
          </div>
          <div className="sm:col-span-2">
            <label className="mb-1.5 block text-sm font-medium text-navy">
              Attach image (optional)
            </label>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
            {file ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-raised px-3 py-2 text-sm text-navy">
                <span className="flex min-w-0 items-center gap-1.5">
                  <Paperclip className="h-3.5 w-3.5 shrink-0 text-navy/70" />
                  <span className="truncate">{file.name}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setFile(null)}
                  className="shrink-0 text-navy/50 transition-colors hover:text-danger"
                  title="Remove attachment"
                >
                  ×
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-surface-border bg-white px-3 py-2 text-sm text-navy/70 transition-colors hover:bg-surface-raised"
              >
                <Paperclip className="h-3.5 w-3.5" />
                Attach receipt / check photo
              </button>
            )}
          </div>
        </div>

        {/* Invoice allocation: the server's plan (W-1503 A5) */}
        <PaymentPlanSection form={form} />
      </div>
    </Modal>
  );
}
