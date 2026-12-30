"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { roundMoney } from "@routeflow/pricing";
import { useToast } from "@routeflow/ui/web";
import { LastMethodSelect } from "@/components/LastMethodSelect";
import { PaymentStatusCheck } from "@/components/PaymentStatusCheck";
import { owedOn, type Transaction } from "@/lib/api/bookkeeping";
import { useCustomer } from "@/lib/api/customers";
import { useRecordPaymentStandalone } from "@/lib/api/invoices";
import { useAuth } from "@/lib/auth-context";
import { dayClosedCopy } from "@/lib/day-closed-copy";
import { useDuplicatePaymentWarning } from "@/lib/duplicate-payment-ref";
import { fmt } from "@/lib/formatting";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import type { SelectablePaymentMethod } from "@/lib/payment-methods";
import {
  paymentKeyRefusalCopy,
  paymentKeyScope,
  usePaymentSubmitKey,
} from "@/lib/payment-submit-key";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { STAFF_ACCESS_COPY } from "@/lib/staff-access";
import { usePaymentStatusCheck } from "@/lib/use-payment-status-check";

const FIELD =
  "h-9 w-full rounded-lg border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/30 focus:outline-none focus:ring-2 focus:ring-brand-500";

/**
 * The Ledger report's "Record payment" (W-3715): the same keyed writer as every payment form, so a second press or a
 * retry after a lost answer records once, and more than is owed is kept as the customer's credit. It mounts per opening.
 */
export function LedgerPaymentForm({ tx, onClose }: { tx: Transaction; onClose: () => void }) {
  const [amount, setAmount] = React.useState(() => owedOn(tx).toFixed(2));
  const [method, setMethod] = React.useState<SelectablePaymentMethod>("CASH");
  const [reference, setReference] = React.useState("");
  const [problem, setProblem] = React.useState("");
  const record = useRecordPaymentStandalone(); // it stays quiet: this form toasts every failure itself (rows 348 / 353)
  const qc = useQueryClient();
  const { toast } = useToast();
  const { user } = useAuth();
  const { data: customer } = useCustomer(tx.customerId);
  const duplicate = useDuplicatePaymentWarning(tx.customerId); // W-2937
  const submitKey = usePaymentSubmitKey(true, paymentKeyScope.standalone(tx.customerId));
  const owed = owedOn(tx);
  const over = Math.max(0, roundMoney((parseFloat(amount) || 0) - owed));
  const walkIn = !!customer?.isWalkIn; // the shared walk-in row keeps no credit

  const saved = (title: string) => {
    void qc.invalidateQueries({ queryKey: ["bookkeeping"] });
    toast({ title, variant: "success" });
    onClose();
  };
  const statusCheck = usePaymentStatusCheck(submitKey, () => saved("Payment recorded"));

  const save = async (recordAnyway?: true) => {
    if (submitKey.hasUnknown()) return;
    const paid = roundMoney(parseFloat(amount));
    if (isNaN(paid) || paid <= 0) return setProblem("Enter an amount greater than 0.");
    if (walkIn && over > 0) return setProblem(STAFF_ACCESS_COPY.moreThanOwed(fmt(owed)));
    setProblem("");
    duplicate.drop(); // W-2937: a new save takes the old message away
    try {
      const { excess } = await record.mutateAsync({
        customerId: tx.customerId,
        totalAmount: paid,
        allocations: [{ invoiceId: tx.id, amount: Math.min(paid, owed), seenBalance: owed }],
        scopeInvoiceIds: [tx.id],
        method,
        reference: reference || undefined,
        submitKey,
        ...(recordAnyway && { recordAnyway }),
      });
      saved(excess > 0 ? STAFF_ACCESS_COPY.kept(fmt(paid), fmt(excess)) : "Payment recorded");
    } catch (err: unknown) {
      // Row 498: a duplicate reference names the existing payment; staff may "Record anyway".
      if (duplicate.warn(err, user?.role, () => void save(true))) return;
      if (submitKey.hasUnknown()) return; // the status panel below says it may be recorded
      void qc.invalidateQueries({ queryKey: ["bookkeeping"] }); // what is owed may have moved
      ownedErrorToast(toast, err, () => ({
        title:
          paymentKeyRefusalCopy(err) ??
          dayClosedCopy(err) ??
          `Failed to record payment. ${genericToastCopy(err)}`,
        variant: "error",
      }));
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl">
        <h3 className="text-base font-semibold text-navy mb-1">Record payment</h3>
        <p className="text-sm text-navy/70 mb-4">
          {tx.customer?.businessName} &middot; Balance: {fmt(owed)}
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          className="space-y-3"
        >
          <div>
            <label className="mb-1 block text-xs font-medium text-navy/70">Amount</label>
            <input
              type="number"
              min="0.01"
              step="0.01"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className={FIELD}
            />
            {problem && (
              <p role="alert" className="mt-1 text-xs text-danger">
                {problem}
              </p>
            )}
            {over > 0 && !walkIn && (
              <p className="mt-1 text-xs text-navy/80">
                {fmt(over)} more than is owed: it will be kept as credit for this customer.
              </p>
            )}
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-navy/70">Method</label>
            <LastMethodSelect
              method={method}
              onMethodChange={setMethod}
              customerId={tx.customerId}
              settled={!!reference || record.isPending}
              className={FIELD}
            />
          </div>
          <div>
            <label className="mb-1 block text-xs font-medium text-navy/70">
              Reference <span className="text-navy/70">(optional)</span>
            </label>
            <input
              type="text"
              value={reference}
              onChange={(e) => setReference(e.target.value)}
              placeholder="Check #, transaction ID..."
              className={FIELD}
            />
          </div>
          <PaymentStatusCheck status={statusCheck} />
          <div className="flex gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-lg border border-surface-border py-2 text-sm font-medium text-navy hover:bg-surface-raised transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={record.isPending || statusCheck.unknown}
              className="flex-1 rounded-lg bg-brand-500 py-2 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50 transition-colors"
            >
              {record.isPending ? "Saving…" : "Record"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
