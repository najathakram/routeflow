// The column names importInvoices actually reads to decide an invoice's status. ONE owner: the importer (import.service.ts)
// and the QuickBooks guard (quickbooks-shape-guard.ts) both use these, so the guard's idea of "this file carries a status"
// can never drift from what the importer really reads. Exact, case-sensitive keys (csv-parse trims the header cells).
export const INVOICE_STATUS_KEY = "Invoice Status";
export const INVOICE_BALANCE_KEYS = ["Balance Due", "Balance", "Outstanding Amount"] as const;
