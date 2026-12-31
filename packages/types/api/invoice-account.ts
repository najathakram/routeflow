/**
 * SA-1197 (C12): the invoice's account block, one contract for the api and the web. The customer's open balance on
 * the statement's own basis prints under Balance Due when the tenant turns `invoice.showAccountBalance` on.
 *
 * The server builds every row (`accountBlockRows` in apps/api/src/customers/invoice-account-balance.ts): a screen or a
 * document prints `label` and `amount` as given and never adds, compares or picks a form (L-119). Every word the
 * customer reads lives in INVOICE_ACCOUNT_LABELS below; the api keeps a set-equal mirror (it may not load a runtime value
 * from this package, no-runtime-types-import.spec.ts), pinned by invoice-account-balance.labels.spec.ts.
 * `{asOf}` is the instant the balance was read, as date, time and zone in the tenant's zone. No label carries "Total", "Amount due" or a second "Balance due" (owner 10-24).
 */
export const INVOICE_ACCOUNT_LABELS = {
  heading: "Customer account balance as of {asOf}",
  others: "Other unpaid invoices",
  thisInvoice: "This invoice",
  openBalance: "Open balance",
  /** The single line when the tenant hides Balance Due (SA-1197 Q6 (c)). */
  openBalanceOn: "Open balance on {asOf}",
  /** IF-4b account mode: the statement's own figures. No label says "Previous balance". */
  creditAvailable: "Credit available",
  afterCredit: "Balance after credit",
} as const;

/** W-3739: where the block prints. `due` (default) = under Balance Due; `top` = top right; `bottom` = bottom left. */
export type InvoiceAccountPlace = "due" | "top" | "bottom";

export type InvoiceAccountRowKind = keyof typeof INVOICE_ACCOUNT_LABELS;

/** One printed row. `amount` is null on the heading only. */
export interface InvoiceAccountRow {
  kind: InvoiceAccountRowKind;
  label: string;
  amount: number | null;
}
