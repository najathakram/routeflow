// IF-1b: how a new invoice starts for a business. The api's runtime copy of `@routeflow/types`
// invoice-start-mode.ts (api code does not value-import that package); invoice-start-mode.spec.ts pins the key and
// the modes equal to the shared ones. Only the settings controller reads it: the mode picks a screen, never an API
// behaviour (invoices/invoices.create.start-mode.spec.ts holds that census).

export const INVOICE_START_MODES = ["chooser", "sale", "invoices_only"] as const;
export type InvoiceStartMode = (typeof INVOICE_START_MODES)[number];

/** The SystemConfig key (GET/PATCH /settings `invoiceStartMode`). */
export const INVOICE_START_MODE_CONFIG_KEY = "invoices.startMode";

/** A sent or stored mode; anything off the list (case included) is null. */
export function parseInvoiceStartMode(raw: unknown): InvoiceStartMode | null {
  return (INVOICE_START_MODES as readonly unknown[]).includes(raw)
    ? (raw as InvoiceStartMode)
    : null;
}
