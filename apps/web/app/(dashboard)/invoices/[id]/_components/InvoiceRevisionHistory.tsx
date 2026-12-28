"use client";

import { useState } from "react";
import { useInvoiceRevisions } from "@/lib/api/invoice-issued-edit";

const SOURCE: Record<string, string> = {
  "invoice-edit": "Invoice edit",
  "order-edit": "Order edit",
  "sale-edit": "Sale edit",
};
const fmt = (n: number) => n.toFixed(2);

/** Who saved an edit, in the words every screen uses. */
export const revisionAuthor = (e: {
  byName?: string | null;
  byUserId: string | null;
  bySupport?: boolean;
}) =>
  `${e.byName ?? (e.byUserId ? "A removed user" : "System")}${e.bySupport ? " · RouteFlow support" : ""}`;

/** IF-2.13: the revision list, fetched only when opened. Names come from the server; a removed user reads as such. */
export function InvoiceRevisionHistory({ invoiceId, count }: { invoiceId: string; count: number }) {
  const [open, setOpen] = useState(false);
  const q = useInvoiceRevisions(invoiceId, open);
  if (!(count > 0)) return null;
  return (
    <div className="rounded-md border border-navy/10 p-3 text-sm">
      <button type="button" className="font-medium text-navy" onClick={() => setOpen((v) => !v)}>
        Revision history · {count}
      </button>
      {open && (
        <ul className="mt-2 flex flex-col gap-2">
          {(q.data ?? []).map((e) => (
            <li key={e.number}>
              <div className="font-medium">Revision {e.number}</div>
              <div className="text-navy/70">
                {revisionAuthor(e)} · {new Date(e.at).toLocaleString()}
              </div>
              <div>
                {SOURCE[e.source] ?? "Edit"} · Total {fmt(e.totalBefore)} → {fmt(e.totalAfter)}
                {e.before && e.after && e.before.discount !== e.after.discount
                  ? ` · Discount ${fmt(e.before.discount)} → ${fmt(e.after.discount)}`
                  : null}
              </div>
              {e.reason && <div className="break-words text-navy/70">Reason: {e.reason}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
