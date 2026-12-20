"use client";

import Link from "next/link";
import type { CreditUseLine } from "@routeflow/types";
import { useOptionalAuth } from "@/lib/auth-context";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { creditUseLineParts, earlierUsesText, mayOpenInvoice } from "@/lib/credit-use-line";
import { useTenantTimeZone } from "@/lib/tenant-timezone";

/** W-1473 U1: where a credit went, one line per use under the credit's own row. Nothing when there are none. */
export function CreditUseLines({
  lines,
  more,
}: {
  lines: CreditUseLine[] | undefined;
  more?: number;
}) {
  const zone = useTenantTimeZone(!!lines?.length);
  const role = useOptionalAuth()?.user?.role;
  const denied = useDeniedGroups();
  if (!lines?.length) return null;
  const link = mayOpenInvoice(role, denied);
  return (
    <ul aria-label="Uses" className="mt-0.5 space-y-0.5">
      {lines.map((l) => {
        const { head, invoice, tail } = creditUseLineParts(l, zone);
        return (
          <li
            key={l.id}
            className={`break-words text-xs ${l.status === "UNDONE" ? "text-navy/50" : "text-navy/70"}`}
          >
            {head}
            {link && l.invoiceNumber ? (
              <Link href={`/invoices/${l.invoiceId}`} className="text-brand-600 hover:underline">
                {invoice}
              </Link>
            ) : (
              invoice
            )}
            {tail}
          </li>
        );
      })}
      {!!more && more > 0 && <li className="text-xs text-navy/70">{earlierUsesText(more)}</li>}
    </ul>
  );
}
