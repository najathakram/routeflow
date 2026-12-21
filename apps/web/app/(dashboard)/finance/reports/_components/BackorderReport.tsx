"use client";

import * as React from "react";
import Link from "next/link";
import { useBackorderReport } from "@/lib/api/finance";
import { dayStampZone } from "@/lib/formatting";
import { humanizeEnum } from "@/lib/format";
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

/** 2 -> "2", 1.5 -> "1.5", 0.333 -> "0.333": no trailing zeros. */
const num = (n: number) => String(Number(n.toFixed(3)));

export function BackorderReport({ from, to }: { from?: string; to?: string }) {
  const [status, setStatus] = React.useState<"live" | "all">("live");
  const { data, isLoading, isFetching, isError, refetch } = useBackorderReport({
    from,
    to,
    status,
  });

  if (isError) {
    return (
      <div className="flex flex-col items-center gap-3 py-16 text-center">
        <p className="text-sm font-medium text-navy">Failed to load report</p>
        <p className="text-xs text-navy/70">Check your connection and try again.</p>
        <button
          onClick={() => refetch()}
          className="mt-1 rounded-lg border border-surface-border px-4 py-2 text-sm font-medium text-navy hover:bg-surface-raised"
        >
          Retry
        </button>
      </div>
    );
  }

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
          <div className="overflow-x-auto">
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
                {data.rows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-sm text-navy/70">
                      No backordered lines in this period
                    </td>
                  </tr>
                ) : (
                  data.rows.map((r) => (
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
                      <td className="px-4 py-2.5 text-right text-navy">
                        {r.unitLabel ? `${num(r.qty)} ${r.unitLabel}` : num(r.qty)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-semibold text-navy">
                        {num(r.backorderedPieces)}
                      </td>
                      <td className="px-4 py-2.5 text-navy">{humanizeEnum(r.orderStatus)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
