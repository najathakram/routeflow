"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  MoreHorizontal,
  ArrowUp,
  ArrowDown,
  Plus,
  Eye,
  Calendar,
  X,
  Loader2,
  ChevronDown,
  ChevronUp,
  ChevronsUpDown,
  Trash2,
  Download,
  Printer,
} from "lucide-react";
import { Button, cn, useToast, EmptyState, Select } from "@routeflow/ui/web";
import { OPEN_INVOICE_STATUS_LIST } from "@/lib/open-invoice-status";
import { ToCollectChip } from "@/components/ToCollectChip";
import { MovedFromLabel } from "@/components/invoices/MovedFromLabel";
import { FollowUpView } from "./follow-up-view";
import { OldDraftsLine } from "./old-drafts-line";
import { RecordCard, RecordCardList } from "@/components/RecordCard";
import { FiltersDisclosure, activeFilterCount } from "@/components/FiltersDisclosure";
import { usePageTitle } from "@/lib/page-title-context";
import { useUrlFilters } from "@/lib/hooks/useUrlFilters";
import { useUrlSearch } from "@/lib/hooks/useUrlSearch";
import { useUrlPage, useClampPage } from "@/lib/hooks/useUrlPage";
import { ListPager } from "@/components/list-kit/ListPager";
import { useListPageSize } from "@/components/list-kit/useListPageSize";
import { downloadCsv, csvDate } from "@/lib/export";
import {
  getInvoiceList,
  useInvoices,
  useInvoiceKpiSummary,
  useDeleteInvoice,
  type Invoice,
  type InvoiceStatus,
} from "@/lib/api/invoices";
import { resolveInvoiceListBalance, resolveInvoiceListBalanceTone } from "./invoice-list-balance";
import { usePrintInvoice } from "@/lib/use-print-invoice";
import { invoiceListStatusParams } from "@/lib/invoice-list-filter";
import { useBookkeepingSummary } from "@/lib/api/bookkeeping";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { INVOICE_STATUS_LABEL, PREF } from "@routeflow/types";
import { usePreferences, useSavePreferences } from "@/lib/api/users";
import { useUrlSort } from "@/lib/hooks/useUrlSort";
import { useTenantToday } from "@/lib/tenant-timezone";
import {
  CustomerInvoiceStatusText,
  INVOICE_STATUS_TAB_ORDER,
  InvoiceStatusLegend,
  InvoiceStatusText,
} from "@/lib/invoice-status-display";
import { useAuth } from "@/lib/auth-context";
import { ReadOnlyHint, WriteButton } from "@/lib/read-only-gate";
import { InvoiceNoteCell } from "@/components/InvoiceNote";
import { useInvoicesSold } from "@/lib/api/invoices-sold";
import { InvoiceSoldCell } from "@/components/InvoiceSoldCell";
import { INVOICE_COLUMNS } from "./invoice-columns";
import { ColumnPicker } from "@/components/list-kit/ColumnPicker";
import { useBusinessColumns } from "@/lib/hooks/useBusinessColumns";
import { useStaffAccess } from "@/lib/staff-access";

/** Add calendar days to a YYYY-MM-DD date, in UTC end to end — mirrors
 *  invoices/new/page.tsx's addDaysIso (local-getter math loses a day across a
 *  DST boundary). */
