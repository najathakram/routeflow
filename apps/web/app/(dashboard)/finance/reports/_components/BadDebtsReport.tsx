"use client";

import React, { useId } from "react";
import Link from "next/link";
import { useBadDebtsReport } from "@/lib/api/finance";
import { fmt, fmtDate } from "@/lib/formatting";

/**
 * The Bad Debts report, moved out of the reports page unchanged (662 S1, behaviour-neutral). The page's own
 * ErrorState and SkeletonRows are passed in so the report keeps their look.
 */
type Ui = {
  ErrorState: (p: { onRetry: () => void }) => React.ReactElement;
  SkeletonRows: (p: { cols: number }) => React.ReactElement;
};

export const UNDATED_NOTE =
  "Write-offs with no date are listed but not counted in the figures below.";

export function BadDebtsReport({ ui }: { ui: Ui }) {
  const { ErrorState, SkeletonRows } = ui;
  const captionId = useId();
  const { data, isLoading, isFetching, isError, refetch } = useBadDebtsReport();
  if (isError) return <ErrorState onRetry={() => refetch()} />;
  const rows = data?.data ?? [];
  const totals = data?.periodTotals;
  const footnote = [
    rows.length > 0 && "Total Bad Debts is what's still unpaid on written-off invoices.",
    totals?.reinstated !== 0
      ? "The figures below add up every dated write-off and each one taken back."
      : "The figures below add up every dated write-off.",
    rows.some((r) => !r.writtenOffAt) && UNDATED_NOTE,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-surface-border bg-gray-50 text-navy/70">
            <th className="px-4 py-3 text-left text-xs font-semibold uppercase">Invoice #</th>
            <th className="px-4 py-3 text-left text-xs font-semibold uppercase">Customer</th>
            <th className="px-4 py-3 text-left text-xs font-semibold uppercase">Written Off</th>
            <th className="px-4 py-3 text-left text-xs font-semibold uppercase">Reason</th>
            <th className="px-4 py-3 text-right text-xs font-semibold uppercase">
              Amount Written Off
            </th>
          </tr>
        </thead>
        <tbody className="divide-y divide-surface-border">
          {isLoading || isFetching ? (
            <SkeletonRows cols={5} />
          ) : rows.length === 0 ? (
            <tr>
              <td colSpan={5} className="px-4 py-10 text-center text-sm text-navy/70">
                No bad debts recorded
              </td>
            </tr>
          ) : (
            rows.map((r) => (
              <tr key={r.id} className="hover:bg-surface-raised/50">
                <td className="px-4 py-2.5">
                  <Link
                    href={`/invoices/${r.id}`}
                    className="font-medium text-brand-600 hover:underline"
                  >
                    {r.invoiceNumber}
                  </Link>
                </td>
                <td className="px-4 py-2.5 text-navy">{r.customer?.businessName}</td>
                <td className="px-4 py-2.5 text-navy/70">{fmtDate(r.writtenOffAt)}</td>
                <td
                  className="px-4 py-2.5 text-navy/70 max-w-xs truncate"
                  title={r.writeOffReason ?? undefined}
                >
                  {r.writeOffReason ?? "\u2014"}
                </td>
                <td className="px-4 py-2.5 text-right font-semibold text-danger">
                  {fmt(r.balance)}
                </td>
              </tr>
            ))
          )}
        </tbody>
        {rows.length > 0 && (
          <tfoot>
            <tr className="border-t-2 border-navy bg-surface-raised">
              <td colSpan={4} className="px-4 py-2.5 font-semibold text-navy">
                Total Bad Debts
              </td>
              <td className="px-4 py-2.5 text-right font-bold text-danger">
                {fmt(data?.total ?? 0)}
              </td>
            </tr>
          </tfoot>
        )}
      </table>
      {totals && (totals.writtenOff !== 0 || totals.reinstated !== 0 || totals.salesTax !== 0) && (
        <div className="px-4 py-3 text-sm">
          <p id={captionId} className="font-semibold text-navy">
            Write-off activity, all dates
          </p>
          <p className="text-xs text-navy/70">{footnote}</p>
          <dl
            className="space-y-1 pt-2 text-sm"
            role="group"
            aria-labelledby={captionId}
            data-testid="bad-debt-period-totals"
          >
            {totals.reinstated !== 0 && (
              <>
                <div className="flex justify-between text-navy/70">
                  <dt>Written off</dt>
                  <dd>{fmt(totals.writtenOff)}</dd>
                </div>
                <div className="flex justify-between text-navy/70">
                  <dt>Write-off taken back</dt>
                  <dd>{fmt(totals.reinstated)}</dd>
                </div>
                <div className="flex justify-between font-semibold text-navy">
                  <dt>Net</dt>
                  <dd>{fmt(totals.net)}</dd>
                </div>
              </>
            )}
            <div className="flex justify-between text-navy/70">
              <dt>Sales tax in written-off balances</dt>
              <dd>{fmt(totals.salesTax)}</dd>
            </div>
          </dl>
        </div>
      )}
    </>
  );
}
