import {
  parseProductLines,
  parseProductTotalsPlaces,
  type ProductLine,
  type ProductTotalsPlace,
} from "@routeflow/pricing";
import type { InvoiceAccountPlace } from "@routeflow/types";

/**
 * The ONE reader of the tenant's invoice display switches (SystemConfig, Settings > Invoicing > Invoice layout).
 * Every renderer (PDF, email, reminder, receipt, invoice detail) and the settings controller go through here;
 * invoice-layout.sites.spec.ts fails on a key string anywhere else. Only the string "true" turns a switch on: a hide* key
 * absent = shown, the show* keys (W-1367 the category summary) absent = off. The one exception is showAccountBalance (SA-1197,
 * IF-4a): the one show key that defaults ON, and only the stored string "false" turns it off.
 */
export const INVOICE_LAYOUT_KEYS = {
  hideOriginalPrice: "invoice.hideOriginalPrice",
  hideBarcodes: "invoice.hideBarcodes",
  hidePerPiece: "invoice.hidePerPiece",
  hideSectionSubtotals: "invoice.hideSectionSubtotals",
  hideAmountPaid: "invoice.hideAmountPaid",
  hideBalanceDue: "invoice.hideBalanceDue",
  showAccountBalance: "invoice.showAccountBalance",
  hideDueTerms: "invoice.hideDueTerms", // W-1486: the PDF's Due Date and Terms lines
  showPaymentInstructions: "invoice.showPaymentInstructions", // W-1486: the How to pay block; absent = off
  /** W-1367 PR-3: a SHOW key (absent = off): the "Summary by category" block on the invoice page, PDF, email and reminder. */
  showCategorySummary: "invoice.showCategorySummary",
} as const;

/** W-1486: the invoice-store text settings (plain text, `PATCH /settings/invoice`). Not switches, so not in the keys above. */
export const INVOICE_TEXT_KEYS = { footerText: "invoice.footerText" } as const;
/** The footer text's limit: the Customer notes / Terms limit (INVOICE_TEMPLATE_TEXT_MAX in packages/types, 5000) is too long for a footer line. */
export const INVOICE_FOOTER_TEXT_MAX = 500;

/**
 * W-1486: the most lines the footer text may print (explicit newlines and wrapping both count). react-pdf's paginate never
 * returns, and blocks the API's event loop, once the page's bottom padding leaves the body no room (observed on this repo's
 * react-pdf: 87 footer lines render, 88 hang), so the footer's block is bounded by the page, not by the 500 characters
 * (newlines are allowed). Derived from the usable page height, all in pt:
 *   A4 height 841.89 - top margin 40 = 801.89 usable; keep 600 for the body (header, rows, totals, terms);
 *   801.89 - 600 = 201.89 for the bottom space = footer block bottom 38 + 4 pad + lines * 8.4 (7pt * 1.2 line height),
 *   less 1 for the ceil: floor((201.89 - 38 - 4 - 1) / 8.4) = 18 lines (a 194pt bottom space), about 5x under the hang.
 * invoice-template.settings.spec.ts pins the 18 and that the template's bottom space at the cap leaves the body its 600.
 */
export const INVOICE_FOOTER_MAX_LINES = Math.floor((841.89 - 40 - 600 - 38 - 4 - 1) / (7 * 1.2));

/**
 * W-1485 / SA-1308: the business switch for "group invoice lines by category". It is NOT a layout switch: it is read once, when an
 * invoice is created, and frozen on the invoice (`Invoice.lineGrouping`), so it stays out of `INVOICE_LAYOUT_KEYS`, `InvoiceLayout`
 * and `parseInvoiceLayout`. The key is named here only because invoice-layout.sites.spec.ts keeps every `invoice.show*` string in this
 * file; the reader is `seedLineGrouping` (invoice-line-grouping.ts). The settings switch (PR-4) writes it through PATCH /settings/invoice.
 */
export const LINE_GROUPING_SEED_KEY = "invoice.showCategorySections";

/**
 * IF-4b: how the account block reads. `owed` (default) prints the other unpaid invoices and the open balance; `account`
 * prints the statement's own figures, credit available and balance after credit included. A string key, not a switch, so it
 * stays out of `INVOICE_LAYOUT_KEYS`; only the exact string "account" turns it on.
 */
export const ACCOUNT_BALANCE_MODE_KEY = "invoice.accountBalanceMode";
export type AccountBalanceMode = "owed" | "account";

/** W-3739: where the block prints. A string key like the mode; only the exact strings "top" / "bottom" move it. */
export const ACCOUNT_BALANCE_PLACE_KEY = "invoice.accountBalancePlace";

/**
 * W-2719: where "Total by product" shows, a JSON list of the places that are ON
 * (`parseProductTotalsPlaces`: never saved = the three screens; a saved [] = none).
 */
export const PRODUCT_TOTALS_PLACES_KEY = "invoice.productTotalsPlaces";
/** W-2719: the product lines a person confirmed for it (`parseProductLines`: never saved = none). */
export const PRODUCT_LINES_KEY = "invoice.productLines";

export type InvoiceLayout = { [K in keyof typeof INVOICE_LAYOUT_KEYS]: boolean } & {
  accountBalanceMode: AccountBalanceMode;
  accountBalancePlace: InvoiceAccountPlace;
  /** W-1486: trimmed; "" = nothing printed. */
  footerText: string;
  productTotalsPlaces: ProductTotalsPlace[];
  productLines: ProductLine[];
};

const parsePlace = (v: string | null | undefined): InvoiceAccountPlace =>
  v === "top" || v === "bottom" ? v : "due";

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
    showAccountBalance: raw[INVOICE_LAYOUT_KEYS.showAccountBalance] !== "false", // IF-4a: absent = ON
    hideDueTerms: on("hideDueTerms"),
    showPaymentInstructions: on("showPaymentInstructions"),
    footerText: (raw[INVOICE_TEXT_KEYS.footerText] ?? "").trim(),
    showCategorySummary: on("showCategorySummary"),
    accountBalanceMode: raw[ACCOUNT_BALANCE_MODE_KEY] === "account" ? "account" : "owed",
    accountBalancePlace: parsePlace(raw[ACCOUNT_BALANCE_PLACE_KEY]),
    productTotalsPlaces: parseProductTotalsPlaces(raw[PRODUCT_TOTALS_PLACES_KEY]),
    productLines: parseProductLines(raw[PRODUCT_LINES_KEY]),
  };
}

/** One query for every switch (`getAll("invoice.")`), never one `get` per key. */
export async function readInvoiceLayout(systemConfig: {
  getAll(prefix: string): Promise<Record<string, string>>;
}): Promise<InvoiceLayout> {
  return parseInvoiceLayout(await systemConfig.getAll("invoice."));
}
