"use client";

import React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { usePageTitle } from "@/lib/page-title-context";
import { useFinanceDashboard } from "@/lib/api/finance";
import { usePlanFlag } from "@/lib/api/plan-flags";
import { arAgingLink } from "@/lib/plan-gated-nav";
import {
  TrendingDown,
  DollarSign,
  BarChart2,
  ArrowRight,
  RefreshCw,
  AlertCircle,
} from "lucide-react";
import { cn } from "@routeflow/ui/web";
import { fmt, fmtShort } from "@/lib/formatting";

const CHART_COLORS = ["#1e3a5f", "#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6"];

// Simple bar chart using CSS. B440 (Fable review of #791): `sales` is now
// accrual net and can go negative (a CN-heavy month) — a single items-end row
// scaled off Math.max() silently rendered a negative bar at 0% height,
// indistinguishable from a real $0 month. Split the row into a positive zone
// (above a zero axis) and a negative zone (below it) sized by each side's own
// magnitude; when nothing is negative the negative zone collapses to 0px and
// this renders exactly as before.
const BAR_CHART_HEIGHT_PX = 160;

function BarChart({
  data,
}: {
  data: Array<{ month: string; sales: number; receipts: number; expenses: number }>;
}) {
  const allVals = data.flatMap((d) => [d.sales, d.receipts, d.expenses]);
  const maxPositive = Math.max(0, ...allVals);
  const maxNegative = Math.max(0, ...allVals.map((v) => -v));
  if (maxPositive === 0 && maxNegative === 0)
    return (
      <div className="flex h-48 items-center justify-center text-sm text-navy/70">
        No data for this period
      </div>
    );

  const posZonePx =
    maxNegative > 0
      ? (BAR_CHART_HEIGHT_PX * maxPositive) / (maxPositive + maxNegative)
      : BAR_CHART_HEIGHT_PX;
  const negZonePx = BAR_CHART_HEIGHT_PX - posZonePx;

  const bars = [
    { key: "sales", value: (d: (typeof data)[number]) => d.sales, className: "bg-navy/80" },
    {
      key: "receipts",
      value: (d: (typeof data)[number]) => d.receipts,
      className: "bg-brand-500/70",
    },
    { key: "expenses", value: (d: (typeof data)[number]) => d.expenses, className: "bg-danger/60" },
  ];

  return (
    <div className="flex h-48 items-end gap-2 px-0.5 pt-1">
      {data.map((d, i) => (
        <div key={i} className="flex flex-1 flex-col items-center gap-1.5">
          <div className="flex w-full flex-col" style={{ height: `${BAR_CHART_HEIGHT_PX}px` }}>
            <div className="flex w-full items-end gap-px" style={{ height: `${posZonePx}px` }}>
              {bars.map((b) => {
                const v = b.value(d);
                const label = `${b.key[0].toUpperCase()}${b.key.slice(1)}: ${fmt(v)}`;
                return (
                  <div
                    key={b.key}
                    className={cn("flex-1 rounded-t transition-all", b.className)}
                    style={{ height: v > 0 && maxPositive > 0 ? `${(v / maxPositive) * 100}%` : 0 }}
                    title={label}
                  />
                );
              })}
            </div>
            {maxNegative > 0 && (
              <>
                <div className="h-px w-full shrink-0 bg-navy/25" />
                <div
                  className="flex w-full items-start gap-px"
                  style={{ height: `${negZonePx}px` }}
                >
                  {bars.map((b) => {
                    const v = b.value(d);
                    const label = `${b.key[0].toUpperCase()}${b.key.slice(1)}: ${fmt(v)}`;
                    return (
                      <div
                        key={b.key}
                        className={cn("flex-1 rounded-b transition-all", b.className)}
                        style={{
                          height: v < 0 ? `${(-v / maxNegative) * 100}%` : 0,
                        }}
                        title={label}
                      />
                    );
                  })}
                </div>
              </>
            )}
          </div>
          <span className="font-mono text-[10.5px] text-navy/40">{d.month}</span>
        </div>
      ))}
    </div>
  );
}

