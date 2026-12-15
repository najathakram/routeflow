"use client";

import * as React from "react";
import { API_ERROR_CODES, CREDIT_WORDS, type PaymentPreviewPlan } from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import {
  isPlanConflict,
  usePaymentPreview,
  useRedrawFromConflict,
  type PaymentPreviewRequest,
} from "@/lib/api/payment-preview";
import { apiErrorCodeOf } from "@/lib/api/billing";
import { useDebounce } from "@/lib/hooks/useDebounce";
import { useToast } from "@routeflow/ui/web";
import { useSendInvoice } from "@/lib/api/invoices";
import { markSentErrorText } from "@/lib/order-error-text";
import { PaymentPlanTable } from "@/components/PaymentPlanTable";
import { fmt } from "@/lib/formatting";

export const NO_HAND_SPLIT_COPY =
  "Amounts follow oldest invoice first. Ask an admin to change this.";

/**
 * W-1503 A5 / A5c: the state of a customer record-payment form drawn from the server's plan
 * (POST /invoices/payments/preview), shared by `CustomerRecordPaymentModal` and the finance payments page. Typed
 * amounts are pins; the rest spreads oldest first unless switched off; the screen never orders or fills invoices.
 * `customerId` may change (the finance page picks it): a plan is only ever shown under the customer it was made for.
 */
export function usePaymentPlanForm({
  customerId,
  totalAmount,
  mayHand,
  scopeInvoiceIds,
  maySend = false,
}: {
  customerId: string;
  totalAmount: string;
  /** SPLIT_PAYMENT_BY_HAND */
  mayHand: boolean;
  scopeInvoiceIds?: string[];
  /** W-2158: may mark an unsent post-delivery invoice sent (the invoice send door, FINANCE). Hidden when false. */
  maySend?: boolean;
}) {
  const [pins, setPins] = React.useState<Record<string, string>>({});
  const [fillRest, setFillRest] = React.useState(true);
  const typed = React.useMemo(
    () => ({ customerId, totalAmount, pins }),
    [customerId, totalAmount, pins],
  );
  const settledInput = useDebounce(typed, 250);
  const request: PaymentPreviewRequest = {
    customerId: settledInput.customerId,
    totalAmount: roundMoney(Math.max(0, parseFloat(settledInput.totalAmount) || 0)),
    // W-2134: an empty or half-typed field ("", "-", "1e") is not a pin; only "0" pins zero.
    pinned: Object.entries(settledInput.pins)
      .filter(([, v]) => !Number.isNaN(parseFloat(v)))
      .map(([invoiceId, v]) => ({
        invoiceId,
        amount: roundMoney(parseFloat(v) || 0),
      })),
    fillRest: mayHand ? fillRest : true,
    scopeInvoiceIds,
  };
  const preview = usePaymentPreview(request, { enabled: !!settledInput.customerId });
  const redraw = useRedrawFromConflict();
  // The last plan that could be made stays on screen under a refusal (a pin above its balance, pins over the total),
  // but only for the customer it was made for: another customer's plan never shows while the new one loads.
  const [held, setHeld] = React.useState<{ customerId: string; plan: PaymentPreviewPlan } | null>(
    null,
  );
  const answeredFor = settledInput.customerId;
  React.useEffect(() => {
    const next = preview.data;
    if (!next?.ok) return;
    // A placeholder is the previous request's answer: keep it only while that was the same customer.
    setHeld((prev) =>
      preview.isPlaceholderData && prev?.customerId !== answeredFor
        ? prev
        : { customerId: answeredFor, plan: next },
    );
  }, [preview.data, preview.isPlaceholderData, answeredFor]);
  const plan = held && held.customerId === customerId ? held.plan : null;
  const refusal = preview.data && !preview.data.ok ? preview.data : null;
  // A save sends the plan of exactly what is on screen: never while a newer one is still loading.
  const ready =
    !!preview.data && !preview.isFetching && !preview.isPlaceholderData && settledInput === typed;
  const total = parseFloat(totalAmount) || 0;
  // W-2158: "Mark sent and pay" = the existing no-email send, then this plan is read again with the typed amount kept.
  const { toast } = useToast();
  const toastRef = React.useRef(toast);
  toastRef.current = toast;
  const sendInvoice = useSendInvoice({ localErrorToast: true });
  const [markErrors, setMarkErrors] = React.useState<Record<string, string>>({});
  const marked = React.useRef<{ id: string; number: string }[]>([]);
  const saved = React.useRef(false);
  const markSent = (u: { invoiceId: string; invoiceNumber: string }) =>
    sendInvoice.mutate(u.invoiceId, {
      onSuccess: () => {
        marked.current.push({ id: u.invoiceId, number: u.invoiceNumber });
        setMarkErrors((m) => ({ ...m, [u.invoiceId]: "" }));
        void preview.refetch();
      },
      onError: (e) => setMarkErrors((m) => ({ ...m, [u.invoiceId]: markSentErrorText(e) })),
    });
  /** A save happened: closing no longer leaves a sent-and-unpaid invoice unannounced. Returns what was marked sent. */
  const finishMarked = () => {
    saved.current = true;
    return marked.current;
  };
  React.useEffect(
    () => () => {
      const m = marked.current;
      if (saved.current || !m.length) return;
      toastRef.current({
        title: `${m.map((x) => x.number).join(", ")} ${m.length > 1 ? "are" : "is"} now sent and unpaid`,
        variant: "info",
      });
    },
    [],
  );
  const pin = (invoiceId: string, value: string) =>
    setPins((prev) => ({ ...prev, [invoiceId]: value }));
  // W-2134: a field left empty (blur) hands its row back to the automatic spread.
  const release = (invoiceId: string) =>
    setPins((prev) => {
      if (prev[invoiceId] !== "") return prev;
      const { [invoiceId]: _gone, ...rest } = prev;
      return rest;
    });
  return {
    pins,
    setPins,
    pin,
    release,
    fillRest,
    setFillRest,
    mayHand,
    request,
    preview,
    redraw,
    plan,
    refusal,
    ready,
    maySend,
    markSent,
    markErrors,
    marking: sendInvoice.isPending,
    finishMarked,
    total,
    excess: plan?.excess ?? 0,
    overTotal: refusal?.code === "PINS_OVER_TOTAL",
    needsTwo: !!plan?.truncated && total > plan.placeable + 0.001,
  };
}

