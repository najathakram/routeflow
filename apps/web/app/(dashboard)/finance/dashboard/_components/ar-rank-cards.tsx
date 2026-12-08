import * as React from "react";
import Link from "next/link";
import { fmt } from "@/lib/formatting";
import type { FinanceDashboard } from "@/lib/api/finance";

/**
 * W-1492 PR-2: the delivered line and the two rank cards of the AR dashboard. Every figure and the order of every
 * list come from the server (`arAging.topOwers` / `oldestOverdue`, one read with the aging total); this file only
 * displays them. It never sums, re-buckets or re-sorts money.
 */
type ArAging = FinanceDashboard["arAging"];

/** Delivered orders not invoiced yet: its own line under the total, never part of it. */
export function ArDeliveredLine({ amount }: { amount: number }) {
  if (!(amount > 0)) return null;
  return (
    <p className="mt-1 flex flex-wrap items-baseline gap-x-2 text-[12.5px] text-navy/70">
      <span>Delivered, not yet invoiced</span>
      <span className="font-mono tabular-nums font-medium text-navy">{fmt(amount)}</span>
      <span className="text-navy/60">not in the total above</span>
    </p>
  );
}

/** A customer with no name on file: "Customer" and the first characters of its id, never the raw uuid. */
const shortCustomer = (id: string) => `Customer ${id.slice(0, 6)}`;

const ROW =
  "flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 py-2.5 hover:bg-surface-raised";

function RankCard({
  title,
  hint,
  empty,
  children,
}: {
  title: string;
  hint: string;
  empty: string;
  children: React.ReactNode[];
}) {
  return (
    <div className="min-w-0 rounded-card border border-line bg-paper shadow-card">
      <div className="border-b border-surface-border px-5 py-3.5">
        <h3 className="text-base font-semibold text-navy">{title}</h3>
        <p className="text-xs text-navy/70">{hint}</p>
      </div>
      {children.length > 0 ? (
        <ul className="divide-y divide-surface-border px-5">{children}</ul>
      ) : (
        <p className="px-5 py-6 text-sm text-navy/70">{empty}</p>
      )}
    </div>
  );
}

export function ArRankCards({
  topOwers,
  oldestOverdue,
  failed = false,
  onRetry,
}: {
  topOwers: ArAging["topOwers"];
  oldestOverdue: ArAging["oldestOverdue"];
  /** The dashboard request failed: show the error, never the good-news empty lines. */
  failed?: boolean;
  onRetry?: () => void;
}) {
  if (failed)
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-card border border-line bg-paper px-5 py-4 shadow-card"
      >
        <p className="text-sm font-semibold text-navy">Couldn&apos;t load receivables.</p>
        {onRetry && (
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex h-[34px] items-center rounded-ctl border border-line-strong bg-paper px-3.5 text-[13px] font-medium text-navy hover:bg-surface-raised"
          >
            Try again
          </button>
        )}
      </div>
    );
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <RankCard
        title="Top 5 largest balances"
        hint="Customers owing the most"
        empty="No customer owes money."
      >
        {topOwers.map((o) => (
          <li key={o.customerId}>
            <Link href={`/customers/${o.customerId}`} className={ROW}>
              <span className="min-w-0 truncate text-sm font-medium text-navy">
                {o.customerName || shortCustomer(o.customerId)}
              </span>
              <span className="font-mono tabular-nums text-sm font-semibold text-navy">
                {fmt(o.owed)}
              </span>
              <span className="basis-full text-xs text-navy/70">
                {o.overdue > 0 ? (
                  <span className="text-danger">{fmt(o.overdue)} overdue</span>
                ) : null}
                {o.overdue > 0 && o.deliveredNotInvoiced > 0 ? " · " : null}
                {o.deliveredNotInvoiced > 0 ? (
                  <span>{fmt(o.deliveredNotInvoiced)} delivered, not yet invoiced</span>
                ) : null}
              </span>
            </Link>
          </li>
        ))}
      </RankCard>
      <RankCard
        title="5 oldest overdue invoices"
        hint="Invoices furthest past due"
        empty="No overdue invoices."
      >
        {oldestOverdue.map((i) => (
          <li key={i.invoiceId} className={ROW}>
            <Link
              href={`/invoices/${i.invoiceId}`}
              className="min-w-0 truncate text-sm font-medium text-brand-500 hover:underline"
            >
              {i.invoiceNumber}
            </Link>
            <span className="font-mono tabular-nums text-sm font-semibold text-navy">
              {fmt(i.balance)}
            </span>
            <span className="flex min-w-0 basis-full flex-wrap gap-x-2 text-xs text-navy/70">
              <Link
                href={`/customers/${i.customerId}`}
                className="min-w-0 truncate hover:underline"
              >
                {i.customerName || shortCustomer(i.customerId)}
              </Link>
              <span className="text-danger">
                {i.daysPastDue} {i.daysPastDue === 1 ? "day" : "days"} late
              </span>
            </span>
          </li>
        ))}
      </RankCard>
    </div>
  );
}