function addDaysIso(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return iso;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The VIEWER'S current calendar day as YYYY-MM-DD. Deliberately NOT
 * `todayIso()` (which is `toISOString()`, i.e. the UTC day): the operator's
 * "today" is their local day, and both the due-soon chips and the Due Today
 * KPI tile must anchor on the same one — a UTC anchor rolls over hours early
 * for every negative-UTC-offset viewer, so the tile and the chip it triggers
 * would target different dates for part of every day. Mirrors
 * dispatch/page.tsx's todayLocalISO.
 */
function todayLocalIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** The invoice's issue date, falling back to when it was created. */
function invoiceDate(inv: Invoice): string {
  return (inv as any).issueDate ?? inv.createdAt;
}

/** The phone "More" menu of the header (same look as the Orders list's): every target is 44 px tall. */
function InvoicesMoreMenu({
  items,
}: {
  items: { label: string; onSelect: () => void; disabled?: boolean }[];
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label="More actions"
          className="inline-flex h-11 w-11 items-center justify-center rounded-ctl border border-line-strong bg-paper text-navy shadow-card transition-colors hover:bg-surface-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-navy focus-visible:ring-offset-2 md:hidden"
        >
          <MoreHorizontal className="h-4 w-4" aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={6}
          className="z-50 min-w-[10rem] rounded-lg border border-surface-border bg-white p-1 shadow-dropdown"
        >
          {items.map((item) => (
            <DropdownMenu.Item
              key={item.label}
              disabled={item.disabled}
              onSelect={item.onSelect}
              className="flex min-h-11 cursor-pointer items-center rounded-md px-3 text-sm text-navy outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-surface-raised"
            >
              {item.label}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * The same "unpaid" status set the API's `isOverdue` filter composes
 * server-side (invoices.service.ts findAll: SENT/VIEWED/PARTIAL/OVERDUE,
 * i.e. everything except DRAFT/PAID/VOID/WRITTEN_OFF). The due-soon chips
 * send this via the API's pre-existing `statuses` (plural) param so a
 * due-window query doesn't surface invoices that are already settled or not
 * yet issued — reusing the existing mechanism rather than inventing a new one.
 */
const UNPAID_STATUSES: string[] = [...OPEN_INVOICE_STATUS_LIST];

type DueChipKey = "today" | "tomorrow" | "7d";

const DUE_CHIPS: { key: DueChipKey; label: string }[] = [
  { key: "today", label: "Due today" },
  { key: "tomorrow", label: "Due tomorrow" },
  { key: "7d", label: "Next 7 days" },
];

// ─── Stat tile (Ledger idiom: overline · value · hint) ─────────────────────────

function StatTile({
  label,
  value,
  hint,
  money,
  valueClass,
  active,
  onClick,
  ariaLabel,
}: {
  label: string;
  value: string;
  hint?: string;
  money?: boolean;
  valueClass?: string;
  active?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
}) {
  const content = (
    <>
      <span className="eyebrow-label block">{label}</span>
      <span
        className={cn(
          "mt-0.5 block text-xl text-navy md:mt-1.5 md:text-2xl",
          money ? "money" : "font-semibold tracking-[-0.02em]",
          valueClass,
        )}
      >
        {value}
      </span>
      {hint && (
        <span className="mt-1 block text-xs text-navy/70 line-clamp-2 md:line-clamp-none">
          {hint}
        </span>
      )}
    </>
  );

  const base = "rounded-lg border bg-white p-3 text-left shadow-card md:p-4";

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={ariaLabel}
        className={cn(
          base,
          "cursor-pointer transition-all hover:bg-surface-raised",
          active ? "border-brand-200 ring-1 ring-inset ring-brand-200" : "border-surface-border",
        )}
      >
        {content}
      </button>
    );
  }

  return <div className={cn(base, "border-surface-border")}>{content}</div>;
}

// ─── Payment Summary (KPI stat tiles) ─────────────────────────────────────────

/** Below md the red Overdue total comes second; md and up keep the DOM order (`md:order-none`). */
const KPI_PHONE_ORDER: Record<string, string> = {
  "Total outstanding": "order-1 md:order-none",
  Overdue: "order-2 md:order-none",
  "Due today": "order-3 md:order-none",
  "Due within 30 days": "order-4 md:order-none",
};

function PaymentSummaryBar({
  activeFilter,
  onFilter,
  dueTodayActive,
  onDueTodayClick,
}: {
  activeFilter: string;
  onFilter: (status: string) => void;
  dueTodayActive: boolean;
  onDueTodayClick: () => void;
}) {
  // Calendar-date basis: the VIEWER's local calendar day, the same anchor the
  // due-soon chips send to the server (L-047 — never derived from the
  // server's own clock). B12: the six tiles are now computed server-side over
  // the tenant's whole OPEN set — `useInvoices({ limit: 999 })` silently
  // dropped whichever invoices page 1000+ would have held.
  const today = todayLocalIso();
  const { data: summary } = useInvoiceKpiSummary(today);
  const kpis = summary ?? {
    totalOutstanding: 0,
    dueToday: 0,
    dueIn30: 0,
    overdue: 0,
    avgDays: 0,
    awaitingConfirmationCount: 0,
  };

  const items = [
    {
      label: "Total outstanding",
      value: fmt(kpis.totalOutstanding),
      hint: undefined as string | undefined,
      money: true,
      valueClass: undefined as string | undefined,
      active: activeFilter === "SENT",
      onClick: () => onFilter(activeFilter === "SENT" ? "" : "SENT"),
      ariaLabel: undefined as string | undefined,
    },
    {
      label: "Due today",
      value: fmt(kpis.dueToday),
      hint: undefined as string | undefined,
      money: true,
      valueClass: kpis.dueToday > 0 ? "text-orange-500" : undefined,
      active: dueTodayActive,
      onClick: onDueTodayClick,
      ariaLabel: "Filter invoices due today",
    },
    {
      label: "Due within 30 days",
      value: fmt(kpis.dueIn30),
      hint: undefined as string | undefined,
      money: true,
      valueClass: undefined as string | undefined,
      active: false,
      onClick: undefined as (() => void) | undefined,
      ariaLabel: undefined as string | undefined,
    },
    {
      label: "Overdue",
      value: fmt(kpis.overdue),
      hint: undefined as string | undefined,
      money: true,
      valueClass: kpis.overdue > 0 ? "text-red-600" : undefined,
      active: activeFilter === "OVERDUE",
      onClick: () => onFilter(activeFilter === "OVERDUE" ? "" : "OVERDUE"),
      ariaLabel: undefined as string | undefined,
    },
    {
      label: "Avg. days to get paid",
      value: kpis.avgDays > 0 ? `${Math.round(kpis.avgDays)} days` : "—",
      hint: undefined as string | undefined,
      money: false,
      valueClass: undefined as string | undefined,
      active: activeFilter === "PAID",
      onClick: () => onFilter(activeFilter === "PAID" ? "" : "PAID"),
      ariaLabel: undefined as string | undefined,
    },
    {
      // F03/R2 (REG-B11) — count of DRAFT (unconfirmed) payments across all
      // invoices; not an invoice-status filter (DRAFT is a payment-level
      // status here), so this tile is a read-only counter, not a toggle.
      label: "Awaiting confirmation",
      value: String(kpis.awaitingConfirmationCount),
      hint: "Draft payments not yet counted as paid",
      money: false,
      valueClass: kpis.awaitingConfirmationCount > 0 ? "text-warning" : undefined,
      active: false,
      onClick: undefined as (() => void) | undefined,
      ariaLabel: undefined as string | undefined,
    },
  ];

  return (
    <div
      data-kpi-row
      className="flex snap-x gap-3 overflow-x-auto py-1 scrollbar-hide md:grid md:py-0 md:grid-cols-2 md:gap-4 md:overflow-visible lg:grid-cols-6"
    >
      {items.map((item) => (
        <div
          key={item.label}
          data-kpi-cell
          className={cn(
            "flex shrink-0 snap-start flex-col md:w-auto md:shrink [&>*]:flex-1",
            item.hint ? "w-[78%]" : "w-[46%]",
            KPI_PHONE_ORDER[item.label] ?? "order-5",
          )}
        >
          <StatTile
            label={item.label}
            value={item.value}
            hint={item.hint}
            money={item.money}
            valueClass={item.valueClass}
            active={item.active}
            onClick={item.onClick}
            ariaLabel={item.ariaLabel}
          />
        </div>
      ))}
    </div>
  );
}

// ─── Status filter tabs ────────────────────────────────────────────────────────

// W-1470 PR2: the words come from the shared status table (the rows and the status key read the same one).
const INVOICE_SORT_COLUMNS = ["issueDate", "invoiceNumber", "status", "dueDate", "total"] as const;

const STATUS_TABS = [
  { value: "", label: "All" },
  ...INVOICE_STATUS_TAB_ORDER.map((value) => ({
    value: value as string,
    label: value === "SENT" ? "Issued and sent" : INVOICE_STATUS_LABEL[value], // W-3600: one filter, both words
  })),
];

// ─── Page ─────────────────────────────────────────────────────────────────────

export default function InvoicesPage() {
  const router = useRouter();

  const { setTitle } = usePageTitle();
  const { user } = useAuth();
  const isCustomer = user?.role === "CUSTOMER";
  const { limited } = useStaffAccess(); // W-3531: a ready-made access has the list, without money sums and side doors
  // W-1470: the status word counts days on the TENANT's day (undefined while the zone loads: no count claimed).
  // GET /settings is staff-only: a CUSTOMER on this list never asks for the tenant day (no 403 per visit).
  const tenantDay = useTenantToday(!isCustomer);
  const [statusKeyOpen, setStatusKeyOpen] = React.useState(false);
  const statusKeyRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    setTitle("Invoices");
  }, [setTitle]);

  const { toast } = useToast();
  const deleteInvoice = useDeleteInvoice();
  const [confirmDeleteId, setConfirmDeleteId] = React.useState<string | null>(null);
  const printInvoice = usePrintInvoice();
  const [printingIds, setPrintingIds] = React.useState<ReadonlySet<string>>(() => new Set());

  /** The row actions (view, print, delete with its confirm), shared by the table row and the phone card. */
  const renderRowActions = (inv: Invoice, size: "table" | "card" = "table") => {
    // On the phone card every action is a 44px target with 8px between; the table keeps its small buttons.
    const card = size === "card";
    const tap = card ? "grid min-h-[44px] min-w-[44px] place-items-center " : "";
    return (
      <>
        {!isCustomer && confirmDeleteId === inv.id ? (
          <div className={card ? "flex items-center gap-2" : "flex items-center gap-1"}>
            <button
              title="Confirm delete"
              disabled={deleteInvoice.isPending}
              onClick={async () => {
                try {
                  await deleteInvoice.mutateAsync(inv.id);
                  setConfirmDeleteId(null);
                  toast({ title: "Invoice deleted", variant: "success" });
                } catch (err: any) {
                  setConfirmDeleteId(null);
                  toast({
                    title: "Delete failed",
                    description: err?.response?.data?.message ?? err?.message ?? "Unknown error",
                    variant: "error",
                  });
                }
              }}
              className={`${tap}rounded px-2 py-1 text-xs font-semibold text-white bg-danger hover:bg-danger/80 disabled:opacity-50 transition-colors`}
            >
              {deleteInvoice.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : "Delete"}
            </button>
            <button
              title="Cancel"
              onClick={() => setConfirmDeleteId(null)}
              className={`${tap}rounded p-1 text-navy/70 hover:text-navy transition-colors`}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <div className={card ? "flex items-center gap-2" : "flex items-center gap-0.5"}>
            {/* The phone card is itself the link, so it has no View button. */}
            {!card && (
              <button
                title="View invoice"
                aria-label={`View invoice ${inv.invoiceNumber}`}
                onClick={() => router.push(`/invoices/${inv.id}`)}
                className="rounded p-1.5 text-navy/70 hover:bg-white hover:text-navy transition-colors"
              >
                <Eye className="h-4 w-4" />
              </button>
            )}
            {!isCustomer && (
              <button
                title="Print invoice"
                aria-label={`Print invoice ${inv.invoiceNumber}`}
                disabled={printingIds.has(inv.id)}
                onClick={async () => {
                  if (printingIds.has(inv.id)) return;
                  setPrintingIds((prev) => new Set(prev).add(inv.id));
                  try {
                    // The one shared print path; it never throws and tells the user when it could not. Each row
                    // keeps its own spinner, and concurrent rows print independently (review finding F1).
                    await printInvoice.print(inv.id);
                  } finally {
                    setPrintingIds((prev) => {
                      const next = new Set(prev);
                      next.delete(inv.id);
                      return next;
                    });
                  }
                }}
                className={`${tap}rounded p-1.5 text-navy/70 hover:bg-white hover:text-navy transition-colors disabled:opacity-50`}
              >
                {printingIds.has(inv.id) ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Printer className="h-4 w-4" />
                )}
              </button>
            )}
            {!isCustomer && !limited && inv.status === "DRAFT" && (
              <button
                title="Delete invoice"
                aria-label={`Delete invoice ${inv.invoiceNumber}`}
                onClick={() => setConfirmDeleteId(inv.id)}
                className={`${tap}rounded p-1.5 text-navy/70 hover:bg-white hover:text-danger transition-colors`}
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        )}
      </>
    );
  };

  const [urlFilters, setFilter, , setFilters, writeParams] = useUrlFilters({
    status: "",
    dateFrom: "",
    dateTo: "",
    dueFrom: "",
    dueTo: "",
    toCollect: "", // SA-1026: "true" = only invoices that read To collect (staff)
    customerId: "", // the customer chip's link: one customer's list
    view: "", // P-30: "follow-up" = the Follow up view (staff)
  });
  const followUpOn = urlFilters.view === "follow-up" && !isCustomer && !limited;
  const toCollectOn = urlFilters.toCollect === "true" && !limited;
  const customerFilter = (urlFilters.customerId as string) ?? "";
  const statusFilter = (urlFilters.status as string) ?? "";
  const dateFrom = (urlFilters.dateFrom as string) ?? "";
  const dateTo = (urlFilters.dateTo as string) ?? "";
  const dueFrom = (urlFilters.dueFrom as string) ?? "";
  const dueTo = (urlFilters.dueTo as string) ?? "";

  // Due-soon chip windows, computed fresh each render off the viewer's LOCAL
  // calendar day — the same anchor the Due Today KPI tile uses, so the tile and
  // the chip it applies always target the same date. The server compares these
  // against dueDate, which is stored at UTC midnight, so a bare YYYY-MM-DD
  // (parsed as UTC midnight) lines up with the stored calendar date exactly.
  const todayStr = todayLocalIso();
  const tomorrowStr = addDaysIso(todayStr, 1);
  const in7Str = addDaysIso(todayStr, 7);

  const activeDueChip: DueChipKey | "" =
    !dueFrom && !dueTo
      ? ""
      : dueFrom === todayStr && dueTo === todayStr
        ? "today"
        : dueFrom === tomorrowStr && dueTo === tomorrowStr
          ? "tomorrow"
          : dueFrom === todayStr && dueTo === in7Str
            ? "7d"
            : "";

  function handleDueChipClick(key: DueChipKey) {
    if (activeDueChip === key) {
      setFilters({ dueFrom: "", dueTo: "" });
      return;
    }
    const window =
      key === "today"
        ? { dueFrom: todayStr, dueTo: todayStr }
        : key === "tomorrow"
          ? { dueFrom: tomorrowStr, dueTo: tomorrowStr }
          : { dueFrom: todayStr, dueTo: in7Str };
    setFilters(window);
  }

  // Due-soon chips imply "not yet settled" — when no explicit status tab is
  // picked, compose the SAME unpaid status set the API's isOverdue filter
  // already uses (server-side, invoices.service.ts findAll) via the
  // pre-existing `statuses` (plural) param, so a due window never surfaces
  // DRAFT/PAID/VOID/WRITTEN_OFF invoices. An explicit status tab still wins.
  const dueWindowActive = Boolean(dueFrom || dueTo);
  const composedStatuses = dueWindowActive && !statusFilter ? UNPAID_STATUSES : undefined;
  const [search, setSearch, debouncedSearch] = useUrlSearch();
  const [page, setPage] = useUrlPage("page", debouncedSearch);
  // IF-9b: the person's rows per page, else the business default, else 20.
  const pageSize = useListPageSize("invoices");
  const limit = pageSize.limit;
  // W-2143: the sort lives in the URL (Back, reload, opening an invoice keep it). With no URL sort the person's saved
  // sort applies, else the newest date then the newest made. A pick is saved for every device.
  const savePrefs = useSavePreferences();
  const savedSort = usePreferences().data?.[PREF.invoicesSort]?.split(":");
  const savedCol = INVOICE_SORT_COLUMNS.find((c) => c === savedSort?.[0]);
  const savedDir = savedSort?.[1] === "asc" || savedSort?.[1] === "desc" ? savedSort[1] : null;
  const [sortBy, sortOrder, setSort] = useUrlSort(
    INVOICE_SORT_COLUMNS,
    savedCol && savedDir ? savedCol : "issueDate",
    savedCol && savedDir ? savedDir : "desc",
    writeParams,
    false,
  );

  const toggleSort = (col: string) => {
    const dir = sortBy === col ? (sortOrder === "asc" ? "desc" : "asc") : "asc";
    setSort(col, dir);
    savePrefs.mutate({ [PREF.invoicesSort]: `${col}:${dir}` });
  };

  const ariaSort = (col: string) =>
    sortBy === col ? (sortOrder === "asc" ? "ascending" : "descending") : undefined;

  const SortIcon = ({ col }: { col: string }) => {
    if (sortBy !== col)
      return <ChevronsUpDown className="h-3.5 w-3.5 ml-0.5 text-navy/60 inline" />;
    return sortOrder === "asc" ? (
      <ChevronUp className="h-3.5 w-3.5 ml-0.5 inline" />
    ) : (
      <ChevronDown className="h-3.5 w-3.5 ml-0.5 inline" />
    );
  };

  // W-3665: the newest invoice date older than a week, on the business's calendar.
  const oldDraftsTo = tenantDay && !limited ? addDaysIso(tenantDay, -8) : "";
  const showOldDrafts = () => {
    statusKeyRef.current?.focus({ preventScroll: true }); // the pressed button goes away
    setSearch("");
    writeParams((params) => {
      for (const key of [...Object.keys(urlFilters), "search"]) params.delete(key);
      params.set("status", "DRAFT");
      params.set("dateTo", oldDraftsTo);
    });
  };

  // The filters, search and sort: the list and its CSV ask for the same.
  const listParams = {
    ...invoiceListStatusParams(statusFilter),
    statuses: composedStatuses,
    search: debouncedSearch || undefined,
    searchProducts: (!isCustomer && !!debouncedSearch) || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    dueFrom: dueFrom || undefined,
    dueTo: dueTo || undefined,
    toCollect: toCollectOn || undefined,
    customerId: customerFilter || undefined,
    sortBy,
    sortOrder,
  };
  const invoicesQuery = useInvoices({ ...listParams, page, limit }, { enabled: pageSize.ready });
  const { data, isError } = invoicesQuery;
  // W-2863: the columns the business shows (display only; a CUSTOMER sees everything).
  const columns = useBusinessColumns("invoices", INVOICE_COLUMNS);
  const show = columns.show;
  // The status cell also carries the staff's To collect chip, which has its own choice.
  const showToCollect = !isCustomer && show("toCollect");
  const showStatusCell = show("status") || showToCollect;
  const showNote = !isCustomer && show("note"); // W-3530: staff only
  const showSold = !isCustomer && show("sold"); // W-3656: staff only; shares the note's cell
  // With Status hidden nothing else says "late", "Void" or "Draft" in words (Due Date may be hidden
  // too): the word moves next to the Invoice #.
  const lateMark = (inv: Invoice) => {
    if (show("status")) return null;
    if (inv.status === "VOID" || inv.status === "DRAFT") {
      const word = inv.status === "VOID" ? "Void" : "Draft";
      return <span className="font-sans text-xs font-semibold text-navy/70">{word}</span>;
    }
    return resolveInvoiceListBalanceTone(inv) === "danger" ? (
      <span className="font-sans text-xs font-semibold text-danger">Overdue</span>
    ) : null;
  };
  // Invoice #, Customer and the actions, plus the columns that show.
  const span =
    3 +
    [
      show("date"),
      showSold || showNote,
      showStatusCell,
      show("dueDate"),
      show("total"),
      show("balance"),
    ].filter(Boolean).length;
  // Held until the page size is known; a held read is still loading, not an empty list.
  const isLoading = invoicesQuery.isLoading || (!pageSize.ready && !data) || columns.loading;

  const invoices = data?.data ?? [];
  // Asked once the columns are known, so only a list that shows the column asks.
  const soldOf = useInvoicesSold(invoicesQuery, showSold && !columns.loading, listParams.search);
  const soldCell = (inv: Invoice, card?: boolean) =>
    showSold && <InvoiceSoldCell sold={soldOf(inv.id)} of={inv.invoiceNumber} card={card} />;
  const meta = data?.meta;
  const totalPages = meta?.totalPages ?? 1;
  useClampPage(setPage, page, meta?.totalPages);

  const [isExporting, setIsExporting] = React.useState(false);

  const handleExport = async () => {
    if (isExporting) return;
    setIsExporting(true);
    try {
      const EXPORT_LIMIT = 1000;
      const res = await getInvoiceList({ ...listParams, page: 1, limit: EXPORT_LIMIT });
      const payload = res.data as { data: Invoice[]; meta?: { total?: number } };
      const rows = payload.data ?? [];
      downloadCsv(
        `invoices-${new Date().toISOString().split("T")[0]}.csv`,
        [
          "Invoice #",
          "Customer",
          "Issue Date",
          "Due Date",
          "Total",
          "Balance Due",
          "Status",
          "Private note",
        ],
        rows.map((inv) => [
          inv.invoiceNumber,
          inv.customer?.businessName ?? "",
          csvDate(inv.issueDate),
          csvDate(inv.dueDate),
          Number(inv.total ?? 0).toFixed(2),
          Number(inv.balanceDue ?? 0).toFixed(2),
          inv.status,
          inv.staffNote ?? "",
        ]),
      );
      const total = payload.meta?.total ?? rows.length;
      if (total > EXPORT_LIMIT) {
        toast({
          title: `Exported first ${EXPORT_LIMIT} rows`,
          description: `Narrow filters to export the remaining ${total - EXPORT_LIMIT}.`,
          variant: "warning",
        });
      }
    } catch (err) {
      toast({ title: "Export failed", description: (err as Error).message, variant: "error" });
    } finally {
      setIsExporting(false);
    }
  };

  // No setPage(1) here (nor beside any other setFilter/setSearch call on this
  // page): both useUrlFilters.setFilter and useUrlSearch already delete the
  // `page` param on every write. A second write from setPage would rebuild the
  // query from window.location.search BEFORE the router applied the filter
  // write, replacing the URL with the pre-filter one — silently reverting the
  // status/date the operator just picked.
  function handleFilterChange(status: string) {
    setFilter("status", status);
  }

  if (followUpOn) return <FollowUpView onExit={() => setFilter("view", "")} />;

  return (
    <div className="space-y-5 p-6">
      {/* Header: below md the title and New invoice share one row, the description is hidden and
          Export / Payments Received / Recurring live in a More menu; from md up it is the full
          header with plain buttons. Same layout as PageHeader. */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="shrink">
          <h2 className="whitespace-nowrap text-2xl font-bold text-navy">Invoices</h2>
          {!limited && (
            <p className="mt-1 hidden text-sm text-navy/70 md:block">
              Track receivables — what&apos;s outstanding, due soon, and overdue across your
              customers.
            </p>
          )}
        </div>
        {!isCustomer && (
          <div className="max-w-full shrink-0">
            <div className="flex flex-wrap items-center justify-end gap-2">
              {!limited && (
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={
                      isExporting ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Download className="h-3.5 w-3.5" />
                      )
                    }
                    onClick={handleExport}
                    disabled={isExporting}
                    title="Export filtered invoices as CSV"
                    className="hidden md:inline-flex"
                  >
                    {isExporting ? "Exporting…" : "Export"}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => router.push("/invoices/payments")}
                    className="hidden md:inline-flex"
                  >
                    Payments Received
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => router.push("/invoices/recurring")}
                    className="hidden md:inline-flex"
                  >
                    Recurring
                  </Button>
                  <InvoicesMoreMenu
                    items={[
                      {
                        label: isExporting ? "Exporting…" : "Export",
                        onSelect: handleExport,
                        disabled: isExporting,
                      },
                      {
                        label: "Payments Received",
                        onSelect: () => router.push("/invoices/payments"),
                      },
                      { label: "Recurring", onSelect: () => router.push("/invoices/recurring") },
                    ]}
                  />
                </>
              )}
              <WriteButton
                size="sm"
                className="min-h-[44px] md:min-h-0"
                leftIcon={<Plus className="h-4 w-4" />}
                onClick={() => router.push("/invoices/new")}
              >
                New invoice
              </WriteButton>
              <ReadOnlyHint className="basis-full text-right text-xs text-slate-600" />
            </div>
          </div>
        )}
      </div>

      {/* Payment Summary — KPI stat tiles */}
      {!limited && (
        <PaymentSummaryBar
          activeFilter={statusFilter}
          onFilter={handleFilterChange}
          dueTodayActive={activeDueChip === "today"}
          onDueTodayClick={() => handleDueChipClick("today")}
        />
      )}

      {/* Status filter tabs */}
      <div className="flex snap-x items-center gap-1 overflow-x-auto border-b border-surface-border scrollbar-hide">
        {STATUS_TABS.map((tab) => (
          <button
            key={tab.value}
            onClick={() => handleFilterChange(tab.value)}
            className={cn(
              "-mb-px inline-flex min-h-[44px] shrink-0 snap-start items-center whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors",
              statusFilter === tab.value
                ? "border-brand-500 text-brand-500"
                : "border-transparent text-navy/70 hover:text-navy",
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Due-soon chips */}
      <div className="flex snap-x items-center gap-2 overflow-x-auto py-1 scrollbar-hide md:flex-wrap md:overflow-visible md:py-0">
        {!isCustomer && !limited && (
          <button
            type="button"
            onClick={() => setFilter("view", "follow-up")}
            className="min-h-[44px] shrink-0 snap-start rounded-full border border-surface-border bg-white px-3 py-1.5 text-sm font-medium text-navy transition-colors hover:bg-surface-raised"
          >
            Follow up
          </button>
        )}
        {!isCustomer && !limited && (
          <button
            type="button"
            aria-pressed={toCollectOn}
            onClick={() => setFilter("toCollect", toCollectOn ? "" : "true")}
            className={cn(
              "min-h-[44px] shrink-0 snap-start rounded-full border px-3 py-1.5 text-sm font-medium transition-colors",
              toCollectOn
                ? "border-brand-500 bg-brand-500 text-white"
                : "border-surface-border bg-white text-navy hover:bg-surface-raised",
            )}
          >
            To collect
          </button>
        )}
        <span className="shrink-0 text-xs font-medium uppercase tracking-wider text-navy/70">
          Due:
        </span>
        {DUE_CHIPS.map((chip) => (
          <button
            key={chip.key}
            type="button"
            onClick={() => handleDueChipClick(chip.key)}
            className={cn(
              "min-h-[44px] shrink-0 snap-start whitespace-nowrap rounded-full border px-3 py-1.5 text-sm font-medium transition-colors md:min-h-0",
              activeDueChip === chip.key
                ? "border-brand-500 bg-brand-500 text-white"
                : "border-surface-border bg-white text-navy hover:bg-surface-raised",
            )}
          >
            {chip.label}
          </button>
        ))}
      </div>

      {/* Search is always visible. Below md the date fields open from a "Filters (n)" button that
          shares a row with the sort control; from md up everything is inline as before. */}
      <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-start">
        <input
          type="search"
          placeholder={isCustomer ? "Search by invoice # or customer…" : "Number, name, product"}
          aria-label="Search invoices"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="h-11 w-full rounded border border-surface-border bg-white px-3 text-sm text-navy placeholder:text-navy/70 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-9 md:w-56"
        />
        <FiltersDisclosure
          count={activeFilterCount({ dateFrom, dateTo })}
          toolbar={
            !isLoading && !isError && invoices.length > 0 ? (
              <div className="flex min-w-0 flex-1 items-center gap-1.5 md:hidden">
                <div className="min-w-0 flex-1">
                  <Select
                    aria-label="Sort invoices by"
                    options={[
                      { value: "issueDate", label: "Date" },
                      { value: "invoiceNumber", label: "Invoice #" },
                      { value: "status", label: "Status" },
                      { value: "dueDate", label: "Due Date" },
                      { value: "total", label: "Total" },
                    ]}
                    value={sortBy}
                    onChange={(e) => {
                      if (e.target.value !== sortBy) toggleSort(e.target.value);
                    }}
                    className="h-11"
                  />
                </div>
                <button
                  type="button"
                  onClick={() => toggleSort(sortBy)}
                  aria-label={sortOrder === "asc" ? "Sort descending" : "Sort ascending"}
                  className="grid h-11 w-11 shrink-0 place-items-center rounded-ctl border border-surface-border bg-white text-navy hover:bg-surface-raised"
                >
                  {sortOrder === "asc" ? (
                    <ArrowUp className="h-4 w-4" />
                  ) : (
                    <ArrowDown className="h-4 w-4" />
                  )}
                </button>
              </div>
            ) : undefined
          }
        >
          <div className="flex flex-col gap-2 md:flex-row md:flex-wrap md:items-center">
            <div className="flex flex-col gap-2 md:flex-row md:items-center md:gap-1.5">
              <Calendar className="hidden h-4 w-4 text-navy/70 md:block" />
              <label
                htmlFor="invoice-date-from"
                className="text-xs font-medium text-navy/70 md:sr-only"
              >
                From
              </label>
              <input
                id="invoice-date-from"
                type="date"
                value={dateFrom}
                onChange={(e) => setFilter("dateFrom", e.target.value)}
                max={dateTo || undefined}
                className="h-11 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-9 md:w-32"
                title="Issue date from"
              />
              <span className="hidden text-navy/70 md:inline">–</span>
              <label
                htmlFor="invoice-date-to"
                className="text-xs font-medium text-navy/70 md:sr-only"
              >
                To
              </label>
              <input
                id="invoice-date-to"
                type="date"
                value={dateTo}
                min={dateFrom || undefined}
                onChange={(e) => setFilter("dateTo", e.target.value)}
                className="h-11 w-full rounded border border-surface-border bg-white px-2 text-sm text-navy focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500 md:h-9 md:w-32"
                title="Issue date to"
              />
              {(dateFrom || dateTo) && (
                <button
                  onClick={() => setFilters({ dateFrom: "", dateTo: "" })}
                  className="grid min-h-[44px] place-items-center rounded border border-surface-border px-3 text-sm font-medium text-navy transition-colors hover:text-danger md:min-h-0 md:border-0 md:p-1 md:text-navy/70"
                  title="Clear dates"
                >
                  <span className="md:hidden">Clear dates</span>
                  <X className="hidden h-3.5 w-3.5 md:block" />
                </button>
              )}
            </div>
          </div>
        </FiltersDisclosure>
        {/* R-356 F1: the staff legend; a CUSTOMER sees the list as on master, with no key */}
        {!isCustomer && (
          <div className="mt-2 md:mt-1 md:min-w-[22rem] md:flex-1">
            {/* W-3665: fixed height and width, so the list stays put when the old drafts arrive. */}
            <div className="flex min-h-[44px] items-center gap-x-3 md:min-h-7">
              <button
                ref={statusKeyRef}
                type="button"
                aria-expanded={statusKeyOpen}
                onClick={() => setStatusKeyOpen((v) => !v)}
                className="shrink-0 text-xs font-medium text-navy/60 underline-offset-2 hover:underline"
              >
                Status key
              </button>
              {oldDraftsTo && !(statusFilter === "DRAFT" && dateTo === oldDraftsTo) && (
                <OldDraftsLine dateTo={oldDraftsTo} onShow={showOldDrafts} />
              )}
            </div>
            {statusKeyOpen && <InvoiceStatusLegend className="mt-1.5" />}
          </div>
        )}
        {columns.picker && <ColumnPicker {...columns.picker} onPhone business />}
      </div>

      {/* Phone cards — below md; the table below takes over from md up. Same balance helper and
          the same row actions as the table. While loading, on error or when empty, the table's own
          state rows show at every width. */}
      {!isLoading && !isError && invoices.length > 0 && (
        <RecordCardList>
          {invoices.map((inv: Invoice) => (
            <RecordCard
              key={inv.id}
              href={`/invoices/${inv.id}`}
              title={inv.invoiceNumber}
              amountLabel={show("balance") ? "Balance Due" : undefined}
              amount={show("balance") ? fmt(resolveInvoiceListBalance(inv)) : null}
              amountTone={resolveInvoiceListBalanceTone(inv)}
              subtitle={
                <>
                  <span className="block truncate" title={inv.customer?.businessName ?? undefined}>
                    {inv.customer?.businessName ?? "—"}
                  </span>
                  <MovedFromLabel movedFrom={inv.movedFrom} />
                </>
              }
              extra={
                <>
                  {soldCell(inv, true)}
                  {showNote && <InvoiceNoteCell inv={inv} card />}
                </>
              }
              badges={
                <>
                  {!show("status") ? null : isCustomer ? (
                    <CustomerInvoiceStatusText status={inv.status} dueDate={inv.dueDate} />
                  ) : (
                    <InvoiceStatusText
                      status={inv.status}
                      dueDate={inv.dueDate}
                      isOverdue={inv.isOverdue}
                      tenantDay={tenantDay}
                      total={inv.total}
                      balanceDue={inv.balanceDue}
                      emailed={inv.emailed}
                    />
                  )}
                  {showToCollect && <ToCollectChip state={inv.toCollect} />}
                  {lateMark(inv)}
                </>
              }
              meta={
                <span className="flex flex-wrap gap-x-2 gap-y-0.5">
                  {show("date") && <span>{fmtCalendarDate(invoiceDate(inv))}</span>}
                  {show("dueDate") && <span>Due {fmtCalendarDate(inv.dueDate)}</span>}
                  {show("total") && <span>Total {fmt(Number(inv.total))}</span>}
                </span>
              }
              actions={renderRowActions(inv, "card")}
            />
          ))}
        </RecordCardList>
      )}

      {/* Table — B750: the bare table clipped (overflow-hidden) instead of scrolling at 390px;
          an inner overflow-x-auto lets it scroll horizontally while the outer div keeps the
          rounded-corner clip, same pattern as the orders list table. */}
      <div
        className={cn(
          "overflow-hidden rounded-lg border border-surface-border bg-white",
          !isLoading && !isError && invoices.length > 0 && "hidden md:block",
        )}
      >
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="border-b border-surface-border bg-gray-50">
              <tr>
                {show("date") && (
                  <th
                    className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-navy/70 cursor-pointer select-none hover:text-navy transition-colors"
                    onClick={() => toggleSort("issueDate")}
                    aria-sort={ariaSort("issueDate")}
                  >
                    Date <SortIcon col="issueDate" />
                  </th>
                )}
                <th
                  className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-navy/70 cursor-pointer select-none hover:text-navy transition-colors"
                  onClick={() => toggleSort("invoiceNumber")}
                  aria-sort={ariaSort("invoiceNumber")}
                >
                  Invoice # <SortIcon col="invoiceNumber" />
                </th>
                <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-navy/70">
                  Customer
                </th>
                {(showSold || showNote) && (
                  <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-navy/70">
                    {showSold ? "What was sold" : "Note"}
                  </th>
                )}
                {showStatusCell &&
                  (show("status") ? (
                    <th
                      className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-navy/70 cursor-pointer select-none hover:text-navy transition-colors"
                      onClick={() => toggleSort("status")}
                      aria-sort={ariaSort("status")}
                    >
                      Status <SortIcon col="status" />
                    </th>
                  ) : (
                    <th className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-navy/70">
                      To collect
                    </th>
                  ))}
                {show("dueDate") && (
                  <th
                    className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wider text-navy/70 cursor-pointer select-none hover:text-navy transition-colors"
                    onClick={() => toggleSort("dueDate")}
                    aria-sort={ariaSort("dueDate")}
                  >
                    Due Date <SortIcon col="dueDate" />
                  </th>
                )}
                {show("total") && (
                  <th
                    className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider text-navy/70 cursor-pointer select-none hover:text-navy transition-colors"
                    onClick={() => toggleSort("total")}
                    aria-sort={ariaSort("total")}
                  >
                    Amount <SortIcon col="total" />
                  </th>
                )}
                {show("balance") && (
                  <th className="px-4 py-3 text-right text-xs font-semibold uppercase tracking-wider text-navy/70">
                    Balance Due
                  </th>
                )}
                <th className="w-20 px-3 py-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-surface-border bg-white">
              {isLoading ? (
                <tr>
                  <td colSpan={span} className="px-4 py-12 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-navy/70" />
                  </td>
                </tr>
              ) : isError ? (
                <tr>
                  <td colSpan={span} className="px-4 py-12 text-center text-sm text-danger">
                    Failed to load invoices. Please try again.
                  </td>
                </tr>
              ) : invoices.length === 0 ? (
                <tr>
                  <td colSpan={span} className="p-0">
                    {search ||
                    statusFilter ||
                    dateFrom ||
                    dateTo ||
                    dueFrom ||
                    dueTo ||
                    toCollectOn ||
                    customerFilter ? (
                      <EmptyState
                        variant="invoices"
                        title="No matching invoices"
                        description="No invoices match your current search and filters."
                        action={
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              setSearch("");
                              setFilters({
                                status: "",
                                dateFrom: "",
                                dateTo: "",
                                dueFrom: "",
                                dueTo: "",
                                toCollect: "",
                                customerId: "",
                              });
                            }}
                          >
                            Clear filters
                          </Button>
                        }
                      />
                    ) : (
                      <EmptyState
                        variant="invoices"
                        title="No invoices yet"
                        description="Create an invoice to bill a customer and start tracking receivables."
                        action={
                          !isCustomer ? (
                            <WriteButton size="sm" onClick={() => router.push("/invoices/new")}>
                              New invoice
                            </WriteButton>
                          ) : undefined
                        }
                      />
                    )}
                  </td>
                </tr>
              ) : (
                invoices.map((inv: Invoice) => {
                  const balance = resolveInvoiceListBalance(inv);
                  return (
                    <tr
                      key={inv.id}
                      onClick={() => router.push(`/invoices/${inv.id}`)}
                      className="group cursor-pointer transition-colors hover:bg-blue-50/40"
                    >
                      {show("date") && (
                        <td className="px-4 py-3 text-sm text-navy">
                          {fmtCalendarDate(invoiceDate(inv))}
                        </td>
                      )}
                      <td className="px-4 py-3">
                        <div className="flex flex-col gap-0.5">
                          <span className="font-mono text-xs font-semibold text-brand-500">
                            {inv.invoiceNumber}
                          </span>
                          {lateMark(inv)}
                          {show("source") && (
                            <span
                              className={cn(
                                "inline-flex w-fit items-center rounded-full px-1.5 py-px text-[10px] font-medium leading-tight",
                                (inv as any).orderId
                                  ? "bg-brand-50 text-brand-600"
                                  : "bg-surface-raised text-navy/70",
                              )}
                            >
                              {(inv as any).orderId ? "From Order" : "Manual"}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-medium text-navy">
                        {inv.customer?.businessName ?? "—"}
                        <MovedFromLabel movedFrom={inv.movedFrom} />
                      </td>
                      {(showSold || showNote) && (
                        <td
                          className={cn(
                            "max-w-[16rem] px-4 py-3",
                            showSold ? "min-w-[14rem]" : "min-w-[9rem]",
                          )}
                        >
                          {soldCell(inv)}
                          {showNote && <InvoiceNoteCell inv={inv} />}
                        </td>
                      )}
                      {showStatusCell && (
                        <td className="px-4 py-3">
                          <div className="flex flex-col items-start gap-1">
                            {!show("status") ? null : isCustomer ? (
                              <CustomerInvoiceStatusText
                                status={inv.status}
                                dueDate={inv.dueDate}
                              />
                            ) : (
                              <InvoiceStatusText
                                status={inv.status}
                                dueDate={inv.dueDate}
                                isOverdue={inv.isOverdue}
                                tenantDay={tenantDay}
                                total={inv.total}
                                balanceDue={inv.balanceDue}
                                emailed={inv.emailed}
                              />
                            )}
                            {showToCollect && <ToCollectChip state={inv.toCollect} />}
                          </div>
                        </td>
                      )}
                      {show("dueDate") && (
                        <td className="px-4 py-3 text-sm text-navy">
                          {fmtCalendarDate(inv.dueDate)}
                        </td>
                      )}
                      {show("total") && (
                        <td className="px-4 py-3 text-right text-sm font-medium text-navy">
                          {fmt(Number(inv.total))}
                        </td>
                      )}
                      {show("balance") && (
                        <td className="px-4 py-3 text-right">
                          <span
                            className={cn(
                              "text-sm font-semibold",
                              resolveInvoiceListBalanceTone(inv) === "danger"
                                ? "text-danger"
                                : "text-navy",
                            )}
                          >
                            {fmt(balance)}
                          </span>
                        </td>
                      )}
                      <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                        {renderRowActions(inv)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Pagination: the list kit pager (IF-9b) */}
      {meta && (
        <ListPager
          page={page}
          setPage={setPage}
          limit={limit}
          total={meta.total}
          totalPages={totalPages}
          noun="invoices"
          limits={pageSize.limits}
          onLimitChange={pageSize.setLimit}
        />
      )}
    </div>
  );
}
