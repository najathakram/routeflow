"use client";

import * as React from "react";
import Link from "next/link";
import {
  ChevronDown,
  ChevronUp,
  Download,
  FileDown,
  FileText,
  Loader2,
  Plus,
  Printer,
} from "lucide-react";
import { PREF } from "@routeflow/types";
import { Card, cn, useToast } from "@routeflow/ui/web";
import { OpenBalanceButton } from "@/components/account-statement/OpenBalanceButton";
import { ListPager } from "@/components/list-kit/ListPager";
import { useListPageSize } from "@/components/list-kit/useListPageSize";
import {
  getInvoiceList,
  useDownloadInvoicePdf,
  useInvoices,
  type Invoice,
} from "@/lib/api/invoices";
import { usePreferences, useSavePreferences } from "@/lib/api/users";
import type { CustomerStatement } from "@/lib/api/customers";
import {
  HISTORY_CSV_HEADERS,
  HISTORY_EXPORT_LIMIT,
  HISTORY_FILTERS,
  SEARCH_DEBOUNCE_MS,
  historyCsvRows,
  historyExportParams,
  historyQueryParams,
  invoiceRowFigures,
  type HistoryFilter,
  type HistorySortKey,
} from "@/lib/customer-invoice-history";
import { csvFilename, downloadCsv } from "@/lib/export";
import { statementMoney } from "@/lib/customer-statement-display";
import { fmt, fmtCalendarDate } from "@/lib/formatting";
import { useBusinessColumns } from "@/lib/hooks/useBusinessColumns";
import { usePrintInvoice } from "@/lib/use-print-invoice";
import { WriteLink } from "@/lib/read-only-gate";
import { useInvoicesSold } from "@/lib/api/invoices-sold";
import { InvoiceSoldCell } from "@/components/InvoiceSoldCell";
import { InvoiceNoteCell } from "@/components/InvoiceNote";
import { MovedFromLabel } from "@/components/invoices/MovedFromLabel";
import { INVOICE_COLUMNS } from "../../../invoices/invoice-columns";
import { renderInvoiceStatus } from "../invoice-status-badge";

const SORTABLE: readonly { key: HistorySortKey; label: string; align: string }[] = [
  { key: "invoiceNumber", label: "Invoice #", align: "px-6" },
  { key: "issueDate", label: "Date", align: "px-4" },
  { key: "dueDate", label: "Due Date", align: "px-4" },
  { key: "total", label: "Total", align: "px-4 text-right" },
];

/**
 * W-1468: the customer page's Invoices tab. The list is server-paged (25 a page), filtered, searched and sorted by the
 * list API, so a customer with hundreds of invoices can find any of them; the figures are the server's own.
 */
