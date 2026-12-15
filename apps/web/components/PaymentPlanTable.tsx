"use client";

import * as React from "react";
import type { PaymentPreviewPlan } from "@routeflow/types";
import { fmt } from "@/lib/formatting";
import { clampAllocationInput } from "@/lib/payment-allocation";

export interface PaymentPlanTableProps {
  plan: PaymentPreviewPlan;
  /** Typed amounts by invoice id ("Set by you"), as typed. */
  pins: Record<string, string>;
  /** SPLIT_PAYMENT_BY_HAND: may type amounts. Without it the amounts are plain text. */
  mayHand: boolean;
  onPin: (invoiceId: string, value: string) => void;
  /** The field lost focus: an empty pin goes back to the automatic spread. */
  onRelease: (invoiceId: string) => void;
  /** The invoice a refused plan names (a pin above what is now due). */
  refusedInvoiceId?: string;
}

/**
 * W-1503 A5: the server's payment plan as a table (the customer form now, the finance payments page in A5c). Rows are
 * the preview's, in its order; a typed amount is clamped to what is due and kept as a pin; "Left after" is the
 * server's figure. Nothing here orders or fills invoices.
 */
export function PaymentPlanTable({
  plan,
  pins,
  mayHand,
  onPin,
  onRelease,
  refusedInvoiceId,
}: PaymentPlanTableProps) {
  return (
    <div className="overflow-x-auto rounded-lg border border-surface-border">
      <table className="min-w-[480px] w-full text-sm">
        <thead className="bg-surface-raised text-xs font-medium text-navy/70">
          <tr>
            <th className="px-3 py-2 text-left">Invoice #</th>
            <th className="px-3 py-2 text-right">Amount Due</th>
            <th className="px-3 py-2 text-right">Apply ($)</th>
            <th className="px-3 py-2 text-right">Left after</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-surface-border">
          {plan.rows.map((r) => {
            const pinned = r.invoiceId in pins;
            return (
              <tr key={r.invoiceId}>
                <td className="px-3 py-2 font-medium text-brand-600">{r.invoiceNumber}</td>
                <td className="px-3 py-2 text-right text-navy">{fmt(r.balanceBefore)}</td>
                <td className="px-3 py-2 text-right">
                  {mayHand ? (
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      max={r.balanceBefore}
                      aria-label={`Apply to ${r.invoiceNumber}`}
                      value={pinned ? pins[r.invoiceId] : r.amount > 0 ? String(r.amount) : ""}
                      onChange={(e) =>
                        onPin(r.invoiceId, clampAllocationInput(e.target.value, r.balanceBefore))
                      }
                      onBlur={() => onRelease(r.invoiceId)}
                      className="w-28 rounded border border-surface-border px-2 py-1 text-right text-sm focus:outline-none focus:ring-1 focus:ring-brand-500"
                    />
                  ) : (
                    <span className="text-navy">{fmt(r.amount)}</span>
                  )}
                  {pinned && pins[r.invoiceId] !== "" && (
                    <p className="mt-0.5 text-xs text-navy/60">Set by you</p>
                  )}
                  {refusedInvoiceId === r.invoiceId && (
                    <p className="mt-0.5 text-xs text-danger">
                      More than the {fmt(r.balanceBefore)} now due
                    </p>
                  )}
                </td>
                <td className="px-3 py-2 text-right text-navy/70">{fmt(r.balanceAfter)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
