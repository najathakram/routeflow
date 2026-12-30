// ─── Recurring sale (IF-1S.R PR 1, dark) ───────────────────────────────────────
//
// A recurring template of an invoice-led business that names a product line could one day be run as a SALE (an order
// that takes stock, then its invoice). `recurringSaleShape` (apps/api/src/recurring-invoices/recurring-sale.ts) answers,
// per template, whether it can be carried as a sale today and, when it cannot, the FIRST reason, in the order below.
// The api never value-imports this package (L-261: raw TS, `node dist/main.js` would crash), so it keeps a literal list
// and `recurring-sale.spec.ts` pins it equal to RECURRING_SALE_REASON_VALUES. Convention: one const + derived type (L-072).

/**
 * Why a template with a product line cannot be run as a sale yet. THE ORDER IS THE RULE (decision 2026-12-07, rule 2; PR 3
 * added the five rows PR 1 left out): the first one that applies is the one named. A template with no product line has no
 * shape at all (null), so it has no code.
 *  - AUTO_SEND_OFF       the template does not auto-send; a waiting draft is restated at finish (check 8).
 *  - NSF_LINE            the template carries the NSF fee line (never taxed, never a product).
 *  - REGULATED_PRODUCT   a product line is in a tracked (regulated) category.
 *  - ARCHIVED_PRODUCT    a product line is archived; billing never pauses, so it stays on today's path.
 *  - LINE_DISCOUNT       a product line carries a line discount; an order line has none to carry.
 *  - OWN_TAX_RATE        a product line's tax rate is not the rate an order would stamp (the business rate; 0 if exempt).
 *  - CUSTOM_WORDING      a product line's text is not the description an order line prints for that product.
 *  - UNIT_LINE           a line carries a selling unit; a unit-aware line has no source line.
 *  - DUPLICATE_PRODUCT   one product sits on two lines; a source line is per product.
 *  - PARTIAL_BOX         a product line's quantity is not a whole number of pieces of the live pack.
 *  - DEPOSIT             the customer (or the business default) takes a deposit (the record's DEPOSIT_DEFAULT).
 */
export const RECURRING_SALE_REASON_VALUES = [
  "AUTO_SEND_OFF",
  "NSF_LINE",
  "REGULATED_PRODUCT",
  "ARCHIVED_PRODUCT",
  "LINE_DISCOUNT",
  "OWN_TAX_RATE",
  "CUSTOM_WORDING",
  "UNIT_LINE",
  "DUPLICATE_PRODUCT",
  "PARTIAL_BOX",
  "DEPOSIT",
] as const;
export type RecurringSaleReasonCode = (typeof RECURRING_SALE_REASON_VALUES)[number];

/**
 * The five keys a recurring sale run is recorded under in `lastError` (a stable key, never raw text, #1965). PR 3 writes them:
 *  - RECURRING_SALE_CREDIT      finalize was refused for credit at the promote; the draft is kept, the cycle is spent.
 *  - RECURRING_SALE_RESTRICTED  finalize was refused for a restriction (SELLING_RESTRICTED or 409 RESTRICTION_WARNING).
 *  - RECURRING_SALE_FAILED      finalize was refused for any other reason; the draft is kept.
 *  - RECURRING_SALE_DRAFT_KEPT  the order was saved but the invoice step failed; the cycle is spent.
 *  - RECURRING_SALE_UNCHECKED   the run failed and the database could not say whether its order was saved; the cycle is spent (W-3715).
 */
export const RECURRING_SALE_RUN_KEY_VALUES = [
  "RECURRING_SALE_CREDIT",
  "RECURRING_SALE_RESTRICTED",
  "RECURRING_SALE_FAILED",
  "RECURRING_SALE_DRAFT_KEPT",
  "RECURRING_SALE_UNCHECKED",
] as const;
export type RecurringSaleRunKey = (typeof RECURRING_SALE_RUN_KEY_VALUES)[number];

/**
 * What a template list or detail row carries as `saleShape`: null when the business is not invoice-led or the template
 * has no product line. `takesStock` is true only when no reason applies (`reasonCode` null); otherwise the first reason,
 * with `line` (1-based, the template's own line order) and `productId` for a reason that names a line.
 */
export interface RecurringSaleShape {
  takesStock: boolean;
  reasonCode: RecurringSaleReasonCode | null;
  line?: number;
  productId?: string;
}
