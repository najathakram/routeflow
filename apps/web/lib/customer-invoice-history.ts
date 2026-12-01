import { roundMoney } from "@routeflow/pricing";
import type { Invoice } from "@/lib/api/invoices";
import { daysPastDue } from "@/lib/days-past-due";
import { OPEN_INVOICE_STATUS_LIST } from "@/lib/open-invoice-status";

/** The customer page's invoice history: rows a page, the search debounce, and the "Due soon" window (days). */
export const HISTORY_PAGE_SIZE = 25;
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
}

/** The `useInvoices` params for one history view. Every filter runs on the server. */
export function historyQueryParams(state: HistoryQueryState): HistoryQueryParams {
  const params: HistoryQueryParams = {
    customerId: state.customerId,
    page: state.page,
    limit: HISTORY_PAGE_SIZE,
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
  if (search) params.search = search;
  return params;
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
