"use client";

import * as React from "react";
import { CheckCircle2 } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useBillingStatus } from "@/lib/api/billing";

/**
 * W-1812: the payment email's "Pay now" link carries `?from=payment-notice`. Opened after the bill is already paid, the
 * Billing page would show nothing; this is the one calm line. The SERVER decides "paid up" (`GET /billing/status`,
 * billing-status.ts, state `paid_up`); this component never rebuilds that rule from the raw reads. No answer, or any
 * other state, says nothing.
 */
export function StalePaymentLinkNotice() {
  const fromNotice = useSearchParams()?.get("from") === "payment-notice";
  const { data } = useBillingStatus({ enabled: fromNotice });
  if (!fromNotice || data?.state !== "paid_up") return null;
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
