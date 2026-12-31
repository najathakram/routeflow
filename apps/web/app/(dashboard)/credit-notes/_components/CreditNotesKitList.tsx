"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import type { ColumnDef } from "@tanstack/react-table";
import { Calendar, Eye, Plus, ShieldCheck, X } from "lucide-react";
import { Badge, Button, EmptyState, PageHeader, cn } from "@routeflow/ui/web";
import { usePageTitle } from "@/lib/page-title-context";
import {
  openCreditBalance,
  useCreditNoteSummary,
  useCreditNotes,
  type CreditNote,
} from "@/lib/api/credit-notes";
import { fmt, todayLocalIso } from "@/lib/formatting";
import { WriteButton } from "@/lib/read-only-gate";
import { useCreditMemoModes } from "./CreditMemoForm";
import { ColumnPicker } from "@/components/list-kit/ColumnPicker";
import { ListPager } from "@/components/list-kit/ListPager";
import { ListShell } from "@/components/list-kit/ListShell";
import { ListTable } from "@/components/list-kit/ListTable";
import { ListToolbar } from "@/components/list-kit/ListToolbar";
import { ViewsMenu } from "@/components/list-kit/ViewsMenu";
import {
  useListKit,
  useServerColumnStore,
  type ListKitColumn,
} from "@/components/list-kit/useListKit";
import { useBusinessColumns } from "@/lib/hooks/useBusinessColumns";
import { useUrlFilters } from "@/lib/hooks/useUrlFilters";
import { CREDIT_NOTE_STATUS_VALUES } from "@routeflow/types";

// Pilot 1 of the list kit (SA-1300 P-61b): the credit notes list on the shared Table, shown only
// when `useListKitEnabled("creditNotes")` says so. The legacy list in page.tsx is unchanged. The
// tiles and the create modal are the page's own pieces, handed in; the counters and tiles come from
// the server summary (B238), never from the rows on screen.

export interface StatTileProps {
  label: string;
  value: string;
  hint: string;
  money?: boolean;
}

export interface CreateCreditNoteModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (id: string) => void;
}

export interface CreditNotesKitListProps {
  StatTile: React.ComponentType<StatTileProps>;
  CreateCreditNoteModal: React.ComponentType<CreateCreditNoteModalProps>;
}

const STATUS_CHIPS: { value: string; label: string }[] = [
  { value: "", label: "All" },
  { value: "ISSUED", label: "Issued" },
  { value: "APPLIED", label: "Applied" },
  { value: "VOID", label: "Void" },
];

// `GET /credit-notes` orders by date only, so no column declares a sort key (K11): no header
// offers an order the server will not perform.
export const CREDIT_NOTE_KIT_COLUMNS: readonly ListKitColumn[] = [
  { id: "number", label: "Credit memo", hideable: false },
  { id: "customer", label: "Customer", hideable: true },
  { id: "source", label: "Source", hideable: true },
  { id: "amount", label: "Amount", hideable: true },
  { id: "invoice", label: "Issued against", hideable: true },
  { id: "status", label: "Status", hideable: true },
];

/** With Status hidden nothing else says a memo is void: the word moves next to its number. */
export const VOID_MARK = <span className="ml-2 text-xs font-semibold text-navy/70">Void</span>;

// The screen's URL filter params: what a saved view keeps and restores.
const URL_FILTERS = { status: "", dateFrom: "", dateTo: "" };
const PARAM_KEYS = Object.keys(URL_FILTERS);

const PAGE_SIZES = [10, 20, 50, 100] as const;

const DATE_INPUT =
  "h-8 w-32 rounded-lg border border-surface-border bg-white px-2 text-xs text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500";

