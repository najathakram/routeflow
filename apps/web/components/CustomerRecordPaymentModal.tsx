"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { useAuth } from "@/lib/auth-context";
import { toastDuplicatePaymentRef } from "@/lib/duplicate-payment-ref";
import { Paperclip, Wallet } from "lucide-react";
import { Button, useToast } from "@routeflow/ui/web";
import {
  useRecordPaymentStandalone,
  useUploadPaymentImage,
  type StandalonePaymentDto,
} from "@/lib/api/invoices";
import {
  allocationsOfPlan,
  isPlanConflict,
  usePaymentPreview,
  useRedrawFromConflict,
  type PaymentPreviewRequest,
} from "@/lib/api/payment-preview";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { apiErrorCodeOf } from "@/lib/api/billing";
import { useDebounce } from "@/lib/hooks/useDebounce";
import { PaymentPlanTable } from "@/components/PaymentPlanTable";
import { fmt } from "@/lib/formatting";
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
import { API_ERROR_CODES, CREDIT_WORDS, staffMay, type PaymentPreviewPlan } from "@routeflow/types";
import { PAYMENT_STATUS_COPY } from "@routeflow/types/payment-submit-key";
import { roundMoney } from "@routeflow/pricing";
import {
  SELECTABLE_PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
  type SelectablePaymentMethod,
} from "@/lib/payment-methods";

const fieldCls =
  "w-full rounded-lg border border-surface-border px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500";

const BANK_DATE_LABEL = "Money received in bank";
const BANK_DATE_HELP =
  "When the funds actually landed in your account — e.g. a post-dated check's clearing date. Leave blank if unknown.";

const NO_HAND_SPLIT_COPY = "Amounts follow oldest invoice first. Ask an admin to change this.";

