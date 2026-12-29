import { roundMoney } from "@routeflow/pricing";
import { invoiceStatusView } from "@/lib/invoice-status-display";
import type { Invoice } from "@/lib/api/invoices";
import { daysPastDue } from "@/lib/days-past-due";
import { OPEN_INVOICE_STATUS_LIST } from "@/lib/open-invoice-status";

/**
 * The customer page's invoice history: the search debounce and the "Due soon" window (days). Rows a page come from the
 * list kit (IF-9b: `list.customerInvoices.pageSize`, else the business default, else 20).
 */
export const SEARCH_DEBOUNCE_MS = 300;
export const DUE_SOON_DAYS = 7;

export type HistoryFilter = "all" | "outstanding" | "overdue" | "due-soon" | "paid" | "void";

export const HISTORY_FILTERS: readonly { key: HistoryFilter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "outstanding", label: "Outstanding" },
  { key: "overdue", label: "Overdue" },
  { key: "due-soon", label: "Due soon" },
  { key: "paid", label: "Paid" },
  { key: "void", label: "Void" },
];

/** The sort keys the server's list allow-list accepts for this table. */
export type HistorySortKey = "invoiceNumber" | "issueDate" | "dueDate" | "total";

export interface HistoryQueryState {
  customerId: string;
  filter: HistoryFilter;
  search: string;
  sortBy: HistorySortKey;
  sortOrder: "asc" | "desc";
  page: number;
  limit: number;
}

export interface HistoryQueryParams {
  customerId: string;
  page: number;
  limit: number;
  sortBy: HistorySortKey;
  sortOrder: "asc" | "desc";
  statuses?: string[];
  status?: string;
  isOverdue?: boolean;
  dueWithinDays?: number;
  search?: string;
  searchProducts?: boolean;
}

/** The `useInvoices` params for one history view. Every filter runs on the server. */
export function historyQueryParams(state: HistoryQueryState): HistoryQueryParams {
  const params: HistoryQueryParams = {
    customerId: state.customerId,
    page: state.page,
    limit: state.limit,
    sortBy: state.sortBy,
    sortOrder: state.sortOrder,
  };
  switch (state.filter) {
    case "outstanding":
      params.statuses = [...OPEN_INVOICE_STATUS_LIST];
      break;
    case "overdue":
      params.isOverdue = true;
      break;
    case "due-soon":
      params.dueWithinDays = DUE_SOON_DAYS;
      break;
    case "paid":
      params.status = "PAID";
      break;
    case "void":
      params.status = "VOID";
      break;
    default:
      break;
  }
  const search = state.search.trim();
  if (search) Object.assign(params, { search, searchProducts: true });
  return params;
}

/** The list API's row ceiling (`limit` ≤ 1000): the CSV holds at most this many invoices. */
export const HISTORY_EXPORT_LIMIT = 1000;

/** The CSV export runs the view's own server filters, search and sort, from page 1 at the export limit. */
export function historyExportParams(
  state: Omit<HistoryQueryState, "page" | "limit"> & { page?: number },
): HistoryQueryParams {
  return historyQueryParams({ ...state, page: 1, limit: HISTORY_EXPORT_LIMIT });
}

export const HISTORY_CSV_HEADERS = [
  "Invoice #",
  "Date",
  "Due Date",
  "Total",
  "Paid",
  "Credit",
  "Advance",
  "Balance Due",
  "Days overdue",
  "Status",
] as const;

const money = (n: number | null | undefined) => roundMoney(Number(n ?? 0)).toFixed(2);
const day = (d: string | null | undefined) => (d ? d.split("T")[0] : "");

/** The CSV rows: the same figures the table shows (cash paid; credit and advance each apart, R-455; days overdue on the tenant day). */
export function historyCsvRows(
  invoices: ReadonlyArray<
    Pick<
      Invoice,
      | "invoiceNumber"
      | "issueDate"
      | "dueDate"
      | "total"
      | "balanceDue"
      | "status"
      | "paidAmount"
      | "creditApplied"
      | "advanceApplied"
      | "isOverdue"
      | "emailed"
    >
  >,
  tenantDay: string | undefined,
): (string | number)[][] {
  return invoices.map((inv) => {
    const { paid, credit, advance, daysOverdue } = invoiceRowFigures(inv, tenantDay);
    return [
      inv.invoiceNumber,
      day(inv.issueDate),
      day(inv.dueDate),
      money(inv.total),
      money(paid),
      money(credit),
      money(advance),
      money(inv.balanceDue),
      daysOverdue ? daysOverdue : "", // as the table: no count shows a dash, never 0
      // R-581: the word the table shows (the one staff status rule), never the raw status.
      invoiceStatusView(inv.status, inv.dueDate, {
        isOverdue: inv.isOverdue,
        tenantDay,
        emailed: inv.emailed,
      }).label,
    ];
  });
}

/**
 * The Paid / credit / advance / Days overdue cells of one row. Paid is the server's cash `paidAmount`; credit-note money
 * and advance money are each shown beside it under their own word (R-455: never folded into one "credit" figure, and
 * never into Paid); days overdue only when the server says the invoice is overdue.
 */
export function invoiceRowFigures(
  inv: Pick<Invoice, "paidAmount" | "creditApplied" | "advanceApplied" | "isOverdue" | "dueDate">,
  tenantDay: string | undefined,
): { paid: number; credit: number; advance: number; daysOverdue: number | null } {
  return {
    paid: inv.paidAmount ?? 0,
    credit: roundMoney(inv.creditApplied ?? 0),
    advance: roundMoney(inv.advanceApplied ?? 0),
    daysOverdue: inv.isOverdue === true && tenantDay ? daysPastDue(tenantDay, inv.dueDate) : null,
  };
}
