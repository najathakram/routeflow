/** One row of the invoices tab's list query (B714: `customerId` added). Pure, so it is tested without the screen. */
export interface InvoiceListParams {
  status: string | undefined;
  isOverdue: boolean | undefined;
  search: string | undefined;
  limit: number;
  /** Row 02 follow-up (LT-4): a key from the server's list sort allow-list. */
  sortBy: "issueDate" | "dueDate" | "total";
  sortOrder: "asc" | "desc";
  customerId?: string;
}

/** The sort chips, each a server sort (the web history's allow-listed keys). The first is the default. */
export const INVOICE_SORTS = [
  { id: "NEWEST", label: "Newest", sortBy: "issueDate", sortOrder: "desc" },
  { id: "OLDEST", label: "Oldest", sortBy: "issueDate", sortOrder: "asc" },
  { id: "DUE", label: "Due date", sortBy: "dueDate", sortOrder: "asc" },
  { id: "TOTAL", label: "Total", sortBy: "total", sortOrder: "desc" },
] as const;

/** `filter` is a status chip id ("ALL" and "OVERDUE" send no status; "OVERDUE" sends the derived overdue flag). */
export function invoiceListParams(input: {
  filter: string;
  search: string;
  customerId?: string | null;
  sort?: string;
}): InvoiceListParams {
  const { filter, search, customerId } = input;
  const sort = INVOICE_SORTS.find((s) => s.id === input.sort) ?? INVOICE_SORTS[0];
  return {
    status: filter === "ALL" || filter === "OVERDUE" ? undefined : filter,
    isOverdue: filter === "OVERDUE" ? true : undefined,
    search: search.trim() || undefined,
    limit: 50,
    sortBy: sort.sortBy,
    sortOrder: sort.sortOrder,
    ...(customerId ? { customerId } : {}),
  };
}

/** The Invoices tab's own words (SA-C, #4713). */
export const INVOICE_LIST_COPY = {
  printFailed: "Couldn't print the PDF. Try again.",
} as const;

/** The sort chips as the chip row draws them, each with its accessible name (LT-4: "Sort by {column}"). */
export function sortChips(): Array<{ label: string; accessibilityLabel: string }> {
  return INVOICE_SORTS.map((s) => ({ label: s.label, accessibilityLabel: `Sort by ${s.label}` }));
}
