/**
 * The ONE reader of the tenant's invoice display switches (SystemConfig, Settings > Invoicing > Invoice layout).
 * Every renderer (PDF, email, reminder, receipt, invoice detail) and the settings controller go through here;
 * invoice-layout.sites.spec.ts fails on a key string anywhere else. Only the string "true" turns a switch on: a hide* key
 * absent = shown, the show* keys (SA-1197 the account block, W-1367 the category summary) absent = off.
 */
export const INVOICE_LAYOUT_KEYS = {
  hideOriginalPrice: "invoice.hideOriginalPrice",
  hideBarcodes: "invoice.hideBarcodes",
  hidePerPiece: "invoice.hidePerPiece",
  hideSectionSubtotals: "invoice.hideSectionSubtotals",
  hideAmountPaid: "invoice.hideAmountPaid",
  hideBalanceDue: "invoice.hideBalanceDue",
  showAccountBalance: "invoice.showAccountBalance",
  /** W-1367 PR-3: a SHOW key (absent = off): the "Summary by category" block on the invoice page, PDF, email and reminder. */
  showCategorySummary: "invoice.showCategorySummary",
} as const;

/**
 * W-1485 / SA-1308: the business switch for "group invoice lines by category". It is NOT a layout switch: it is read once, when an
 * invoice is created, and frozen on the invoice (`Invoice.lineGrouping`), so it stays out of `INVOICE_LAYOUT_KEYS`, `InvoiceLayout`
 * and `parseInvoiceLayout`. The key is named here only because invoice-layout.sites.spec.ts keeps every `invoice.show*` string in this
 * file; the reader is `seedLineGrouping` (invoice-line-grouping.ts). Nothing can write it until the settings switch ships (PR-4).
 */
export const LINE_GROUPING_SEED_KEY = "invoice.showCategorySections";

/**
 * IF-4b: how the account block reads. `owed` (default, today) prints the other unpaid invoices and the open balance; `account`
 * prints the statement's own figures, credit available and balance after credit included. A string key, not a switch, so it
 * stays out of `INVOICE_LAYOUT_KEYS`; only the exact string "account" turns it on.
 */
export const ACCOUNT_BALANCE_MODE_KEY = "invoice.accountBalanceMode";
export type AccountBalanceMode = "owed" | "account";

export type InvoiceLayout = { [K in keyof typeof INVOICE_LAYOUT_KEYS]: boolean } & {
  accountBalanceMode: AccountBalanceMode;
};

export function parseInvoiceLayout(
  raw: Readonly<Record<string, string | null | undefined>>,
): InvoiceLayout {
  const on = (k: keyof typeof INVOICE_LAYOUT_KEYS) => raw[INVOICE_LAYOUT_KEYS[k]] === "true";
  return {
    hideOriginalPrice: on("hideOriginalPrice"),
    hideBarcodes: on("hideBarcodes"),
    hidePerPiece: on("hidePerPiece"),
    hideSectionSubtotals: on("hideSectionSubtotals"),
    hideAmountPaid: on("hideAmountPaid"),
    hideBalanceDue: on("hideBalanceDue"),
    showAccountBalance: on("showAccountBalance"),
    showCategorySummary: on("showCategorySummary"),
    accountBalanceMode: raw[ACCOUNT_BALANCE_MODE_KEY] === "account" ? "account" : "owed",
  };
}

/** One query for every switch (`getAll("invoice.")`), never one `get` per key. */
export async function readInvoiceLayout(systemConfig: {
  getAll(prefix: string): Promise<Record<string, string>>;
}): Promise<InvoiceLayout> {
  return parseInvoiceLayout(await systemConfig.getAll("invoice."));
}