export interface CustomerRecordPaymentModalProps {
  customerId: string;
  customerName?: string;
  onClose: () => void;
  onSuccess?: () => void;
  /**
   * Row 661: "Mark paid" from the New order Account strip. The amount starts at that invoice's balance and the invoice
   * is pinned there (W-1503: a focus is a pin, not a sort key); without SPLIT_PAYMENT_BY_HAND the form pays that one
   * invoice. An id that is not among the open invoices is ignored (no amount is invented).
   */
  focusInvoiceId?: string;
  /** P-30 Follow up: pay only these invoices (the rows the person ticked), oldest first. */
  invoiceIds?: string[];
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
  focusInvoiceId,
  invoiceIds,
}: CustomerRecordPaymentModalProps) {
  const { toast } = useToast();
  const router = useRouter();
  const { user } = useAuth();
  const record = useRecordPaymentStandalone();
  const keyScope = paymentKeyScope.standalone(customerId);
  // SA-824: one Idempotency-Key per open, kept across a Cancel -> reopen while the outcome is unknown
  const paymentKey = usePaymentSubmitKey(true, keyScope);
  const uploadPaymentImage = useUploadPaymentImage();
  // SA-824: an unknown outcome offers "Check payment status"; found closes like a 2xx, and attaches the
  // selected proof photo to the found payment (the same upload the 2xx path runs).
  const statusCheck = usePaymentStatusCheck(paymentKey, async (payment) => {
    const photo = await finishFoundPayment<File>(keyScope, payment, (paymentId, f) =>
      uploadPaymentImage.mutateAsync({ paymentId, file: f }),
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
    onSuccess?.();
    onClose();
  });
  const [totalAmount, setTotalAmount] = React.useState("");
  const [bankCharges, setBankCharges] = React.useState("");
  const zone = useTenantTimeZone(); // SA-943: the business's today, not the UTC day
  const [paidAt, setPaidAt] = React.useState(() => tenantTodayIso(zone));
  useResyncOnZone(zone, tenantTodayIso, paidAt, setPaidAt);
  const [settledAt, setSettledAt] = React.useState("");
  const [method, setMethod] = React.useState<SelectablePaymentMethod>("CASH");
  const [reference, setReference] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const [file, setFile] = React.useState<File | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement>(null);

  // W-1503 A5: the plan is the server's. Typed amounts are pins; the rest spreads oldest first unless switched off.
  const deniedGroups = useDeniedGroups();
  const mayHand = staffMay(user?.role, "SPLIT_PAYMENT_BY_HAND", deniedGroups);
  const [pins, setPins] = React.useState<Record<string, string>>({});
  const [fillRest, setFillRest] = React.useState(true);
  const typed = React.useMemo(() => ({ totalAmount, pins }), [totalAmount, pins]);
  const settledInput = useDebounce(typed, 250);
  const request: PaymentPreviewRequest = {
    customerId,
    totalAmount: roundMoney(Math.max(0, parseFloat(settledInput.totalAmount) || 0)),
    pinned: Object.entries(settledInput.pins).map(([invoiceId, v]) => ({
      invoiceId,
      amount: roundMoney(parseFloat(v) || 0),
    })),
    fillRest: mayHand ? fillRest : true,
    scopeInvoiceIds: invoiceIds ?? (focusInvoiceId && !mayHand ? [focusInvoiceId] : undefined),
  };
  const preview = usePaymentPreview(request);
  const redraw = useRedrawFromConflict();
  // The last plan that could be made stays on screen under a refusal (a pin above its balance, pins over the total).
  const [plan, setPlan] = React.useState<PaymentPreviewPlan | null>(null);
  React.useEffect(() => {
    if (preview.data?.ok) setPlan(preview.data);
  }, [preview.data]);
  const refusal = preview.data && !preview.data.ok ? preview.data : null;
  // A save sends the plan of exactly what is on screen: never while a newer one is still loading.
  const ready =
    !!preview.data && !preview.isFetching && !preview.isPlaceholderData && settledInput === typed;

  // Row 661: once the first plan lands, the amount starts at the focused invoice's balance (a later edit is the user's).
  const focusSeeded = React.useRef(false);
  React.useEffect(() => {
    if (focusSeeded.current || !focusInvoiceId || !plan) return;
    focusSeeded.current = true;
    const focus = plan.rows.find((r) => r.invoiceId === focusInvoiceId);
    if (!focus) return;
    setTotalAmount(String(focus.balanceBefore));
    if (mayHand) setPins({ [focus.invoiceId]: String(focus.balanceBefore) });
  }, [plan, focusInvoiceId, mayHand]);

  const total = parseFloat(totalAmount) || 0;
  const excess = plan?.excess ?? 0;
  const overTotal = refusal?.code === "PINS_OVER_TOTAL";
  const needsTwo = !!plan?.truncated && total > plan.placeable + 0.001;
  const blocked = !ready || !plan || !!refusal || needsTwo || statusCheck.unknown;
  const pin = (invoiceId: string, value: string) =>
    setPins((prev) => ({ ...prev, [invoiceId]: value }));

  const handleSave = async (status: "DRAFT" | "PAID", recordAnyway = false) => {
    if (paymentKey.hasUnknown()) return; // SA-824: the status check comes before any new attempt
    if (!total || total <= 0) {
      toast({ title: "Enter a valid amount", variant: "error" });
      return;
    }
    // The save sends the current answer itself (ready: nothing newer is loading), never a plan from an earlier render.
    const shown = preview.data?.ok ? preview.data : null;
    if (blocked || !shown) return;
    // X1: bind TMethod to web's enterable subset at the use site.
    const dto: StandalonePaymentDto<SelectablePaymentMethod> = {
      customerId,
      totalAmount: total,
      method,
      paidAt,
      settledAt: settledAt || undefined,
      bankCharges: bankCharges ? parseFloat(bankCharges) : undefined,
      reference: reference || undefined,
      notes: notes || undefined,
      status,
      ...(recordAnyway ? { recordAnyway: true } : {}),
      allocations: allocationsOfPlan(shown),
      ...(request.scopeInvoiceIds ? { scopeInvoiceIds: request.scopeInvoiceIds } : {}),
    };
    rememberPaymentProof(keyScope, file); // so a status check that finds the payment can attach it
    try {
      const res = await record.mutateAsync({ ...dto, submitKey: paymentKey });
      forgetPaymentProof(keyScope);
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
        } catch {
          toast({
            title: "Payment saved, image upload failed",
            description: "You can attach it later from the payment detail page.",
            variant: "error",
          });
        }
      }
      onSuccess?.();
      onClose();
    } catch (err: unknown) {
      // M1-09: balances or open invoices moved since the preview. Nothing was recorded; the table redraws in place.
      if (isPlanConflict(err)) {
        redraw(request, err);
        toast({
          title: "The balances changed",
          description: "Nothing was recorded. Check the updated amounts and save again.",
          variant: "info",
        });
        return;
      }
      if (apiErrorCodeOf(err) === API_ERROR_CODES.HAND_ALLOCATION_NOT_ALLOWED) {
        toast({ title: "Payment not recorded", description: NO_HAND_SPLIT_COPY, variant: "error" });
        return;
      }
      // Row 498: a duplicate reference names the existing payment; staff may "Record anyway".
      if (toastDuplicatePaymentRef(err, toast, user?.role, () => void handleSave(status, true)))
        return;
      toast({
        title: "Failed to record payment",
        description: genericToastCopy(err),
        variant: "error",
      });
    }
  };

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/40 p-4">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-modal">
        <div className="flex items-center justify-between border-b border-surface-border px-6 py-4">
          <div className="flex items-center gap-2">
            <Wallet className="h-5 w-5 text-brand-500" />
            <div>
              <h2 className="text-base font-semibold text-navy">
                Record payment{customerName ? ` — ${customerName}` : ""}
              </h2>
              <p className="text-xs text-navy/70">
                Money already received. This does not charge a card.
              </p>
            </div>
          </div>
          <button onClick={onClose} className="text-navy/70 hover:text-navy text-xl">
            ×
          </button>
        </div>
        <div className="overflow-y-auto px-6 py-4 space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="mb-1.5 block text-sm font-medium text-navy">
                Amount Received *
              </label>
              <input
                type="number"
                step="0.01"
                min="0"
                value={totalAmount}
                onChange={(e) => setTotalAmount(e.target.value)}
                placeholder="0.00"
                className={fieldCls}
              />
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
            <div>
              <label className="mb-1.5 block text-sm font-medium text-navy">Payment method *</label>
              <select
                value={method}
                onChange={(e) => setMethod(e.target.value as SelectablePaymentMethod)}
                className={fieldCls}
              >
                {SELECTABLE_PAYMENT_METHODS.map((m) => (
                  <option key={m} value={m}>
                    {PAYMENT_METHOD_LABELS[m]}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-navy">Reference #</label>
              <input
                type="text"
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                placeholder="Check #, transaction ID…"
                className={fieldCls}
              />
            </div>
            <div className="col-span-2">
              <label className="mb-1.5 block text-sm font-medium text-navy">Notes (internal)</label>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={2}
                className={`${fieldCls} resize-none`}
                placeholder="Internal notes…"
              />
            </div>
            <div className="col-span-2">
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
          <div>
            <div className="mb-2 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-navy">Apply to Invoices</h3>
              {mayHand && (
                <button
                  type="button"
                  onClick={() => setPins({})}
                  className="text-xs text-brand-500 hover:underline"
                >
                  Clear
                </button>
              )}
            </div>
            {mayHand ? (
              <label className="mb-2 flex items-center gap-2 text-sm text-navy">
                <input
                  type="checkbox"
                  checked={fillRest}
                  onChange={(e) => setFillRest(e.target.checked)}
                />
                Spread the rest oldest first
              </label>
            ) : (
              <p className="mb-2 text-xs text-navy/70">{NO_HAND_SPLIT_COPY}</p>
            )}
            {preview.isError && !plan ? (
              <p className="text-sm text-danger">
                Could not load the open invoices.{" "}
                <button type="button" onClick={() => void preview.refetch()} className="underline">
                  Try again
                </button>
              </p>
            ) : !plan ? (
              <p className="text-sm text-navy/70">Loading open invoices…</p>
            ) : plan.rows.length === 0 ? (
              <p className="text-sm text-navy/70 italic">No unpaid invoices for this customer.</p>
            ) : (
              <PaymentPlanTable
                plan={plan}
                pins={pins}
                mayHand={mayHand}
                onPin={pin}
                refusedInvoiceId={
                  refusal?.code === "PIN_OVER_BALANCE" ? refusal.invoiceId : undefined
                }
              />
            )}
            {plan?.unconfirmed.map((u) => (
              <p key={u.paymentId} className="mt-1 text-xs text-navy/60">
                A {u.status.toLowerCase()} payment of {fmt(u.amount)} on{" "}
                {plan.rows.find((r) => r.invoiceId === u.invoiceId)?.invoiceNumber} is not counted
                yet.
              </p>
            ))}
            {needsTwo && plan && (
              <p className="mt-2 text-sm font-medium text-danger">
                More open invoices than one payment can list. Record this as two payments: up to{" "}
                {fmt(plan.placeable)} now, the rest after.
              </p>
            )}
            <div className="mt-3 space-y-1 text-sm text-right">
              <div className="flex justify-between text-navy/70">
                <span>Allocated:</span>
                <span>{fmt(plan?.allocated ?? 0)}</span>
              </div>
              <div className="flex justify-between text-navy/70">
                <span>Total received:</span>
                <span>{fmt(total)}</span>
              </div>
              {overTotal ? (
                <div className="flex justify-between font-medium text-danger">
                  <span>⚠ The amounts you set add up to more than the amount received</span>
                </div>
              ) : (
                excess > 0.001 && (
                  <div className="flex justify-between font-medium text-amber-600">
                    <span>⚠ {CREDIT_WORDS.kept}:</span>
                    <span>{fmt(excess)}</span>
                  </div>
                )
              )}
            </div>
          </div>
        </div>

        <div className="px-6 pb-2">
          <PaymentStatusCheck status={statusCheck} />
        </div>
        <div className="flex items-center justify-end gap-3 border-t border-surface-border px-6 py-4">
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
    </div>
  );
}
