"use client";

import { AlertCircle, BookOpen, CheckCheck, CreditCard, Info } from "lucide-react";
import { WriteButton } from "@/lib/read-only-gate";

// "What's Next" guidance banner (moved out of the invoice page, size ratchet).
export function WhatsNextBanner({
  state,
  lateBy,
  partial,
  onRecordPayment,
}: {
  state: string;
  lateBy: string;
  partial: boolean;
  onRecordPayment: () => void;
}) {
  if (state === "DRAFT") {
    return (
      <div className="flex items-start gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-500" />
        <p className="text-sm text-blue-700">
          Review this invoice and send it to your customer when ready.
        </p>
      </div>
    );
  }

  if (state === "SENT" || state === "VIEWED") {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3">
        <div className="flex items-start gap-3">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-blue-500" />
          <p className="text-sm text-blue-700">
            <strong>Invoice has been sent.</strong> Record payment as soon as you receive it.
          </p>
        </div>
        <WriteButton
          size="sm"
          onClick={onRecordPayment}
          leftIcon={<CreditCard className="h-4 w-4" />}
        >
          Record payment
        </WriteButton>
      </div>
    );
  }

  if (state === "PARTIAL") {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-yellow-200 bg-yellow-50 px-4 py-3">
        <div className="flex items-start gap-3">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-yellow-600" />
          <p className="text-sm text-yellow-700">
            <strong>Partial payment received.</strong> Follow up for the remaining balance.
          </p>
        </div>
        <WriteButton
          size="sm"
          onClick={onRecordPayment}
          leftIcon={<CreditCard className="h-4 w-4" />}
        >
          Record payment
        </WriteButton>
      </div>
    );
  }

  if (state === "OVERDUE") {
    return (
      <div className="flex items-center justify-between gap-3 rounded-lg border border-orange-200 bg-orange-50 px-4 py-3">
        <div className="flex items-start gap-3">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-orange-500" />
          <p className="text-sm text-orange-700">
            {partial ? (
              <>
                <strong>Partial payment received; overdue{lateBy}.</strong> Follow up for the
                remaining balance.
              </>
            ) : (
              <>
                <strong>This invoice is overdue{lateBy}.</strong> Contact your customer for payment.
              </>
            )}
          </p>
        </div>
        <WriteButton
          size="sm"
          variant="secondary"
          onClick={onRecordPayment}
          leftIcon={<CreditCard className="h-4 w-4" />}
          className="border-orange-300 text-orange-700 hover:bg-orange-100"
        >
          Record payment
        </WriteButton>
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
