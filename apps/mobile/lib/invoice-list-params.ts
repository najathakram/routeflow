/** One row of the invoices tab's list query (B714: `customerId` added). Pure, so it is tested without the screen. */
export interface InvoiceListParams {
  status: string | undefined;
  isOverdue: boolean | undefined;
  search: string | undefined;
  limit: number;
  customerId?: string;
}

/** `filter` is a status chip id ("ALL" and "OVERDUE" send no status; "OVERDUE" sends the derived overdue flag). */
export function invoiceListParams(input: {
  filter: string;
  search: string;
  customerId?: string | null;
}): InvoiceListParams {
  const { filter, search, customerId } = input;
  return {
    status: filter === "ALL" || filter === "OVERDUE" ? undefined : filter,
    isOverdue: filter === "OVERDUE" ? true : undefined,
    search: search.trim() || undefined,
    limit: 50,
    ...(customerId ? { customerId } : {}),
  };
}