export default function CreditNotesKitList({
  StatTile,
  CreateCreditNoteModal,
}: CreditNotesKitListProps) {
  const router = useRouter();
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    setTitle("Credit memos");
  }, [setTitle]);

  const store = useServerColumnStore("creditNotes");
  const [filters, setFilter, , setFilters, writeParams] = useUrlFilters(URL_FILTERS);
  const kit = useListKit({
    columns: CREDIT_NOTE_KIT_COLUMNS,
    store,
    defaultSort: { key: "createdAt", dir: "desc" },
    write: writeParams,
    paramKeys: PARAM_KEYS,
  });
  const { page, setPage } = kit;
  // W-2863: the business's choice wins; a person's saved view can only hide more.
  const business = useBusinessColumns("creditNotes", CREDIT_NOTE_KIT_COLUMNS);
  const showStatus = business.show("status");
  const columnVisibility = {
    ...Object.fromEntries(
      CREDIT_NOTE_KIT_COLUMNS.map((c) => [c.id, !c.hideable || business.show(c.id)]),
    ),
    ...kit.columnVisibility,
  };

  // An unknown ?status= is never sent to the API.
  const statusFilter = (CREDIT_NOTE_STATUS_VALUES as readonly string[]).includes(filters.status)
    ? filters.status
    : "";
  const { dateFrom, dateTo } = filters;
  const [limit, setLimit] = React.useState(20);
  const [isCreateOpen, setIsCreateOpen] = React.useState(false);
  const modes = useCreditMemoModes();
  const canCreate = modes.products || modes.amount; // same rule as the legacy page

  const { data, isLoading, isError } = useCreditNotes({
    status: statusFilter || undefined,
    search: kit.debouncedSearch || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    page,
    limit,
  });
  const creditNotes = data?.data ?? [];
  const meta = data?.meta;

  const { data: summary } = useCreditNoteSummary(todayLocalIso());
  const counts = summary?.counts ?? { total: 0, issued: 0, applied: 0, void: 0 };
  const openCount = summary?.openCount ?? 0;
  const issued30Count = summary?.issued30Count ?? 0;
  const topReasonPct = summary?.topReasonPct ?? 0;

  const hasActiveFilters = !!(kit.search || statusFilter || dateFrom || dateTo);

  function clearFilters() {
    // One URL write; the search box follows the URL.
    writeParams((params) => {
      for (const k of ["search", ...PARAM_KEYS]) params.delete(k);
    });
  }

  const columns = React.useMemo<ColumnDef<CreditNote, unknown>[]>(
    () => [
      {
        id: "number",
        header: "Credit memo",
        cell: ({ row }) => (
          <>
            <span className="font-mono text-xs font-semibold">{row.original.creditNoteNumber}</span>
            {!showStatus && row.original.status === "VOID" && VOID_MARK}
          </>
        ),
      },
      {
        id: "customer",
        header: "Customer",
        cell: ({ row }) => (
          <span className="font-medium">{row.original.customer?.businessName ?? "—"}</span>
        ),
      },
      {
        id: "source",
        header: "Source",
        cell: ({ row }) => (
          <span className="line-clamp-1 text-navy/70">{row.original.reason || "—"}</span>
        ),
      },
      {
        id: "amount",
        header: "Amount",
        meta: { className: "text-right money" },
        cell: ({ row }) => {
          const note = row.original;
          const left = openCreditBalance(note);
          return (
            <>
              {fmt(Number(note.amount))}
              {/* A partially-applied note stays ISSUED: the face amount alone reads as untouched. */}
              {Number(note.amountUsed ?? 0) > 0 && left > 0 ? (
                <span className="block text-xs font-semibold text-brand-600">{fmt(left)} left</span>
              ) : null}
            </>
          );
        },
      },
      {
        id: "invoice",
        header: "Issued against",
        cell: ({ row }) =>
          row.original.invoiceId ? (
            <span className="font-mono text-xs text-brand-600">
              {row.original.invoice?.invoiceNumber ?? row.original.invoiceId}
            </span>
          ) : (
            <span className="text-xs text-navy/40">—</span>
          ),
      },
      {
        id: "status",
        header: "Status",
        cell: ({ row }) => <Badge status={row.original.status} />,
      },
      {
        id: "actions",
        header: () => <span className="sr-only">View</span>,
        meta: { className: "w-10 px-3" },
        cell: ({ row }) => (
          <button
            type="button"
            title="View credit memo"
            aria-label={`View credit memo ${row.original.creditNoteNumber}`}
            onClick={(e) => {
              e.stopPropagation();
              router.push(`/credit-notes/${row.original.id}`);
            }}
            className="rounded p-1.5 text-navy/70 transition-colors hover:bg-surface-raised hover:text-navy"
          >
            <Eye className="h-4 w-4" />
          </button>
        ),
      },
    ],
    [router, showStatus],
  );

  const statusChips = STATUS_CHIPS.map((chip) => {
    const count =
      chip.value === ""
        ? counts.total
        : chip.value === "ISSUED"
          ? counts.issued
          : chip.value === "APPLIED"
            ? counts.applied
            : counts.void;
    const showCount = chip.value === "" || chip.value === "ISSUED";
    const active = statusFilter === chip.value;
    return (
      <button
        type="button"
        key={chip.value || "all"}
        aria-pressed={active}
        onClick={() => {
          setFilter("status", chip.value);
        }}
        className={cn(
          "inline-flex h-7 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-colors",
          active
            ? "border-navy bg-navy text-white"
            : "border-surface-border bg-white text-navy hover:bg-surface-raised",
        )}
      >
        {chip.label}
        {showCount && count > 0 && (
          <span className={cn("font-mono text-[11px]", active ? "text-white/60" : "text-navy/40")}>
            {count}
          </span>
        )}
      </button>
    );
  });

  const dateRange = (
    <div className="flex items-center gap-1.5">
      <Calendar className="h-4 w-4 text-navy/70" />
      <input
        type="date"
        aria-label="Issue date from"
        value={dateFrom}
        onChange={(e) => {
          setFilter("dateFrom", e.target.value);
        }}
        className={DATE_INPUT}
      />
      <span className="text-navy/70">–</span>
      <input
        type="date"
        aria-label="Issue date to"
        value={dateTo}
        min={dateFrom || undefined}
        onChange={(e) => {
          setFilter("dateTo", e.target.value);
        }}
        className={DATE_INPUT}
      />
      {(dateFrom || dateTo) && (
        <button
          type="button"
          onClick={() => {
            setFilters({ dateFrom: "", dateTo: "" });
          }}
          className="rounded p-1.5 text-navy/70 transition-colors hover:text-danger"
          title="Clear dates"
          aria-label="Clear dates"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );

  // F3: the table is wider than a phone, so the empty and error text sticks to the left edge at the
  // viewport's width instead of centring across the scrolling table.
  const pinToViewport = (node: React.ReactNode) => (
    <div data-testid="kit-empty-pin" className="sticky left-0 w-[calc(100vw-3rem)] max-w-full">
      {node}
    </div>
  );
  const emptyBody = isError ? (
    <span className="text-sm text-danger">Failed to load credit memos. Please try again.</span>
  ) : hasActiveFilters ? (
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
  );
  const emptyState = pinToViewport(emptyBody);

  return (
    <>
      <ListShell
        header={
          <>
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
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <StatTile
                label="Open credit"
                value={fmt(summary?.openCredit ?? 0)}
                hint={`${openCount} ${openCount === 1 ? "memo" : "memos"} with remaining balance`}
                money
              />
              <StatTile
                label="Issued, 30d"
                value={fmt(summary?.issued30Value ?? 0)}
                hint={`${issued30Count} ${issued30Count === 1 ? "memo" : "memos"} in the last 30 days`}
                money
              />
              <StatTile
                label="Top reason"
                value={summary?.topReason ?? "—"}
                hint={
                  topReasonPct > 0 ? `${topReasonPct}% of credited value` : "No credited value yet"
                }
              />
            </div>
          </>
        }
        toolbar={
          <ListToolbar
            search={kit.search}
            onSearchChange={(next) => {
              kit.setSearch(next);
              setPage(1);
            }}
            searchPlaceholder="CN #, customer or invoice…"
            filters={
              <>
                {statusChips}
                {dateRange}
              </>
            }
            columns={
              <>
                <ViewsMenu {...kit} />
                {business.picker && <ColumnPicker {...business.picker} onPhone business />}
              </>
            }
          />
        }
        footnote={
          <>
            <ShieldCheck className="h-3.5 w-3.5 flex-shrink-0 text-accent-deep" />
            <span className="text-xs text-navy/70">
              Credits on regulated lines reverse category tax and post to the category ledger.
            </span>
          </>
        }
        pager={
          meta && (
            <ListPager
              page={page}
              setPage={setPage}
              limit={limit}
              total={meta.total}
              totalPages={meta.totalPages}
              noun="credit memos"
              limits={PAGE_SIZES}
              onLimitChange={setLimit}
            />
          )
        }
      >
        <ListTable
          data={creditNotes}
          columns={columns}
          kitColumns={CREDIT_NOTE_KIT_COLUMNS}
          kit={{ ...kit, columnVisibility }}
          isLoading={isLoading || business.loading}
          emptyState={emptyState}
          onRowClick={(row) => router.push(`/credit-notes/${row.original.id}`)}
          className="rounded-none border-0"
        />
      </ListShell>
      <CreateCreditNoteModal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        onSuccess={(id) => router.push(`/credit-notes/${id}`)}
      />
    </>
  );
}