export type PaymentPlanForm = ReturnType<typeof usePaymentPlanForm>;

/**
 * Nothing can be saved: no amount that rounds to at least 0.01 (W-1987, W-2077, W-2078), no current plan of what is
 * typed, a refusal, or more rows than one payment can list.
 */
export const planBlocked = (form: PaymentPlanForm) =>
  roundMoney(form.total) <= 0 || !form.ready || !form.plan || !!form.refusal || form.needsTwo;

/** The save sends the current answer itself (ready: nothing newer is loading), never a plan from an earlier render. */
export const shownPlan = (form: PaymentPlanForm) =>
  form.preview.data?.ok ? form.preview.data : null;

type Toast = (t: { title: string; description?: string; variant: "info" | "error" }) => void;

/**
 * The save refusals that belong to the plan. M1-09: balances or open invoices moved since the preview, nothing was
 * recorded, and the table redraws in place. Returns false for any other error.
 */
export function handlePlanSaveError(form: PaymentPlanForm, err: unknown, toast: Toast): boolean {
  if (isPlanConflict(err)) {
    form.redraw(form.request, err);
    toast({
      title: "The balances changed",
      description: "Nothing was recorded. Check the updated amounts and save again.",
      variant: "info",
    });
    return true;
  }
  if (apiErrorCodeOf(err) === API_ERROR_CODES.HAND_ALLOCATION_NOT_ALLOWED) {
    toast({ title: "Payment not recorded", description: NO_HAND_SPLIT_COPY, variant: "error" });
    return true;
  }
  return false;
}

/** "Apply to invoices": the server's plan as a table, the spread switch, and the allocated / received lines. */
export function PaymentPlanSection({ form }: { form: PaymentPlanForm }) {
  const { plan, pins, mayHand, refusal, preview, needsTwo, overTotal, excess, total } = form;
  return (
    <div>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold text-navy">Apply to Invoices</h3>
        {mayHand && (
          <button
            type="button"
            onClick={() => form.setPins({})}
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
            checked={form.fillRest}
            onChange={(e) => form.setFillRest(e.target.checked)}
          />
          Spread the rest oldest first
        </label>
      ) : (
        <p className="mb-2 text-xs text-navy/70">{NO_HAND_SPLIT_COPY}</p>
      )}
      {mayHand && !!plan?.rows.length && (
        <p className="mb-2 text-xs text-navy/70">
          {form.fillRest ? "Clear a field to let it fill automatically. " : ""}
          Type 0 to leave an invoice unpaid.
        </p>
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
          onPin={form.pin}
          onRelease={form.release}
          refusedInvoiceId={refusal?.code === "PIN_OVER_BALANCE" ? refusal.invoiceId : undefined}
        />
      )}
      {!!plan?.unsent?.length && (
        <ul className="mt-2 space-y-2">
          {plan.unsent.map((u) => (
            <li key={u.invoiceId} className="text-sm text-navy">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {u.invoiceNumber} · Not sent yet · {fmt(u.balance)}
                </span>
                {form.maySend && (
                  <button
                    type="button"
                    disabled={form.marking || preview.isFetching}
                    onClick={() => form.markSent(u)}
                    className="rounded border border-surface-border px-2 py-1 text-xs font-medium text-brand-600 hover:underline disabled:opacity-50"
                  >
                    Mark sent and pay
                  </button>
                )}
              </div>
              {form.maySend && (
                <p className="text-xs text-navy/60">Marks it sent without emailing the customer.</p>
              )}
              {form.markErrors[u.invoiceId] && (
                <p className="text-xs text-danger" role="alert">
                  {form.markErrors[u.invoiceId]}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {plan?.unconfirmed.map((u) => (
        <p key={u.paymentId} className="mt-1 text-xs text-navy/60">
          A {u.status.toLowerCase()} payment of {fmt(u.amount)} on{" "}
          {plan.rows.find((r) => r.invoiceId === u.invoiceId)?.invoiceNumber} is not counted yet.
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
        {excess > 0.001 && !!plan?.unsent?.length && (
          <p className="text-xs text-navy/60">
            Not applied to {plan.unsent.map((u) => u.invoiceNumber).join(", ")}: not sent yet.
          </p>
        )}
      </div>
    </div>
  );
}
