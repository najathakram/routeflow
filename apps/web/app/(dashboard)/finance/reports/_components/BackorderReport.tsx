"use client";

import * as React from "react";
import Link from "next/link";
import { useBackorderReport } from "@/lib/api/finance";
import { dayStampZone } from "@/lib/formatting";
import { humanizeEnum } from "@/lib/format";
import { invoiceLineQtyText } from "@routeflow/pricing";
import { ErrorState } from "./ErrorState";
import { ReportSkeleton } from "./ReportSkeleton";

/**
 * W-2476: "Backorders". Order lines that were short on stock when ordered, across orders, from the per-line marker.
 * The marker is in PIECES and the ordered quantity is in the line's own unit, so "Ordered" and "Pieces short" sit side
 * by side and are never subtracted. No money is shown. The server decides what counts (live orders unless All).
 */
const TH = "px-4 py-3 text-xs font-semibold uppercase";

/** A chosen business day (exact UTC midnight) is its own calendar day; an entered-at fallback is local, like the orders list. */
const fmtRowDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", {
    timeZone: dayStampZone(iso),
    month: "short",
    day: "numeric",
    year: "numeric",
  });

/** A piece count: 6 -> "6", 2.5 -> "2.5", no trailing zeros. */
const num = (n: number) => String(Number(n.toFixed(3)));

export function BackorderReport({ from, to }: { from?: string; to?: string }) {
  const [status, setStatus] = React.useState<"live" | "all">("live");
  const { data, isLoading, isFetching, isError, refetch } = useBackorderReport({
    from,
    to,
    status,
  });

  if (isError) return <ErrorState onRetry={() => refetch()} />;

  return (
    <div>
      <div className="flex flex-col gap-2 border-b border-surface-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-navy/70">
          Lines short at order time. Shows live orders unless you pick All. Older orders may not be
          marked.
        </p>
        <label className="flex items-center gap-2 text-xs font-medium text-navy/70">
          Show
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as "live" | "all")}
            className="rounded-lg border border-surface-border bg-white px-2 py-1.5 text-sm text-navy"
          >
            <option value="live">Live orders</option>
            <option value="all">All</option>
          </select>
        </label>
      </div>

      {isLoading || isFetching || !data ? (
        <ReportSkeleton />
      ) : (
        <>
          {data.truncated && (
            <p className="border-b border-surface-border px-4 py-2 text-xs text-navy/70">
              Showing the first lines only. Narrow the dates to see the rest.
            </p>
          )}
          {data.rows.length === 0 && (
            <p className="px-4 py-10 text-center text-sm text-navy/70">
              No backordered lines in this period
            </p>
          )}
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-surface-border bg-gray-50 text-navy/70">
                  <th className={`${TH} text-left`}>Order</th>
                  <th className={`${TH} text-left`}>Date</th>
                  <th className={`${TH} text-left`}>Customer</th>
                  <th className={`${TH} text-left`}>Product</th>
                  <th className={`${TH} text-right`}>Ordered</th>
                  <th className={`${TH} text-right`}>Pieces short</th>
                  <th className={`${TH} text-left`}>Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-border">
                {data.rows.map((r) => (
                  <tr key={r.orderItemId} className="hover:bg-surface-raised/50">
                    <td className="px-4 py-2.5">
                      <Link
                        href={`/orders/${r.orderId}`}
                        className="font-medium text-brand-600 hover:underline"
                      >
                        {r.orderNumber ?? "—"}
                      </Link>
                    </td>
                    <td className="px-4 py-2.5 text-navy">{fmtRowDate(r.orderDate)}</td>
                    <td className="px-4 py-2.5">
                      <Link
                        href={`/customers/${r.customerId}`}
                        className="text-brand-600 hover:underline"
                      >
                        {r.customerName}
                      </Link>
                    </td>
                    <td className="px-4 py-2.5 font-medium text-navy">{r.productName}</td>
                    <td className="px-4 py-2.5 text-right text-navy">{invoiceLineQtyText(r)}</td>
                    <td className="px-4 py-2.5 text-right font-semibold text-navy">
                      {num(r.backorderedPieces)}
                    </td>
                    <td className="px-4 py-2.5 text-navy">{humanizeEnum(r.orderStatus)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* Phone: the same rows as cards, so Pieces short is not hidden behind a sideways scroll. */}
          {data.rows.length > 0 && (
            <ul className="divide-y divide-surface-border sm:hidden">
              {data.rows.map((r) => (
                <li key={r.orderItemId} className="px-4 py-3">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 truncate font-medium text-navy">{r.productName}</span>
                    <span className="shrink-0 text-xs text-navy/70">
                      {humanizeEnum(r.orderStatus)}
                    </span>
                  </div>
                  <p className="mt-0.5 text-xs text-navy/70">
                    <Link href={`/orders/${r.orderId}`} className="text-brand-600 hover:underline">
                      {r.orderNumber ?? "—"}
                    </Link>
                    {" · "}
                    {fmtRowDate(r.orderDate)}
                    {" · "}
                    <Link
                      href={`/customers/${r.customerId}`}
                      className="text-brand-600 hover:underline"
                    >
                      {r.customerName}
                    </Link>
                  </p>
                  <p className="mt-0.5 text-sm text-navy">
                    Ordered {invoiceLineQtyText(r)} · Pieces short{" "}
                    <span className="font-semibold">{num(r.backorderedPieces)}</span>
                  </p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
