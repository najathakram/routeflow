import { startOfCalendarDay } from "../common/calendar-date";

/**
 * The day an invoice built from an order is issued, and the day its "Net N" is counted from: a backdated order bills on
 * its business date (`orderDate`), not on the day the invoice happened to be generated; an order with no date bills on the
 * tenant's today, in the tenant's zone. ONE owner: createInvoiceFromOrder, createInvoiceFromOrderWithTenant,
 * createPartialFromOrder and the invoice-first finalize all read it here (IF-1S.7 7b, R-2413/R-2414).
 */
export function orderInvoiceIssueDate(
  businessDate: Date | null | undefined, // the order's orderDate
  timeZone: string | null | undefined, // startOfCalendarDay reads a missing zone as UTC
  now: Date = new Date(),
): Date {
  return businessDate ?? startOfCalendarDay(now, timeZone);
}
