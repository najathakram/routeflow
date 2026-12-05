// IF-1b (decision 2026-12-01 invoice-first, PR 8): how a new invoice starts for a business. SystemConfig
// `invoices.startMode`, read and written as GET/PATCH /settings `invoiceStartMode` (a tenant admin sets it).
// `chooser` (the default) asks "What is this invoice for?"; `sale` opens /invoices/new on the sale form. It changes
// which screen opens, never what the API does. The api keeps a runtime copy (system-config/invoice-start-mode.ts),
// pinned equal by its spec.

export const INVOICE_START_MODES = ["chooser", "sale"] as const;
export type InvoiceStartMode = (typeof INVOICE_START_MODES)[number];

export const DEFAULT_INVOICE_START_MODE: InvoiceStartMode = "chooser";

/** The SystemConfig key of the start mode. */
export const INVOICE_START_MODE_CONFIG_KEY = "invoices.startMode";

/** A sent or stored mode; anything off the list (case included) is null. */
export function parseInvoiceStartMode(raw: unknown): InvoiceStartMode | null {
  return (INVOICE_START_MODES as readonly unknown[]).includes(raw)
    ? (raw as InvoiceStartMode)
    : null;
}

/** The mode a business has: its own, else `chooser`. */
export function resolveInvoiceStartMode(raw: unknown): InvoiceStartMode {
  return parseInvoiceStartMode(raw) ?? DEFAULT_INVOICE_START_MODE;
}
