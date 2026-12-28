"use client";

import type { PutBackLine } from "@routeflow/types";
import { fmtCalendarDate } from "@/lib/formatting";
import { orderedItemQtyText } from "@/lib/return-line-qty";
import { tenantDateOf, useTenantTimeZone } from "@/lib/tenant-timezone";

/**
 * W-3365: said beside a returned product when a change to its delivered sale may already have put these pieces back. One
 * sentence per change and day, with one figure: what the sale shows as delivered now. Beside what was really delivered it tells
 * whether these pieces were taken off or only a typing mistake was put right. What to do stands once, after all days. Words
 * only: it changes no quantity and blocks nothing.
 */
export function PutBackNote({
  lines,
  orderId,
  last = "Don't count them again, but do count any others that came back.",
}: {
  lines: PutBackLine[];
  orderId?: string;
  last?: string;
}) {
  const zone = useTenantTimeZone(lines.length > 0);
  if (lines.length === 0) return null;
  const sentence = (l: PutBackLine) => {
    const sale =
      l.orderId === orderId ? "This order" : orderId ? "Another order" : "An earlier order";
    const day = zone ? ` on ${fmtCalendarDate(tenantDateOf(l.cutAt, zone))},` : "";
    return `${sale} was changed${day} and now shows ${orderedItemQtyText(l.line)} as delivered.`;
  };
  return (
    <div className="mt-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-navy">
      {[...new Set(lines.map(sentence))].map((s) => (
        <p key={s}>{s}</p>
      ))}
      <p>The pieces taken off are already back on the shelf. {last}</p>
    </div>
  );
}
