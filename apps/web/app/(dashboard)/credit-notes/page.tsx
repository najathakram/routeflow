"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Plus, Eye, Calendar, X, Loader2, Search, ShieldCheck } from "lucide-react";
import { PageHeader, Button, cn, EmptyState, Badge, badgeStatusLabel } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import {
  useCreditNotes,
  useCreditNoteSummary,
  openCreditBalance,
  type CreditNote,
} from "@/lib/api/credit-notes";
import { CreditMemoForm, useCreditMemoModes } from "./_components/CreditMemoForm";
import { fmt, todayLocalIso } from "@/lib/formatting";
import { useUrlSearch } from "@/lib/hooks/useUrlSearch";
import { WriteButton } from "@/lib/read-only-gate";
import { useUrlPage, useClampPage } from "@/lib/hooks/useUrlPage";
import { useListKitEnabled } from "@/components/list-kit/switch";
import { ColumnPicker } from "@/components/list-kit/ColumnPicker";
import { useBusinessColumns } from "@/lib/hooks/useBusinessColumns";
import CreditNotesKitList, {
  CREDIT_NOTE_KIT_COLUMNS,
  VOID_MARK,
  type CreateCreditNoteModalProps,
} from "./_components/CreditNotesKitList";

// ─── Status filter chips (real statuses) ──────────────────────────────────────

const STATUS_CHIPS: { value: string; label: string }[] = [
  { value: "", label: "All" },
  { value: "ISSUED", label: "Issued" },
  { value: "APPLIED", label: "Applied" },
  { value: "VOID", label: "Void" },
];

// ─── Stat card (Ledger idiom: overline · value · hint) ─────────────────────────

