"use client";

import type { RefundHistoryLine } from "@routeflow/types";
import { refundLineText } from "@/lib/refund-line";
import { useTenantTimeZone } from "@/lib/tenant-timezone";

/** SA-1552 PR5: one line per refund of a credit, under the credit's own row. Nothing when there are none. */
export function RefundLines({ lines }: { lines: RefundHistoryLine[] | undefined }) {
  const zone = useTenantTimeZone(!!lines?.length);
  if (!lines?.length) return null;
  return (
    <ul aria-label="Refunds" className="mt-0.5 space-y-0.5">
      {lines.map((l) => (
        <li key={l.id} className="break-words text-xs text-navy/70">
          {refundLineText(l, zone)}
        </li>
      ))}
    </ul>
  );
}
