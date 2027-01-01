"use client";

import { useState } from "react";
import type { InvoiceRevisionEntry, InvoiceRevisionFigures } from "@routeflow/types";
import { useInvoiceRevisions } from "@/lib/api/invoice-issued-edit";
import { EarlierInvoiceVersion, type InvoiceVersion } from "./EarlierInvoiceVersion";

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
  const [version, setVersion] = useState<InvoiceVersion | null>(null);
  const q = useInvoiceRevisions(invoiceId, open);
  if (!(count > 0)) return null;
  const entries = q.data ?? [];
  const openButton = (
    name: string,
    figures: InvoiceRevisionFigures | null | undefined,
    saved: string,
    billedTo: InvoiceRevisionEntry["billedTo"],
  ) =>
    // rows of 2026-11-27 to 12-02 hold lines but no total
    typeof figures?.total === "number" ? (
      <button
        type="button"
        className="min-h-[44px] px-2 font-medium text-brand-600 hover:underline"
        aria-label={`Open ${name.toLowerCase()}`}
        onClick={(e) => setVersion({ figures, saved, billedTo, opener: e.currentTarget })}
      >
        Open
      </button>
    ) : (
      <span className="text-navy/70">Only the totals were kept for this one.</span>
    );
  return (
    <div className="rounded-md border border-navy/10 p-3 text-sm">
      <button type="button" className="font-medium text-navy" onClick={() => setOpen((v) => !v)}>
        Revision history · {count}
      </button>
      {open && (
        <ul className="mt-2 flex flex-col gap-2">
          {entries[0] && (
            <li className="flex flex-wrap items-center justify-between gap-x-3">
              <span className="font-medium">First version</span>
              {openButton(
                "First version",
                entries[0].before,
                `First version, before the change of ${new Date(entries[0].at).toLocaleString()}`,
                entries[0].billedTo,
              )}
            </li>
          )}
          {entries.map((e, i) => (
            <li key={e.number}>
              <div className="flex flex-wrap items-center justify-between gap-x-3">
                <div className="font-medium">Revision {e.number}</div>
                {openButton(
                  `Revision ${e.number}`,
                  e.after,
                  `${entries[i + 1] ? `Revision ${e.number}` : "Last saved version"}, as saved on ${new Date(e.at).toLocaleString()}`,
                  e.billedTo,
                )}
              </div>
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
      {version && (
        <EarlierInvoiceVersion
          invoiceId={invoiceId}
          version={version}
          onClose={() => setVersion(null)}
        />
      )}
    </div>
  );
}
