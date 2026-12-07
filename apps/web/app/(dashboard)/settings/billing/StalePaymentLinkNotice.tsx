"use client";

import * as React from "react";
import { CheckCircle2 } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useSubscription } from "@/lib/api/billing";
import { usePaymentDue } from "@/lib/api/payment-due";

/**
 * W-1812: the payment email's "Pay now" link carries `?from=payment-notice`. Opened after the bill is already paid, the
 * Billing page would show nothing; this is the one calm line. It needs BOTH server reads to say nothing is owed (the
 * payment-due read and the subscription's own state: no past-due invoice, not processing); an unanswered read stays quiet.
 */
export function StalePaymentLinkNotice() {
  const fromNotice = useSearchParams()?.get("from") === "payment-notice";
  const { data: due } = usePaymentDue({ enabled: fromNotice });
  const { data: sub } = useSubscription();
  const clear =
    fromNotice &&
    due?.due === false &&
    due.cardNeeded === false &&
    sub?.billingState === "current" &&
    !sub.pastDueInvoiceId &&
    sub.paymentProcessing !== true;
  if (!clear) return null;
  return (
    <div
      role="status"
      className="flex items-center gap-2 rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-900 ring-1 ring-emerald-200"
    >
      <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
      You&apos;re all paid up. Nothing is due right now.
    </div>
  );
}
