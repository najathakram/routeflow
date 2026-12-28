"use client";

import type { PutBackLine } from "@routeflow/types";
import { tenantDateOf, useTenantTimeZone } from "@/lib/tenant-timezone";

/**
 * W-3365: said beside a return's quantity box when a correction already took pieces of this product off a sale and put them
 * back in stock: one sentence per sale, newest first. Words only: it changes no quantity and blocks nothing.
 */
export function PutBackNote({ lines, orderId }: { lines: PutBackLine[]; orderId?: string }) {
  const zone = useTenantTimeZone(lines.length > 0);
  if (lines.length === 0) return null;
  const sentence = (l: PutBackLine) => {
    const [count, it] =
      l.pieces === 1 ? ["1 piece was", "it"] : [`${l.pieces} pieces were`, "them"];
    const day = new Date(tenantDateOf(l.cutAt, zone)).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      timeZone: "UTC", // the day is already the business's own
    });
    return `${count} already taken off ${l.orderId === orderId ? "this order" : "an earlier order"}${zone ? ` on ${day}` : ""} and went back on the shelf. Don't count ${it} again.`;
  };
  return (
    <div className="mt-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs font-medium text-navy">
      {[...lines]
        .sort((a, b) => b.cutAt.localeCompare(a.cutAt))
        .map((l) => (
          <p key={l.orderId}>{sentence(l)}</p>
        ))}
    </div>
  );
}
