"use client";

// W-1473 U1: extracted so customers/[id]/page.tsx (pinned by common/size-ratchet.spec.ts) swaps two lines. Under one
// advance row: where it went (uses), then what was paid back (refunds). Both come from the server; nothing is summed here.
import { CreditUseLines } from "@/components/credits/CreditUseLines";
import { RefundLines } from "@/components/refunds/RefundLines";
import type { AdvancePaymentHistoryRow } from "@/lib/api/customers";

export function AdvanceCreditLines({ ap }: { ap: AdvancePaymentHistoryRow }) {
  return (
    <>
      <CreditUseLines lines={ap.uses} more={ap.usesMore} />
      <RefundLines lines={ap.refunds} />
    </>
  );
}
