"use client";

import React from "react";
import { useRefundHistory } from "@/lib/api/finance";
import { paymentMethodLabel } from "@/lib/payment-methods";
import { fmt, fmtDate } from "@/lib/formatting";

/**
 * W-1503 H-2b (NEW-1): the Refund History report. Refunds (applied credit notes) carry the total. A voided payment is
 * not a refund: "Voided payments" are listed in their own section, outside the total. Bounced checks are "Returned
 * checks", listed apart. Each void is dated by the day it was voided (the api's `voidDateOf`). The page's CSV export
 * reads the first table, which is the refunds.
 *
 * The page's own ErrorState, SkeletonRows and StatusBadge are passed in so the report keeps their look.
 */

export type RefundHistoryRow = {
  date: string;
  reference: string;
  customerName: string;
  method: string;
  amount: number;
  type: string;
};

export type RefundHistoryResponse = {
  data: RefundHistoryRow[];
  refundTotal: number;
  voidedPayments: RefundHistoryRow[];
  voidedTotal: number;
  returnedChecks: RefundHistoryRow[];
  returnedTotal: number;
};

type Ui = {
  ErrorState: (p: { onRetry: () => void }) => React.ReactElement;
  SkeletonRows: (p: { cols: number }) => React.ReactElement;
  StatusBadge: (p: { status: string }) => React.ReactElement;
};

const TH = "px-4 py-3 text-xs font-semibold uppercase";

function RowsTable({
  rows,
  loading,
  empty,
  ui,
  testId,
  amountClass = "text-navy",
}: {
  rows: RefundHistoryRow[];
  loading: boolean;
  empty: string;
  ui: Ui;
  testId: string;
  amountClass?: string;
}) {
  return (
    <table className="w-full text-sm" data-testid={testId}>
      <thead>
        <tr className="border-b border-surface-border bg-gray-50 text-navy/70">
          <th className={`${TH} text-left`}>Date</th>
          <th className={`${TH} text-left`}>Reference</th>
          <th className={`${TH} text-left`}>Customer</th>
          <th className={`${TH} text-left`}>Method</th>
          <th className={`${TH} text-right`}>Amount</th>
          <th className={`${TH} text-left`}>Type</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-surface-border">
        {loading ? (
          <ui.SkeletonRows cols={6} />
        ) : rows.length === 0 ? (
          <tr>
            <td colSpan={6} className="px-4 py-10 text-center text-sm text-navy/70">
              {empty}
            </td>
          </tr>
        ) : (
          rows.map((r, idx) => (
            <tr key={`${r.reference}-${r.type}-${idx}`} className="hover:bg-surface-raised/50">
              <td className="px-4 py-2.5 text-navy/70">{fmtDate(r.date)}</td>
              <td className="px-4 py-2.5 font-medium text-navy">{r.reference}</td>
              <td className="px-4 py-2.5 text-navy">{r.customerName}</td>
              <td className="px-4 py-2.5 text-navy/70">{paymentMethodLabel(r.method)}</td>
              <td className={`px-4 py-2.5 text-right font-semibold ${amountClass}`}>
                {fmt(r.amount)}
              </td>
              <td className="px-4 py-2.5">
                <ui.StatusBadge status={r.type} />
              </td>
            </tr>
          ))
        )}
      </tbody>
    </table>
  );
}

/** A section listed apart from the refunds: its own heading, note, table and total. */
function ApartSection({
  title,
  note,
  rows,
  total,
  ui,
  testId,
}: {
  title: string;
  note: string;
  rows: RefundHistoryRow[];
  total: number;
  ui: Ui;
  testId: string;
}) {
  if (rows.length === 0) return null;
  return (
    <section className="mt-8" aria-label={title}>
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-navy">{title}</h3>
        <span className="text-sm text-navy/70" data-testid={`${testId}-total`}>
          {fmt(total)}
        </span>
      </div>
      <p className="mb-3 text-xs text-navy/70">{note}</p>
      <div className="overflow-x-auto">
        <RowsTable rows={rows} loading={false} empty="" ui={ui} testId={testId} />
      </div>
    </section>
  );
}

export function RefundHistoryReport({ from, to, ui }: { from?: string; to?: string; ui: Ui }) {
  const { data, isLoading, isFetching, isError, refetch } = useRefundHistory(from, to);
  if (isError) return <ui.ErrorState onRetry={() => refetch()} />;
  const r = (data ?? {}) as Partial<RefundHistoryResponse>;
  const loading = isLoading || isFetching;
  const refunds = r.data ?? [];
  const refundTotal = r.refundTotal ?? 0;
  return (
    <div>
      {refundTotal > 0 && (
        <div
          className="mb-4 rounded-lg bg-danger-bg px-4 py-3 text-sm font-medium text-danger"
          data-testid="refund-total"
        >
          Total Refunds: {fmt(refundTotal)}
        </div>
      )}
      <div className="overflow-x-auto">
        <RowsTable
          rows={refunds}
          loading={loading}
          empty="No refunds in this period"
          ui={ui}
          testId="refund-rows"
          amountClass="text-danger"
        />
      </div>
      {!loading && (
        <>
          <ApartSection
            title="Voided payments"
            note="Payments voided in this period. Not refunds, so not in the total above."
            rows={r.voidedPayments ?? []}
            total={r.voidedTotal ?? 0}
            ui={ui}
            testId="voided-payments"
          />
          <ApartSection
            title="Returned checks"
            note="Checks that bounced in this period. Not refunds, so not in the total above."
            rows={r.returnedChecks ?? []}
            total={r.returnedTotal ?? 0}
            ui={ui}
            testId="returned-checks"
          />
        </>
      )}
    </div>
  );
}