function StatTile({
  label,
  value,
  hint,
  money,
}: {
  label: string;
  value: string;
  hint: string;
  money?: boolean;
}) {
  return (
    <div className="rounded-lg border border-surface-border bg-white p-4 shadow-card">
      <span className="eyebrow-label block">{label}</span>
      <span
        className={cn(
          "mt-1.5 block text-2xl text-navy",
          money ? "money" : "font-semibold tracking-[-0.02em]",
        )}
      >
        {value}
      </span>
      <span className="mt-1 block text-xs text-navy/70">{hint}</span>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

function LegacyCreditNotesPage() {
  const router = useRouter();
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    setTitle("Credit memos");
  }, [setTitle]);

  const [statusFilter, setStatusFilter] = React.useState("");
  const [search, setSearch, debouncedSearch] = useUrlSearch();
  const [dateFrom, setDateFrom] = React.useState("");
  const [dateTo, setDateTo] = React.useState("");
  const [page, setPage] = useUrlPage("page", debouncedSearch);
  const [limit, setLimit] = React.useState(20);
  const [isCreateOpen, setIsCreateOpen] = React.useState(false);
  const modes = useCreditMemoModes();
  const canCreate = modes.products || modes.amount;

  const { data, isLoading, isError } = useCreditNotes({
    status: statusFilter || undefined,
    search: debouncedSearch || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    page,
    limit,
  });

  // W-2863: the columns the business shows. The number and the View button always do.
  const columns = useBusinessColumns("creditNotes", CREDIT_NOTE_KIT_COLUMNS);
  const show = columns.show;
  const span = 2 + CREDIT_NOTE_KIT_COLUMNS.filter((c) => c.hideable && show(c.id)).length;

  const creditNotes = data?.data ?? [];
  const meta = data?.meta;
  useClampPage(setPage, page, meta?.totalPages);

  // B238: the counters and tiles come from ONE server query over every note, never a client fetch-all that a page cap
  // truncates (the invoices page's B12 shape). The viewer's own calendar day anchors "last 30 days" (L-047).
  const { data: summary } = useCreditNoteSummary(todayLocalIso());
  const kpiCounts = summary?.counts ?? { total: 0, issued: 0, applied: 0, void: 0 };
  const stats = {
    openCredit: summary?.openCredit ?? 0,
    openCount: summary?.openCount ?? 0,
    issued30Value: summary?.issued30Value ?? 0,
    issued30Count: summary?.issued30Count ?? 0,
    topReason: summary?.topReason ?? "—",
    topReasonPct: summary?.topReasonPct ?? 0,
  };

  const totalPages = meta?.totalPages ?? 1;
  const hasActiveFilters = !!(search || statusFilter || dateFrom || dateTo);

  function clearFilters() {
    setSearch("");
    setStatusFilter("");
    setDateFrom("");
    setDateTo("");
    setPage(1);
  }

  return (
    <div className="space-y-5 p-6">
      <PageHeader
        title="Credit memos"
        subtitle="Issued from returns, disputes and manual adjustments, applied against invoices automatically."
        action={
          canCreate ? (
            <WriteButton
              leftIcon={<Plus className="h-4 w-4" />}
              onClick={() => setIsCreateOpen(true)}
            >
              New credit memo
            </WriteButton>
          ) : undefined
        }
      />

      {/* Stat tiles */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatTile
          label="Open credit"
          value={fmt(stats.openCredit)}
          hint={`${stats.openCount} ${stats.openCount === 1 ? "memo" : "memos"} with remaining balance`}
          money
        />
        <StatTile
          label="Issued, 30d"
          value={fmt(stats.issued30Value)}
          hint={`${stats.issued30Count} ${stats.issued30Count === 1 ? "memo" : "memos"} in the last 30 days`}
          money
        />
        <StatTile
          label="Top reason"
          value={stats.topReason}
          hint={
            stats.topReasonPct > 0
              ? `${stats.topReasonPct}% of credited value`
              : "No credited value yet"
          }
        />
      </div>

      {/* Filter + table card */}
      <div className="rounded-lg border border-surface-border bg-white shadow-card">
        {/* Filter bar */}
        <div className="flex flex-wrap items-center gap-2.5 border-b border-surface-border px-4 py-3">
          {STATUS_CHIPS.map((chip) => {
            const count =
              chip.value === ""
                ? kpiCounts.total
                : chip.value === "ISSUED"
                  ? kpiCounts.issued
                  : chip.value === "APPLIED"
                    ? kpiCounts.applied
                    : kpiCounts.void;
            const showCount = chip.value === "" || chip.value === "ISSUED";
            return (
              <button
                key={chip.value || "all"}
                onClick={() => {
                  setStatusFilter(chip.value);
                  setPage(1);
                }}
                className={cn(
                  "inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors",
                  statusFilter === chip.value
                    ? "border-navy bg-navy text-white"
                    : "border-surface-border bg-white text-navy hover:bg-surface-raised",
                )}
              >
                {chip.label}
                {showCount && count > 0 && (
                  <span
                    className={cn(
                      "font-mono text-[11px]",
                      statusFilter === chip.value ? "text-white/60" : "text-navy/40",
                    )}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}

          {/* Date range */}
          <div className="ml-auto flex items-center gap-1.5">
            <Calendar className="h-4 w-4 text-navy/70" />
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => {
                setDateFrom(e.target.value);
                setPage(1);
              }}
              className="h-8 w-32 rounded-lg border border-surface-border bg-white px-2 text-xs text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
              title="Issue date from"
            />
            <span className="text-navy/70">–</span>
            <input
              type="date"
              value={dateTo}
              min={dateFrom || undefined}
              onChange={(e) => {
                setDateTo(e.target.value);
                setPage(1);
              }}
              className="h-8 w-32 rounded-lg border border-surface-border bg-white px-2 text-xs text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
              title="Issue date to"
            />
            {(dateFrom || dateTo) && (
              <button
                onClick={() => {
                  setDateFrom("");
                  setDateTo("");
                  setPage(1);
                }}
                className="rounded p-1.5 text-navy/70 hover:text-danger transition-colors"
                title="Clear dates"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Search */}
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-navy/40" />
            <input
              type="search"
              placeholder="CN #, customer or invoice…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              className="h-8 w-full rounded-lg border border-surface-border bg-white pl-8 pr-3 text-xs text-navy placeholder:text-navy/40 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
            />
          </div>
          {columns.picker && (
            <div className="max-md:ml-auto">
              <ColumnPicker {...columns.picker} onPhone business />
            </div>
          )}
        </div>

        {/* Table */}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-surface-border bg-surface-raised">
              <tr>
                <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">
                  Credit memo
                </th>
                {show("customer") && (
                  <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">Customer</th>
                )}
                {show("source") && (
                  <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">Source</th>
                )}
                {show("amount") && (
                  <th className="px-4 py-3 text-right text-xs font-medium text-navy/70">Amount</th>
                )}
                {show("invoice") && (
                  <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">
                    Issued against
                  </th>
                )}
                {show("status") && (
                  <th className="px-4 py-3 text-left text-xs font-medium text-navy/70">Status</th>
                )}
                <th className="w-10 px-3 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border bg-white">
              {isLoading || columns.loading ? (
                <tr>
                  <td colSpan={span} className="px-4 py-12 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-navy/70" />
                  </td>
                </tr>
              ) : isError ? (
                <tr>
                  <td colSpan={span} className="px-4 py-12 text-center text-sm text-danger">
                    Failed to load credit memos. Please try again.
                  </td>
                </tr>
              ) : creditNotes.length === 0 ? (
                <tr>
                  <td colSpan={span} className="p-0">
                    {hasActiveFilters ? (
                      <EmptyState
                        variant="invoices"
                        title="No matching credit memos"
                        description="No credit memos match your current search and filters."
                        action={
                          <Button variant="secondary" size="sm" onClick={clearFilters}>
                            Clear filters
                          </Button>
                        }
                      />
                    ) : (
                      <EmptyState
                        variant="invoices"
                        title="No credit memos yet"
                        description="Issue a credit memo to refund or adjust a customer's balance."
                        action={
                          canCreate ? (
                            <WriteButton size="sm" onClick={() => setIsCreateOpen(true)}>
                              New credit memo
                            </WriteButton>
                          ) : undefined
                        }
                      />
                    )}
                  </td>
                </tr>
              ) : (
                creditNotes.map((cn: CreditNote) => (
                  <tr
                    key={cn.id}
                    onClick={() => router.push(`/credit-notes/${cn.id}`)}
                    className="cursor-pointer transition-colors hover:bg-surface-raised"
                  >
                    <td className="px-4 py-3 font-mono text-xs font-semibold text-navy">
                      {cn.creditNoteNumber}
                      {!show("status") && cn.status === "VOID" && VOID_MARK}
                    </td>
                    {show("customer") && (
                      <td className="px-4 py-3 font-medium text-navy">
                        {cn.customer?.businessName ?? "—"}
                      </td>
                    )}
                    {show("source") && (
                      <td className="px-4 py-3 text-navy/70">
                        <span className="line-clamp-1">{cn.reason || "—"}</span>
                      </td>
                    )}
                    {show("amount") && (
                      <td className="px-4 py-3 text-right money text-navy">
                        {fmt(Number(cn.amount))}
                        {/* A partially-applied note stays ISSUED — the face
                          amount alone reads as "untouched". */}
                        {Number(cn.amountUsed ?? 0) > 0 && openCreditBalance(cn) > 0 ? (
                          <span className="block text-xs font-semibold text-brand-600">
                            {fmt(openCreditBalance(cn))} left
                          </span>
                        ) : null}
                      </td>
                    )}
                    {show("invoice") && (
                      <td className="px-4 py-3">
                        {cn.invoiceId ? (
                          <span className="font-mono text-xs text-brand-600">
                            {cn.invoice?.invoiceNumber ?? cn.invoiceId}
                          </span>
                        ) : (
                          <span className="text-xs text-navy/40">—</span>
                        )}
                      </td>
                    )}
                    {show("status") && (
                      <td className="px-4 py-3">
                        <Badge status={cn.status} />
                      </td>
                    )}
                    <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                      <button
                        title="View credit memo"
                        onClick={() => router.push(`/credit-notes/${cn.id}`)}
                        className="rounded p-1.5 text-navy/70 hover:bg-surface-raised hover:text-navy transition-colors"
                      >
                        <Eye className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Compliance note + count */}
        <div className="flex items-center gap-2.5 border-t border-surface-border px-4 py-3">
          <ShieldCheck className="h-3.5 w-3.5 flex-shrink-0 text-accent-deep" />
          <span className="text-xs text-navy/70">
            Credits on regulated lines reverse category tax and post to the category ledger.
          </span>
          {meta && (
            <span className="ml-auto text-xs text-navy/70">
              {meta.total > 0
                ? `Showing ${(page - 1) * limit + 1}–${Math.min(page * limit, meta.total)} of ${meta.total}`
                : "Showing 0 of 0"}
            </span>
          )}
        </div>
      </div>

      {/* Pagination */}
      {meta && (
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <p className="text-sm text-navy/70">
              {meta.total > 0
                ? `Showing ${(page - 1) * limit + 1}–${Math.min(page * limit, meta.total)} of ${meta.total} credit memos`
                : "No credit memos found"}
            </p>
            <div className="flex items-center gap-1.5">
              <span className="text-xs text-navy/70">Per page:</span>
              <select
                value={limit}
                onChange={(e) => {
                  setLimit(Number(e.target.value));
                  setPage(1);
                }}
                className="h-8 rounded-lg border border-surface-border bg-white px-2 text-xs text-navy focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
              >
                {[10, 20, 50, 100].map((n) => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </select>
            </div>
          </div>
          {meta.totalPages > 1 && (
            <div className="flex items-center gap-1">
              <button
                disabled={page <= 1}
                onClick={() => setPage((p) => p - 1)}
                className="rounded border border-surface-border bg-white px-3 py-1.5 text-sm font-medium text-navy hover:bg-surface-raised disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                Previous
              </button>
              {Array.from({ length: Math.min(totalPages, 7) }, (_, i) => {
                const p = totalPages <= 7 ? i + 1 : page <= 4 ? i + 1 : page + i - 3;
                if (p < 1 || p > totalPages) return null;
                return (
                  <button
                    key={p}
                    onClick={() => setPage(p)}
                    className={cn(
                      "rounded border px-3 py-1.5 text-sm font-medium transition-colors",
                      p === page
                        ? "border-brand-500 bg-brand-500 text-white"
                        : "border-surface-border bg-white text-navy hover:bg-surface-raised",
                    )}
                  >
                    {p}
                  </button>
                );
              })}
              <button
                disabled={page >= totalPages}
                onClick={() => setPage((p) => p + 1)}
                className="rounded border border-surface-border bg-white px-3 py-1.5 text-sm font-medium text-navy hover:bg-surface-raised disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                Next
              </button>
            </div>
          )}
        </div>
      )}

      {/* Create modal */}
      <CreditMemoForm
        open={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        onSuccess={(id) => router.push(`/credit-notes/${id}`)}
      />
    </div>
  );
}

// The kit list takes the create form as `isOpen`; this page's form says `open`.
function KitCreateModal({ isOpen, onClose, onSuccess }: CreateCreditNoteModalProps) {
  return <CreditMemoForm open={isOpen} onClose={onClose} onSuccess={onSuccess} />;
}

// The list kit shows only where `useListKitEnabled` says so; its registry row is still off.
export default function CreditNotesPage() {
  const kit = useListKitEnabled("creditNotes");
  if (kit.loading) {
    return (
      <div className="space-y-2 p-6" aria-busy="true" data-testid="credit-notes-loading">
        {Array.from({ length: 6 }, (_, i) => (
          <div key={i} className="h-10 animate-pulse rounded bg-surface-raised" />
        ))}
      </div>
    );
  }
  return kit.enabled ? (
    <CreditNotesKitList StatTile={StatTile} CreateCreditNoteModal={KitCreateModal} />
  ) : (
    <LegacyCreditNotesPage />
  );
}