export function CustomerInvoiceHistory({
  customerId,
  statement,
  statementFailed,
  tenantDay,
}: {
  customerId: string;
  statement: CustomerStatement | undefined;
  statementFailed: boolean;
  tenantDay: string | undefined;
}) {
  const [filter, setFilter] = React.useState<HistoryFilter>("all");
  const [searchText, setSearchText] = React.useState("");
  const [search, setSearch] = React.useState("");
  // W-3824: the person's saved sort, on any device; anything this tab can't sort by is newest first.
  const savePrefs = useSavePreferences();
  const saved = usePreferences().data?.[PREF.customerInvoicesSort];
  const [picked, setPicked] = React.useState<string>();
  const [savedKey, savedOrder] = (picked ?? saved ?? "").split(":");
  const savedColumn = SORTABLE.find((c) => c.key === savedKey)?.key;
  const sortBy = savedColumn ?? "issueDate";
  const sortOrder = savedColumn && savedOrder === "asc" ? "asc" : "desc";
  const [page, setPage] = React.useState(1);
  const pageSize = useListPageSize("customerInvoices");
  const limit = pageSize.limit;
  const columns = useBusinessColumns("invoices", INVOICE_COLUMNS);
  const showSold = columns.show("sold"); // W-3656: off in the invoices list = off here
  const showNote = columns.show("note"); // the invoices list's own rule, so hidden there is hidden here
  const printInvoice = usePrintInvoice();
  const [printingIds, setPrintingIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const downloadPdf = useDownloadInvoicePdf();
  const [downloadingIds, setDownloadingIds] = React.useState<ReadonlySet<string>>(() => new Set());
  const [exporting, setExporting] = React.useState(false);
  const { toast } = useToast();

  // Debounce the search box; a changed search starts again from page 1.
  React.useEffect(() => {
    if (searchText === search) return;
    const timer = setTimeout(() => {
      setSearch(searchText);
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchText, search]);

  const invoicesQuery = useInvoices(
    historyQueryParams({ customerId, filter, search, sortBy, sortOrder, page, limit }),
    { enabled: pageSize.ready },
  );
  const {
    data: invoicesData,
    isLoading: invoicesQueryLoading,
    isError: invoicesFailed,
    refetch,
  } = invoicesQuery;
  const invoicesLoading = invoicesQueryLoading || (!pageSize.ready && !invoicesData);
  const invoices = invoicesData?.data ?? [];
  const soldOf = useInvoicesSold(invoicesQuery, showSold && !columns.loading, search || undefined);
  const meta = invoicesData?.meta;
  const total = meta?.total ?? invoices.length;
  const totalPages = meta?.totalPages ?? 1;
  const narrowed = filter !== "all" || search.trim() !== "";

  // R-455: when the total shrinks under the current page (an invoice voided or paid elsewhere, then a refetch), step
  // back to the last page that exists instead of showing an empty page with "Showing 51–25 of 25".
  const lastPage = meta ? Math.max(1, meta.totalPages) : null;
  React.useEffect(() => {
    if (lastPage !== null && page > lastPage) setPage(lastPage);
  }, [lastPage, page]);

  const pickFilter = (key: HistoryFilter) => {
    setFilter(key);
    setPage(1);
  };
  const toggleSort = (key: HistorySortKey) => {
    const next = `${key}:${key === sortBy && sortOrder === "desc" ? "asc" : "desc"}`;
    setPicked(next);
    savePrefs.mutate({ [PREF.customerInvoicesSort]: next });
    setPage(1);
  };
  const printRow = async (id: string) => {
    if (printingIds.has(id)) return;
    setPrintingIds((prev) => new Set(prev).add(id));
    try {
      // The one shared print path; it never throws and tells the user when it could not. Each row keeps its own
      // spinner, and concurrent rows print independently.
      await printInvoice.print(id);
    } finally {
      setPrintingIds((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  // LT-4 (row 02 follow-up): one invoice's PDF from its row, through the shared two-step download (RF-075: the
  // storage URL needs the JWT, so the blob is saved through a same-origin object URL, never window.open).
  // R-581: awaited per call. `mutate`'s per-call callbacks fire only for the latest call (TanStack Query v5), so a
  // second row's download would drop the first one's save, its error toast and its spinner.
  const downloadRow = async (inv: Pick<Invoice, "id" | "invoiceNumber">) => {
    if (downloadingIds.has(inv.id)) return;
    setDownloadingIds((prev) => new Set(prev).add(inv.id));
    try {
      const { blob } = await downloadPdf.mutateAsync(inv.id);
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = `${inv.invoiceNumber || inv.id}.pdf`;
      a.rel = "noopener noreferrer";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
    } catch {
      toast({
        title: "Couldn't download the PDF",
        description: "Try again.",
        variant: "error",
      });
    } finally {
      setDownloadingIds((prev) => {
        const next = new Set(prev);
        next.delete(inv.id);
        return next;
      });
    }
  };

  // The CSV runs the view's own server filters, search and sort, from page 1 (up to the list API's 1,000 rows),
  // and writes the same figures the table shows.
  const exportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const res = await getInvoiceList(
        historyExportParams({ customerId, filter, search, sortBy, sortOrder, page }),
      );
      const payload = res.data as { data?: Invoice[]; meta?: { total?: number } };
      const list = payload.data ?? [];
      downloadCsv(
        csvFilename("customer-invoices"),
        [...HISTORY_CSV_HEADERS],
        historyCsvRows(list, tenantDay),
      );
      const all = payload.meta?.total ?? list.length;
      if (all > HISTORY_EXPORT_LIMIT) {
        toast({
          title: `Exported the first ${HISTORY_EXPORT_LIMIT.toLocaleString("en-US")} invoices`,
          description: "Narrow the filters to export the rest.",
          variant: "warning",
        });
      }
    } catch {
      // B986: never a raw server message in the UI; the toast says what to do.
      toast({
        title: "Couldn't export the CSV",
        description: "Try again.",
        variant: "error",
      });
    } finally {
      setExporting(false);
    }
  };

  // B110: the Outstanding card reads the statement's own `outstandingAmount` — computed server-side over the customer's
  // WHOLE open invoice set — never a reduce over this tab's page (which undercounted once a customer had more open
  // invoices than fit one page). m8: "Overdue" is the statement's `overdueAmount` for the same reason.
  const outstandingTotal = statement?.outstandingAmount ?? 0;
  const overdueTotal = statement?.overdueAmount ?? 0;
  const outstandingText = statementMoney(
    statement,
    statementFailed,
    (x) => x.outstandingAmount,
    fmt,
  );
  const overdueText = statementMoney(statement, statementFailed, (x) => x.overdueAmount, fmt);

  return (
    <>
      {/* Summary bar */}
      <div className="mb-5 grid grid-cols-2 gap-4 sm:grid-cols-3">
        <Card>
          <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">
            Open balance
          </p>
          <p
            className={`mt-1 text-xl font-bold ${outstandingTotal > 0 ? "text-danger" : "text-success"}`}
          >
            <OpenBalanceButton customerId={customerId} unavailable={statementFailed || !statement}>
              {outstandingText}
            </OpenBalanceButton>
          </p>
        </Card>
        <Card>
          <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">Overdue</p>
          <p className={`mt-1 text-xl font-bold ${overdueTotal > 0 ? "text-danger" : "text-navy"}`}>
            {overdueText}
          </p>
        </Card>
        <Card>
          <p className="text-xs font-semibold uppercase tracking-wider text-navy/70">
            Total Invoices
          </p>
          {/* The count follows the active filter (the list's own meta.total), as it always has. */}
          <p className="mt-1 text-xl font-bold text-navy">{total}</p>
        </Card>
      </div>

      <Card>
        {/* Header row */}
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {HISTORY_FILTERS.map(({ key, label }) => (
              <button
                key={key}
                type="button"
                onClick={() => pickFilter(key)}
                className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                  filter === key
                    ? "bg-brand text-white"
                    : "bg-surface-secondary text-navy/70 hover:bg-surface-border"
                }`}
              >
                {label}
              </button>
            ))}
            <input
              type="search"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Invoice # or product"
              aria-label="Search invoices"
              className="w-full rounded-lg border border-surface-border bg-white px-3 py-1 text-xs text-navy placeholder:text-navy/50 sm:ml-1 sm:w-56"
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void exportCsv()}
              disabled={exporting || total === 0}
              className="inline-flex items-center gap-1.5 rounded-lg bg-surface-secondary px-3 py-1.5 text-xs font-semibold text-navy hover:bg-surface-border disabled:opacity-50"
            >
              {exporting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              Export CSV
            </button>
            <WriteLink
              href={`/invoices/new?customerId=${customerId}`}
              className="inline-flex items-center gap-1.5 rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand/90"
            >
              <Plus className="h-3.5 w-3.5" />
              New Invoice
            </WriteLink>
          </div>
        </div>

        {/* Invoice table */}
        {invoicesLoading ? (
          <p className="py-8 text-center text-sm text-navy/70">Loading invoices…</p>
        ) : invoicesFailed ? (
          <div className="py-10 text-center">
            <p className="text-sm font-medium text-navy/70">Couldn&apos;t load invoices</p>
            <button
              type="button"
              onClick={() => void refetch()}
              className="mt-3 rounded-lg bg-surface-secondary px-3 py-1.5 text-xs font-semibold text-navy hover:bg-surface-border"
            >
              Retry
            </button>
          </div>
        ) : invoices.length === 0 ? (
          narrowed ? (
            <div className="py-10 text-center">
              <FileText className="mx-auto mb-3 h-8 w-8 text-navy/20" />
              <p className="text-sm font-medium text-navy/70">No invoices match</p>
            </div>
          ) : (
            <div className="py-10 text-center">
              <FileText className="mx-auto mb-3 h-8 w-8 text-navy/20" />
              <p className="text-sm font-medium text-navy/70">No invoices found</p>
              <WriteLink
                href={`/invoices/new?customerId=${customerId}`}
                className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-white hover:bg-brand/90"
              >
                <Plus className="h-3.5 w-3.5" />
                Create Invoice
              </WriteLink>
            </div>
          )
        ) : (
          <div className="-mx-6 -mb-6 overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-surface-border bg-surface-secondary text-left text-xs font-semibold uppercase tracking-wider text-navy/70">
                  {SORTABLE.map((col) => (
                    <SortHeader
                      key={col.key}
                      col={col}
                      sortBy={sortBy}
                      sortOrder={sortOrder}
                      onSort={toggleSort}
                    />
                  ))}
                  <th className="px-4 py-3 text-right">Paid</th>
                  <th className="px-4 py-3 text-right">Balance Due</th>
                  <th className="px-4 py-3 text-right">Days overdue</th>
                  {(showSold || showNote) && (
                    <th className="px-4 py-3">{showSold ? "What was sold" : "Note"}</th>
                  )}
                  <th className="px-6 py-3">Status</th>
                  <th className="w-20 px-3 py-3">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-surface-border">
                {invoices.map((inv) => {
                  const isOverdue = inv.isOverdue === true; // the server's one rule (row 318c), not status
                  const balanceDue = inv.balanceDue ?? 0;
                  const { paid, credit, advance, daysOverdue } = invoiceRowFigures(inv, tenantDay);
                  return (
                    <tr key={inv.id} className="transition-colors hover:bg-surface-secondary/40">
                      <td className="px-6 py-3">
                        <Link
                          href={`/invoices/${inv.id}`}
                          className="font-semibold text-brand hover:underline"
                        >
                          {inv.invoiceNumber}
                        </Link>
                        <MovedFromLabel movedFrom={inv.movedFrom} />
                      </td>
                      <td className="px-4 py-3 text-navy/70">
                        {inv.issueDate ? fmtCalendarDate(inv.issueDate) : "—"}
                      </td>
                      <td
                        className={`px-4 py-3 ${isOverdue ? "font-semibold text-danger" : "text-navy/70"}`}
                      >
                        {inv.dueDate ? fmtCalendarDate(inv.dueDate) : "—"}
                      </td>
                      <td className="px-4 py-3 text-right text-navy">{fmt(inv.total)}</td>
                      <td className="px-4 py-3 text-right text-navy">
                        {fmt(paid)}
                        {credit > 0 && (
                          <span className="block text-xs text-navy/70">+{fmt(credit)} credit</span>
                        )}
                        {advance > 0 && (
                          <span className="block text-xs text-navy/70">
                            +{fmt(advance)} advance
                          </span>
                        )}
                      </td>
                      <td
                        className={`px-4 py-3 text-right font-semibold ${balanceDue > 0 ? "text-danger" : "text-success"}`}
                      >
                        {fmt(balanceDue)}
                      </td>
                      <td
                        className={`px-4 py-3 text-right ${daysOverdue ? "text-danger" : "text-navy/70"}`}
                      >
                        {daysOverdue ? `${daysOverdue} ${daysOverdue === 1 ? "day" : "days"}` : "—"}
                      </td>
                      {(showSold || showNote) && (
                        <td
                          className={cn(
                            "max-w-[16rem] px-4 py-3",
                            showSold ? "min-w-[14rem]" : "min-w-[9rem]",
                          )}
                        >
                          {showSold && (
                            <InvoiceSoldCell sold={soldOf(inv.id)} of={inv.invoiceNumber} />
                          )}
                          {showNote && <InvoiceNoteCell inv={inv} />}
                        </td>
                      )}
                      <td className="px-6 py-3">
                        {renderInvoiceStatus(inv.status, inv.dueDate, {
                          isOverdue: inv.isOverdue,
                          tenantDay,
                          emailed: inv.emailed,
                        })}
                      </td>
                      <td className="px-3 py-3">
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            title="Download PDF"
                            aria-label={`Download invoice ${inv.invoiceNumber} as PDF`}
                            disabled={downloadingIds.has(inv.id)}
                            onClick={() => void downloadRow(inv)}
                            className="rounded p-1.5 text-navy/70 transition-colors hover:bg-white hover:text-navy disabled:opacity-50"
                          >
                            {downloadingIds.has(inv.id) ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <FileDown className="h-4 w-4" />
                            )}
                          </button>
                          <button
                            type="button"
                            title="Print invoice"
                            aria-label={`Print invoice ${inv.invoiceNumber}`}
                            disabled={printingIds.has(inv.id)}
                            onClick={() => void printRow(inv.id)}
                            className="rounded p-1.5 text-navy/70 transition-colors hover:bg-white hover:text-navy disabled:opacity-50"
                          >
                            {printingIds.has(inv.id) ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <Printer className="h-4 w-4" />
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {!invoicesLoading && !invoicesFailed && total > 0 && (
          <div className="mt-4 pt-6">
            <ListPager
              page={page}
              setPage={setPage}
              limit={limit}
              total={total}
              totalPages={totalPages}
              noun="invoices"
              limits={pageSize.limits}
              onLimitChange={pageSize.setLimit}
            />
          </div>
        )}
      </Card>
    </>
  );
}

function SortHeader({
  col,
  sortBy,
  sortOrder,
  onSort,
}: {
  col: { key: HistorySortKey; label: string; align: string };
  sortBy: HistorySortKey;
  sortOrder: "asc" | "desc";
  onSort: (key: HistorySortKey) => void;
}) {
  const active = sortBy === col.key;
  return (
    <th
      className={`${col.align} py-3`}
      aria-sort={active ? (sortOrder === "asc" ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        onClick={() => onSort(col.key)}
        className="inline-flex items-center gap-1 font-semibold uppercase tracking-wider hover:text-navy"
      >
        {col.label}
        {active &&
          (sortOrder === "asc" ? (
            <ChevronUp className="h-3 w-3" />
          ) : (
            <ChevronDown className="h-3 w-3" />
          ))}
      </button>
    </th>
  );
}
