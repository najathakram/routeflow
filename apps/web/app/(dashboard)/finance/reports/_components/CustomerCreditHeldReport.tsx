"use client";

import Link from "next/link";
import { useCustomerCreditHeld } from "@/lib/api/finance";
import { fmt } from "@/lib/formatting";

/** The time the balances were read, in the viewer's locale ("Dec 2, 2026, 12:00 PM"). */
function asOfLabel(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/**
 * W-1473 C7: "Customer credit held". Money customers have paid in and not yet used: unapplied advance balances plus
 * open credit-note remainders. A liability, not revenue. The server reads it from the one available-credit reader;
 * this screen only shows it. The balances are the current ones ("As of" the time read).
 */
export function CustomerCreditHeldReport() {
  const { data, isLoading, isFetching, isError, refetch } = useCustomerCreditHeld();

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

  if (isLoading || isFetching || !data) {
    return (
      <div className="space-y-2 p-4" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-5 animate-pulse rounded bg-surface-raised" />
        ))}
      </div>
    );
  }

  const { rows, totals } = data;

  return (
    <div>
      <div className="flex flex-col gap-1 border-b border-surface-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-navy/70">
          A liability: money customers hold with you as credit, not revenue.
        </p>
        <p className="text-xs font-medium text-navy/70" data-testid="credit-held-as-of">
          As of {asOfLabel(data.asOf)}
        </p>
      </div>

      {rows.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-navy/70">No customer holds credit</p>
      ) : (
        <>
          <table className="hidden w-full text-sm sm:table">
            <thead>
              <tr className="border-b border-surface-border bg-gray-50 text-navy/70">
                <th className="px-4 py-3 text-left text-xs font-semibold uppercase">Customer</th>
                <th className="px-4 py-3 text-right text-xs font-semibold uppercase">Advances</th>
                <th className="px-4 py-3 text-right text-xs font-semibold uppercase">
                  Credit notes
                </th>
                <th className="px-4 py-3 text-right text-xs font-semibold uppercase">
                  Credit held
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border">
              {rows.map((r) => (
                <tr key={r.customerId} className="hover:bg-surface-raised/50">
                  <td className="px-4 py-2.5">
                    <Link
                      href={`/customers/${r.customerId}`}
                      className="font-medium text-brand-600 hover:underline"
                    >
                      {r.businessName}
                    </Link>
                  </td>
                  <td className="px-4 py-2.5 text-right text-navy">{fmt(r.advances)}</td>
                  <td className="px-4 py-2.5 text-right text-navy">{fmt(r.notes)}</td>
                  <td className="px-4 py-2.5 text-right font-semibold text-navy">{fmt(r.total)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-navy bg-surface-raised">
                <td className="px-4 py-2.5 font-semibold text-navy">Total</td>
                <td className="px-4 py-2.5 text-right font-semibold text-navy">
                  {fmt(totals.advances)}
                </td>
                <td className="px-4 py-2.5 text-right font-semibold text-navy">
                  {fmt(totals.notes)}
                </td>
                <td
                  className="px-4 py-2.5 text-right font-bold text-navy"
                  data-testid="credit-held-total"
                >
                  {fmt(totals.total)}
                </td>
              </tr>
            </tfoot>
          </table>

          <ul className="divide-y divide-surface-border sm:hidden">
            {rows.map((r) => (
              <li key={r.customerId} className="px-4 py-3">
                <div className="flex items-baseline justify-between gap-3">
                  <Link
                    href={`/customers/${r.customerId}`}
                    className="min-w-0 truncate font-medium text-brand-600 hover:underline"
                  >
                    {r.businessName}
                  </Link>
                  <span className="shrink-0 font-semibold text-navy">{fmt(r.total)}</span>
                </div>
                <p className="mt-0.5 text-xs text-navy/70">
                  Advances {fmt(r.advances)} · Credit notes {fmt(r.notes)}
                </p>
              </li>
            ))}
            <li className="flex items-baseline justify-between bg-surface-raised px-4 py-3">
              <span className="font-semibold text-navy">Total credit held</span>
              <span className="font-bold text-navy">{fmt(totals.total)}</span>
            </li>
          </ul>
        </>
      )}
    </div>
  );
}
