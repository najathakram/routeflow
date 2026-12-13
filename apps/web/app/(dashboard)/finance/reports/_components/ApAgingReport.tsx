"use client";

import Link from "next/link";
import type { ApAgingAmounts, ApAgingRow } from "@routeflow/types";
import { useApAging } from "@/lib/api/finance";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { fmt, fmtCalendarDate } from "@/lib/formatting";

/** The time the figures were read, in the viewer's locale ("Dec 12, 2026, 3:40 PM"). */
function asOfLabel(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

const TH = "px-4 py-3 text-right text-xs font-semibold uppercase";
const TD = "px-4 py-2.5 text-right text-navy";

/**
 * W-2005 PR-2: "What you owe suppliers" (A/P aging). The server works every figure out (payables reader); this screen
 * only shows them, adds nothing up and ages nothing. Today only: the ages are judged on the business day it was read.
 */
export function ApAgingReport() {
  const { data, isLoading, isError, refetch } = useApAging();
  // The bills page needs Finance and the supplier page needs Catalog: show plain text where the link would refuse.
  const denied = useDeniedGroups();

  if (isError && !data) {
    return (
      <div className="flex flex-col items-center gap-3 py-16 text-center">
        <p className="text-sm font-medium text-navy">We couldn&apos;t load this report.</p>
        <button
          onClick={() => refetch()}
          className="mt-1 rounded-lg border border-surface-border px-4 py-2 text-sm font-medium text-navy hover:bg-surface-raised"
        >
          Try again
        </button>
      </div>
    );
  }

  if (isLoading || !data) {
    return (
      <div className="space-y-2 p-4" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-5 animate-pulse rounded bg-surface-raised" />
        ))}
      </div>
    );
  }

  const { rows, totals } = data;
  const showNoDue = totals.noDueDate !== 0;
  const showExp = totals.fromExpenses !== 0;
  const totalLabel = `Total as of ${fmtCalendarDate(data.day)}`;

  const nameOf = (r: ApAgingRow) => {
    if (r.supplierId === null) return <span>No supplier on the bill</span>;
    if (r.supplierName === null) return <span>Unknown supplier</span>;
    const toBills = r.owed !== 0 || r.fromExpenses !== 0;
    if (denied.includes(toBills ? "FINANCE" : "CATALOG")) return <span>{r.supplierName}</span>;
    const href = toBills
      ? `/vendor-bills?search=${encodeURIComponent(r.supplierName)}`
      : `/suppliers/${r.supplierId}`;
    return (
      <Link href={href} className="font-medium text-brand-600 hover:underline">
        {r.supplierName}
      </Link>
    );
  };

  const cells = (a: ApAgingAmounts, bold: boolean) => {
    const cls = bold ? `${TD} font-semibold` : TD;
    return (
      <>
        <td className={cls}>{fmt(a.current)}</td>
        <td className={cls}>{fmt(a.b1)}</td>
        <td className={cls}>{fmt(a.b2)}</td>
        <td className={cls}>{fmt(a.b3)}</td>
        <td className={cls}>{fmt(a.b4)}</td>
        {showNoDue && <td className={cls}>{fmt(a.noDueDate)}</td>}
        <td className={`${TD} font-semibold`}>{fmt(a.owed)}</td>
        {showExp && <td className={cls}>{fmt(a.fromExpenses)}</td>}
        <td className={cls}>{fmt(a.unusedCredit)}</td>
      </>
    );
  };

  const extras = (r: ApAgingRow) =>
    [
      r.late !== 0 && `Late ${fmt(r.late)}`,
      r.noDueDate !== 0 && `No due date ${fmt(r.noDueDate)}`,
      r.fromExpenses !== 0 && `From expenses ${fmt(r.fromExpenses)}`,
      r.unusedCredit !== 0 && `Unused credit ${fmt(r.unusedCredit)}`,
    ]
      .filter(Boolean)
      .join(" · ");

  const notes = [
    totals.draft !== 0 &&
      `Owed includes ${fmt(totals.draft)} on draft bills. A draft can still change, or may already be paid. Check it before you pay.`,
    totals.noDueDate !== 0 &&
      `${fmt(totals.noDueDate)} of Owed has no due date, so we can't tell whether it is late.`,
    totals.fromExpenses !== 0 &&
      `${fmt(totals.fromExpenses)} is on draft bills made from expenses. It is not in Owed, because it may already be paid. If you still owe it, mark the bill received and it moves into Owed. Outstanding on a supplier's page includes it.`,
    totals.overpaid !== 0 &&
      `${fmt(totals.overpaid)} was paid over the bill amount. It is not taken off Owed. Outstanding on a supplier's page is lower because of it.`,
    totals.unusedCredit !== 0 && "Unused credit is not taken off Owed.",
  ].filter(Boolean) as string[];

  return (
    <div>
      <div className="flex flex-col gap-1 border-b border-surface-border px-4 py-3">
        <p className="text-xs font-medium text-navy/70" data-testid="ap-aging-as-of">
          As of {asOfLabel(data.asOf)}
        </p>
        <p className="text-xs text-navy/70">
          Shows today only. For month-end, export it on the last day of the month.
        </p>
      </div>

      {rows.length === 0 ? (
        <p className="px-4 py-10 text-center text-sm text-navy/70">
          You have no unpaid supplier bills.
        </p>
      ) : (
        <>
          <div className="hidden overflow-x-auto sm:block">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-surface-border bg-gray-50 text-navy/70">
                  <th className="px-4 py-3 text-left text-xs font-semibold uppercase">Supplier</th>
                  <th className={TH}>Not late</th>
                  <th className={TH}>1-30 days late</th>
                  <th className={TH}>31-60 days late</th>
                  <th className={TH}>61-90 days late</th>
                  <th className={TH}>91+ days late</th>
                  {showNoDue && <th className={TH}>No due date</th>}
                  <th className={TH}>Owed</th>
                  {showExp && <th className={TH}>From expenses</th>}
                  <th className={TH}>Unused credit</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-border">
                {rows.map((r) => (
                  <tr key={r.supplierId ?? "none"} className="hover:bg-surface-raised/50">
                    <td className="px-4 py-2.5 text-navy">{nameOf(r)}</td>
                    {cells(r, false)}
                  </tr>
                ))}
                {/* In tbody, not tfoot: the page's CSV export reads body rows only. */}
                <tr className="border-t-2 border-navy bg-surface-raised">
                  <td className="px-4 py-2.5 font-semibold text-navy">{totalLabel}</td>
                  {cells(totals, true)}
                </tr>
              </tbody>
            </table>
          </div>

          <ul className="divide-y divide-surface-border sm:hidden">
            {rows.map((r) => (
              <li
                key={r.supplierId ?? "none"}
                className="px-4 py-3"
                data-testid={`ap-aging-card-${r.supplierId ?? "none"}`}
              >
                <div className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate text-navy">{nameOf(r)}</span>
                  <span className="shrink-0 font-semibold text-navy">{fmt(r.owed)}</span>
                </div>
                {extras(r) && <p className="mt-0.5 text-xs text-navy/70">{extras(r)}</p>}
              </li>
            ))}
            <li className="flex items-baseline justify-between bg-surface-raised px-4 py-3">
              <span className="font-semibold text-navy">{totalLabel}</span>
              <span className="font-bold text-navy">{fmt(totals.owed)}</span>
            </li>
          </ul>
        </>
      )}

      {notes.length > 0 && (
        <div className="space-y-1.5 border-t border-surface-border px-4 py-3">
          {notes.map((n) => (
            <p key={n} className="text-xs text-navy/70">
              {n}
            </p>
          ))}
        </div>
      )}
    </div>
  );
}