// Donut chart using SVG
function DonutChart({ data }: { data: Array<{ name: string; amount: number }> }) {
  const total = data.reduce((s, d) => s + d.amount, 0);
  if (total === 0)
    return (
      <div className="flex h-32 items-center justify-center text-sm text-navy/70">No expenses</div>
    );

  let offset = 0;
  const slices = data.map((d, i) => {
    const pct = d.amount / total;
    const slice = { ...d, pct, color: CHART_COLORS[i % CHART_COLORS.length], offset };
    offset += pct;
    return slice;
  });

  const circumference = 2 * Math.PI * 40;

  return (
    <div className="flex flex-col items-center gap-3">
      <svg width="100" height="100" viewBox="0 0 100 100">
        {slices.map((s, i) => (
          <circle
            key={i}
            cx="50"
            cy="50"
            r="40"
            fill="none"
            stroke={s.color}
            strokeWidth="18"
            strokeDasharray={`${s.pct * circumference} ${circumference}`}
            strokeDashoffset={-s.offset * circumference}
            transform="rotate(-90 50 50)"
          />
        ))}
        <circle cx="50" cy="50" r="31" fill="white" />
      </svg>
      <div className="w-full space-y-1.5">
        {slices.slice(0, 5).map((s, i) => (
          <div key={i} className="flex items-center gap-1.5 text-xs">
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-sm"
              style={{ backgroundColor: s.color }}
            />
            <span className="min-w-0 flex-1 truncate text-navy/70">{s.name}</span>
            <span className="shrink-0 font-mono tabular-nums font-medium text-navy">
              {fmtShort(s.amount)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function FinanceDashboardPage() {
  const { setTitle } = usePageTitle();
  // Keep the header title in sync with the visible <h1> ("Finance overview").
  React.useEffect(() => {
    setTitle("Finance overview");
  }, [setTitle]);
  const router = useRouter();
  const { data, isLoading, refetch } = useFinanceDashboard();
  const arLink = arAgingLink(usePlanFlag("flag.reports"), "finance");

  const summaryRows = [
    { label: "Today", key: "today" as const },
    { label: "This week", key: "thisWeek" as const },
    { label: "This month", key: "thisMonth" as const },
    { label: "This quarter", key: "thisQuarter" as const },
    { label: "This year", key: "thisYear" as const },
  ];

  if (isLoading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-500 border-t-transparent" />
      </div>
    );
  }

  const ar = data?.arAging;
  const sales = data?.monthlySales;
  const table = data?.summaryTable;
  const totalAr = ar?.total ?? 0;

  // Derived AR headline figures (all from existing bindings — no re-derivation of money).
  const pastDueTotal =
    (ar?.days1_15 ?? 0) + (ar?.days16_30 ?? 0) + (ar?.days31_45 ?? 0) + (ar?.days45plus ?? 0);
  const collectedThisWeek = table?.thisWeek?.receipts ?? 0;

  // AR aging bar percentages
  const arPcts =
    totalAr > 0
      ? {
          current: ((ar?.current ?? 0) / totalAr) * 100,
          d1_15: ((ar?.days1_15 ?? 0) / totalAr) * 100,
          d16_30: ((ar?.days16_30 ?? 0) / totalAr) * 100,
          d31_45: ((ar?.days31_45 ?? 0) / totalAr) * 100,
          d45plus: ((ar?.days45plus ?? 0) / totalAr) * 100,
        }
      : { current: 0, d1_15: 0, d16_30: 0, d31_45: 0, d45plus: 0 };

  return (
    <div className="space-y-6 p-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="shrink">
          <h2 className="text-2xl font-bold text-navy">Finance overview</h2>
          <p className="mt-1 text-sm text-navy/70">
            One finance home, AR position, aging and collections.
          </p>
        </div>
        <button
          onClick={() => refetch()}
          className="inline-flex h-[34px] items-center gap-2 rounded-ctl border border-line-strong bg-paper px-3.5 text-[13px] font-medium text-navy shadow-card transition-colors hover:bg-surface-raised"
        >
          <RefreshCw className="h-4 w-4" /> Refresh
        </button>
      </div>

      {/* KPI stat row */}
      <div className="grid grid-cols-4 gap-3.5">
        <div className="rounded-card border border-line bg-paper p-4 shadow-card">
          <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-500">
            Outstanding AR
          </p>
          <p className="mt-1.5 font-mono tabular-nums text-2xl font-semibold tracking-[-0.02em] text-navy">
            {fmt(totalAr)}
          </p>
          <p className="mt-1 text-xs text-navy/70">Across all open invoices</p>
        </div>
        <div className="rounded-card border border-danger/40 bg-paper p-4 shadow-card ring-2 ring-danger/10">
          <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-500">
            Overdue
          </p>
          <p className="mt-1.5 font-mono tabular-nums text-2xl font-semibold tracking-[-0.02em] text-danger">
            {fmt(pastDueTotal)}
          </p>
          <p className="mt-1 text-xs text-navy/70">Past due — all ages</p>
        </div>
        <div className="rounded-card border border-success/40 bg-paper p-4 shadow-card ring-2 ring-success/10">
          <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-500">
            Collected this week
          </p>
          <p className="mt-1.5 font-mono tabular-nums text-2xl font-semibold tracking-[-0.02em] text-navy">
            {fmt(collectedThisWeek)}
          </p>
          <p className="mt-1 text-xs text-navy/70">Payments received</p>
        </div>
        <div className="rounded-card border border-line bg-paper p-4 shadow-card">
          <p className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-500">
            Collected this month
          </p>
          <p className="mt-1.5 font-mono tabular-nums text-2xl font-semibold tracking-[-0.02em] text-navy">
            {fmt(table?.thisMonth?.receipts ?? 0)}
          </p>
          <p className="mt-1 text-xs text-navy/70">Payments received</p>
        </div>
      </div>

      {/* AR Aging card */}
      <div className="rounded-card border border-line bg-paper shadow-card">
        <div className="flex items-center justify-between border-b border-surface-border px-5 py-3.5">
          <h3 className="text-base font-semibold text-navy">AR Aging</h3>
          {arLink && (
            <Link
              href={arLink.href}
              className="flex items-center gap-1 text-[12.5px] font-medium text-brand-500 hover:underline"
            >
              {arLink.label} <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          )}
        </div>
        <div className="p-5">
          <div className="flex items-baseline gap-2">
            <span className="font-mono tabular-nums text-[26px] font-semibold text-navy">
              {fmt(totalAr)}
            </span>
            <span className="text-[12.5px] text-navy/70">total outstanding</span>
          </div>

          {/* AR Aging stacked bar */}
          {totalAr > 0 && (
            <>
              <div className="mt-3.5 mb-4 flex h-4 overflow-hidden rounded-full">
                {arPcts.current > 0 && (
                  <div
                    onClick={() => router.push("/invoices?status=SENT")}
                    style={{ width: `${arPcts.current}%` }}
                    className="cursor-pointer bg-brand-500 hover:brightness-90 transition-all"
                    title={`Current: ${fmt(ar?.current ?? 0)} — click to view`}
                  />
                )}
                {arPcts.d1_15 > 0 && (
                  <div
                    onClick={() => router.push("/invoices?status=OVERDUE")}
                    style={{ width: `${arPcts.d1_15}%` }}
                    className="cursor-pointer bg-info hover:brightness-90 transition-all"
                    title={`1 to 15 days overdue: ${fmt(ar?.days1_15 ?? 0)} — click to view`}
                  />
                )}
                {arPcts.d16_30 > 0 && (
                  <div
                    onClick={() => router.push("/invoices?status=OVERDUE")}
                    style={{ width: `${arPcts.d16_30}%` }}
                    className="cursor-pointer bg-warning hover:brightness-90 transition-all"
                    title={`16 to 30 days overdue: ${fmt(ar?.days16_30 ?? 0)} — click to view`}
                  />
                )}
                {arPcts.d31_45 > 0 && (
                  <div
                    onClick={() => router.push("/invoices?status=OVERDUE")}
                    style={{ width: `${arPcts.d31_45}%` }}
                    className="cursor-pointer bg-[#EA580C] hover:brightness-90 transition-all"
                    title={`31 to 45 days overdue: ${fmt(ar?.days31_45 ?? 0)} — click to view`}
                  />
                )}
                {arPcts.d45plus > 0 && (
                  <div
                    onClick={() => router.push("/invoices?status=OVERDUE")}
                    style={{ width: `${arPcts.d45plus}%` }}
                    className="cursor-pointer bg-danger hover:brightness-90 transition-all"
                    title={`45+ days overdue: ${fmt(ar?.days45plus ?? 0)} — click to view`}
                  />
                )}
              </div>
              <div className="grid grid-cols-5 gap-2">
                {[
                  {
                    label: "Current",
                    value: ar?.current ?? 0,
                    swatch: "bg-brand-500",
                    href: "/invoices?status=SENT",
                  },
                  {
                    label: "1 to 15 days",
                    value: ar?.days1_15 ?? 0,
                    swatch: "bg-info",
                    href: "/invoices?status=OVERDUE",
                  },
                  {
                    label: "16 to 30 days",
                    value: ar?.days16_30 ?? 0,
                    swatch: "bg-warning",
                    href: "/invoices?status=OVERDUE",
                  },
                  {
                    label: "31 to 45 days",
                    value: ar?.days31_45 ?? 0,
                    swatch: "bg-[#EA580C]",
                    href: "/invoices?status=OVERDUE",
                  },
                  {
                    label: "45+ days",
                    value: ar?.days45plus ?? 0,
                    swatch: "bg-danger",
                    href: "/invoices?status=OVERDUE",
                  },
                ].map((b) => (
                  <button
                    key={b.label}
                    onClick={() => router.push(b.href)}
                    className="flex flex-col gap-0.5 text-left transition-opacity hover:opacity-75"
                  >
                    <span className={cn("h-2.5 w-2.5 rounded-sm", b.swatch)} />
                    <span className="text-[11.5px] text-navy/70">{b.label}</span>
                    <span className="font-mono tabular-nums text-xs font-medium text-navy">
                      {fmt(b.value)}
                    </span>
                  </button>
                ))}
              </div>
            </>
          )}
          {totalAr === 0 && <p className="mt-3 text-sm text-navy/70">No outstanding receivables</p>}
        </div>
      </div>

      {/* Sales and Expenses + Top Expenses row */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {/* Sales Bar Chart - takes 2/3 from md, full width below (B477) */}
        <div className="rounded-card border border-line bg-paper shadow-card md:col-span-2">
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-surface-border px-5 py-3.5">
            <div>
              <h3 className="text-base font-semibold text-navy">Sales and Expenses</h3>
              <p className="text-xs text-navy/70">This fiscal year</p>
            </div>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-navy/80" />
                <span className="text-navy/70">Total sales</span>
                <span className="font-mono tabular-nums font-semibold text-navy">
                  {fmt(sales?.totalSales ?? 0)}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-brand-500/70" />
                <span className="text-navy/70">Receipts</span>
                <span className="font-mono tabular-nums font-semibold text-navy">
                  {fmt(sales?.totalReceipts ?? 0)}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm bg-danger/60" />
                <span className="text-navy/70">Expenses</span>
                <span className="font-mono tabular-nums font-semibold text-navy">
                  {fmt(sales?.totalExpenses ?? 0)}
                </span>
              </div>
            </div>
          </div>
          <div className="p-5">
            <BarChart data={sales?.data ?? []} />
          </div>
        </div>

        {/* Top Expenses donut - takes 1/3 */}
        <div className="rounded-card border border-line bg-paper shadow-card">
          <div className="flex items-center justify-between border-b border-surface-border px-5 py-3.5">
            <div>
              <h3 className="text-base font-semibold text-navy">Top Expenses</h3>
              <p className="text-xs text-navy/70">This year</p>
            </div>
            <Link
              href="/vendor-bills"
              className="text-[12.5px] font-medium text-brand-500 hover:underline"
            >
              View all
            </Link>
          </div>
          <div className="p-5">
            <DonutChart data={data?.topExpenses ?? []} />
          </div>
        </div>
      </div>

      {/* Sales, Receipts & Dues Table */}
      <div className="rounded-card border border-line bg-paper shadow-card">
        <div className="border-b border-surface-border px-5 py-3.5">
          <h3 className="text-base font-semibold text-navy">Sales, Receipts &amp; Dues</h3>
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-surface-border bg-surface-raised">
              <th className="px-5 py-3 text-left text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70">
                Period
              </th>
              <th className="px-5 py-3 text-right text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70">
                Sales
              </th>
              <th className="px-5 py-3 text-right text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70">
                Receipts
              </th>
              <th className="px-5 py-3 text-right text-[11px] font-semibold uppercase tracking-[0.08em] text-navy/70">
                Due
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-surface-border">
            {summaryRows.map((row) => {
              const d = table?.[row.key];
              return (
                <tr key={row.key} className="hover:bg-surface-raised/50 transition-colors">
                  <td className="px-5 py-3 font-medium text-navy">{row.label}</td>
                  <td className="px-5 py-3 text-right font-mono tabular-nums text-navy">
                    {fmt(d?.sales ?? 0)}
                  </td>
                  <td className="px-5 py-3 text-right font-mono tabular-nums text-success">
                    {fmt(d?.receipts ?? 0)}
                  </td>
                  <td
                    className={cn(
                      "px-5 py-3 text-right font-mono tabular-nums font-medium",
                      (d?.due ?? 0) > 0 ? "text-danger" : "text-navy/70",
                    )}
                  >
                    {fmt(d?.due ?? 0)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Action Stats */}
      <div className="grid grid-cols-4 gap-4">
        {(() => {
          const body = (
            <>
              <div className="flex items-center justify-between">
                <span className="flex h-9 w-9 items-center justify-center rounded-ctl text-orange-500 bg-orange-50">
                  <AlertCircle className="h-4 w-4" />
                </span>
                {arLink && (
                  <ArrowRight className="h-4 w-4 text-navy/20 transition-transform group-hover:translate-x-0.5" />
                )}
              </div>
              <p className="mt-3 font-mono tabular-nums text-lg font-bold text-navy">
                {fmt((ar?.days31_45 ?? 0) + (ar?.days45plus ?? 0))}
              </p>
              <p className="text-xs text-navy/70">Overdue ({">"}30 days)</p>
            </>
          );
          // B8: a plan without Reports keeps the figure and loses only the navigation.
          return arLink ? (
            <Link
              href={arLink.href}
              className="group rounded-card border border-line bg-paper p-4 shadow-card transition-all hover:border-orange-200 hover:shadow-dropdown"
            >
              {body}
            </Link>
          ) : (
            <div
              data-testid="overdue-tile"
              className="rounded-card border border-line bg-paper p-4 shadow-card"
            >
              {body}
            </div>
          );
        })()}

        <Link
          href="/finance/payments"
          className="group rounded-card border border-line bg-paper p-4 shadow-card transition-all hover:border-green-200 hover:shadow-dropdown"
        >
          <div className="flex items-center justify-between">
            <span className="flex h-9 w-9 items-center justify-center rounded-ctl text-success bg-success-bg">
              <DollarSign className="h-4 w-4" />
            </span>
            <ArrowRight className="h-4 w-4 text-navy/20 transition-transform group-hover:translate-x-0.5" />
          </div>
          <p className="mt-3 font-mono tabular-nums text-lg font-bold text-navy">
            {fmt(table?.thisWeek?.receipts ?? 0)}
          </p>
          <p className="text-xs text-navy/70">Received this week</p>
        </Link>

        <Link
          href="/vendor-bills?tab=other"
          className="group rounded-card border border-line bg-paper p-4 shadow-card transition-all hover:border-red-200 hover:shadow-dropdown"
        >
          <div className="flex items-center justify-between">
            <span className="flex h-9 w-9 items-center justify-center rounded-ctl text-danger bg-danger-bg">
              <TrendingDown className="h-4 w-4" />
            </span>
            <ArrowRight className="h-4 w-4 text-navy/20 transition-transform group-hover:translate-x-0.5" />
          </div>
          <p className="mt-3 font-mono tabular-nums text-lg font-bold text-navy">
            {fmt(sales?.totalExpenses ?? 0)}
          </p>
          <p className="text-xs text-navy/70">Total expenses YTD</p>
        </Link>

        <Link
          href="/invoices?status=OVERDUE"
          className="group rounded-card border border-line bg-paper p-4 shadow-card transition-all hover:border-brand-200 hover:shadow-dropdown"
        >
          <div className="flex items-center justify-between">
            <span className="flex h-9 w-9 items-center justify-center rounded-ctl text-brand-500 bg-brand-50">
              <BarChart2 className="h-4 w-4" />
            </span>
            <ArrowRight className="h-4 w-4 text-navy/20 transition-transform group-hover:translate-x-0.5" />
          </div>
          <p className="mt-3 font-mono tabular-nums text-lg font-bold text-navy">
            {fmt((table?.thisMonth?.sales ?? 0) - (table?.thisMonth?.receipts ?? 0))}
          </p>
          <p className="text-xs text-navy/70">Net outstanding this month</p>
        </Link>
      </div>
    </div>
  );
}
