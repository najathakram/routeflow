"use client";

import * as React from "react";
import { roundMoney } from "@routeflow/pricing";
import type { InvoicePayment } from "@/lib/api/invoices";
import { fmtDate } from "@/lib/formatting";
import { useReadOnlyGate } from "@/lib/read-only-gate";

/**
 * W-1503 H-3w: a voided payment row's "Voided {date}" and "Record again". Rows voided before H-2 have no date.
 * R-1311: the caller offers Record again only where Record payment is offered (an open invoice); while read-only it
 * stays in place, disabled, pointing at the screen's read-only line. The pre-filled amount is the voided amount, never
 * more than the balance due (staff can still type a larger figure).
 */
export function VoidedPaymentLine({
  payment,
  canRecordAgain,
  balanceDue,
  onRecordAgain,
}: {
  payment: Pick<InvoicePayment, "amount" | "voidedAt">;
  canRecordAgain: boolean;
  balanceDue: number;
  onRecordAgain: (amount: string) => void;
}) {
  const gate = useReadOnlyGate();
  if (!payment.voidedAt && !canRecordAgain) return null;
  const again = roundMoney(Math.min(Number(payment.amount), balanceDue));
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-navy/70">
      {payment.voidedAt && <span>Voided {fmtDate(payment.voidedAt)}</span>}
      {canRecordAgain && (
        <button
          type="button"
          disabled={gate.readOnly}
          aria-describedby={gate.readOnly ? gate.hintId : undefined}
          title={gate.readOnly ? (gate.line ?? undefined) : undefined}
          onClick={() => onRecordAgain(again > 0 ? again.toFixed(2) : "")}
          className="font-medium text-brand-600 hover:underline disabled:cursor-not-allowed disabled:no-underline disabled:opacity-50"
        >
          Record again
        </button>
      )}
    </div>
  );
}

/** W-3171: on a voided sale that Unvoid can bring back, before anyone presses Sell again. */
export function VoidedSaleHint() {
  return (
    <p className="mb-3 text-sm text-navy/70">
      Voided by mistake? Use Unvoid. Sell again takes the goods off your stock again.
    </p>
  );
}
