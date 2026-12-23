"use client";

import { AlertCircle, BookOpen, CheckCheck, Info } from "lucide-react";

// "What's Next" guidance banner (moved out of the invoice page, size ratchet). W-1870 V6: words only; Record payment
// is the toolbar's one entry, so the banner no longer carries a second button for it.
export function WhatsNextBanner({
  state,
  lateBy,
  partial,
  creditOnly,
  balanceDue,
  issue,
  deliver,
}: {
  state: string;
  lateBy: string;
  partial: boolean;
  /** W-2861: the part paid is credit alone. An applied advance is money the customer paid earlier. */
  creditOnly?: boolean;
  balanceDue: number;
  /** W-2627: a draft sale is issued from this page, not sent. */
  issue?: boolean;
  /** W-2860: that sale's goods already left the stock count: delivering it is what issues it. */
  deliver?: boolean;
}) {
  if (state === "DRAFT") {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-500" />
        <p className="text-sm text-blue-700">
          {issue && deliver
            ? "Mark this invoice delivered when the customer has the goods."
            : issue
              ? "Issue this invoice when you're ready."
              : "Review this invoice and send it to your customer when ready."}
        </p>
      </div>
    );
  }

  if (state === "SENT" || state === "VIEWED") {
    if (balanceDue <= 0) return null; // W-2890: overpaid, so there is no payment to wait for
    return (
      <div className="flex items-center gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
        <div className="flex items-start gap-3">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-500" />
          <p className="text-sm text-blue-700">Record payment as soon as you receive it.</p>
        </div>
      </div>
    );
  }

  if (state === "PARTIAL") {
    return (
      <div className="flex items-center gap-3 rounded-lg border border-yellow-200 bg-yellow-50 px-4 py-3">
        <div className="flex items-start gap-3">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-yellow-600" />
          <p className="text-sm text-yellow-700">
            <strong>{creditOnly ? "Credit applied." : "Partial payment received."}</strong> Follow
            up for the remaining balance.
          </p>
        </div>
      </div>
    );
  }

  if (state === "OVERDUE") {
    return (
      <div className="flex items-center gap-3 rounded-lg border border-orange-200 bg-orange-50 px-4 py-3">
        <div className="flex items-start gap-3">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-orange-500" />
          <p className="text-sm text-orange-700">
            {partial ? (
              <>
                <strong>
                  {creditOnly ? "Credit applied" : "Partial payment received"}; overdue{lateBy}.
                </strong>{" "}
                Follow up for the remaining balance.
              </>
            ) : (
              <>
                <strong>This invoice is overdue{lateBy}.</strong> Contact your customer for payment.
              </>
            )}
          </p>
        </div>
      </div>
    );
  }

  if (state === "PAID") {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-green-200 bg-green-50 px-4 py-3">
        <CheckCheck className="mt-0.5 h-4 w-4 shrink-0 text-green-600" />
        <p className="text-sm text-green-700">
          <strong>Invoice has been paid in full.</strong>
        </p>
      </div>
    );
  }

  if (state === "WRITTEN_OFF") {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-stone-200 bg-stone-50 px-4 py-3">
        <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-stone-500" />
        <p className="text-sm text-stone-600">This invoice has been written off.</p>
      </div>
    );
  }

  return null;
}
