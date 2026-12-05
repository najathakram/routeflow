"use client";

import * as React from "react";
import { Button } from "@routeflow/ui/web";
import { CustomerRecordPaymentModal } from "@/components/CustomerRecordPaymentModal";
import { useCustomerAdvanceHistory } from "@/lib/api/customers";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { WriteButton } from "@/lib/read-only-gate";

/**
 * W-1490 PR-A2: the Answer menu on a Follow up row. Three money answers, each opening an existing flow and storing
 * nothing: Received and Partially received open the payment window on that invoice; Already recorded lists the
 * customer's payments and advances so staff can see the money is on file. (Not received, Disputed and Review later
 * write a state and wait for PR-B / PR-C.)
 */
export const MAX_MATCH_CANDIDATES = 20;

export interface AnswerTarget {
  invoiceId: string;
  invoiceNumber: string | null;
  customerId: string;
  customerName: string;
}

function MatchPanel({ target, onClose }: { target: AnswerTarget; onClose: () => void }) {
  const { data, isLoading } = useCustomerAdvanceHistory(target.customerId);
  const all = data ?? [];
  const shown = all.slice(0, MAX_MATCH_CANDIDATES);
  return (
    <div
      role="dialog"
      aria-label={`Payments on file for ${target.customerName}`}
      className="rounded border border-surface-border bg-white p-4 text-sm text-navy shadow-md"
    >
      <p className="font-semibold">{`On file for ${target.customerName}`}</p>
      {isLoading ? (
        <p className="mt-2 text-navy/70">Loading…</p>
      ) : shown.length === 0 ? (
        <p className="mt-2 text-navy/70">No payments or advances are on file for this customer.</p>
      ) : (
        <ul className="mt-2 space-y-1">
          {shown.map((a) => (
            <li key={a.id} className="flex justify-between gap-3">
              <span>{`${fmtCalendarDate(a.createdAt)} · ${a.method}${a.reference ? ` · ${a.reference}` : ""}`}</span>
              <span className="font-medium">
                {fmt(Number(a.amount))}
                {a.unavailableReason === "pending" ? " (pending)" : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
      {all.length > shown.length && (
        <p className="mt-2 text-xs text-navy/70">{`Showing the latest ${shown.length} of ${all.length}.`}</p>
      )}
      <div className="mt-3 text-right">
        <Button variant="secondary" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  );
}

export function FollowUpAnswer({ target }: { target: AnswerTarget }) {
  const [open, setOpen] = React.useState(false);
  const [mode, setMode] = React.useState<"pay" | "match" | null>(null);
  const choose = (m: "pay" | "match") => {
    setOpen(false);
    setMode(m);
  };
  return (
    <div className="relative inline-block text-left">
      <Button
        variant="secondary"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Answer for ${target.invoiceNumber ?? "invoice"}`}
        onClick={() => setOpen((o) => !o)}
      >
        Answer
      </Button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 z-10 mt-1 w-48 rounded border border-surface-border bg-white py-1 shadow-md"
        >
          <WriteButton variant="ghost" size="sm" role="menuitem" onClick={() => choose("pay")}>
            Received
          </WriteButton>
          <WriteButton variant="ghost" size="sm" role="menuitem" onClick={() => choose("pay")}>
            Partially received
          </WriteButton>
          <Button variant="ghost" size="sm" role="menuitem" onClick={() => choose("match")}>
            Already recorded
          </Button>
        </div>
      )}
      {mode === "pay" && (
        <CustomerRecordPaymentModal
          customerId={target.customerId}
          customerName={target.customerName}
          focusInvoiceId={target.invoiceId}
          onClose={() => setMode(null)}
        />
      )}
      {mode === "match" && <MatchPanel target={target} onClose={() => setMode(null)} />}
    </div>
  );
}
