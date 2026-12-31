/**
 * W-1486 (row 21): the ONE list of every section of the printed invoice and how a tenant controls it. The web
 * editor (Settings > Invoicing > Invoice template) renders only from this list; the api never value-imports it
 * (no-runtime-types-import.spec.ts), and apps/api/src/invoices/invoice-template.parity.spec.ts pins it set-equal to
 * the api's one reader (`INVOICE_LAYOUT_KEYS`, invoice-layout.ts) and the settings DTOs, so a switch can never exist
 * on one side only.
 *
 * Other items plug in here: a `pending` row (owned by another item) renders nothing until that item flips it to
 * `switch`, `text` or `seed` and adds its key to the api reader.
 */

/** The groups the editor shows, in order (SA-C words 7288159670). */
export const INVOICE_TEMPLATE_GROUPS = [
  { id: "branding", label: "Your business" },
  { id: "customer", label: "Customer" },
  { id: "lines", label: "Lines" },
  { id: "totals", label: "Totals" },
  { id: "account", label: "Account balance" },
  { id: "payment", label: "How to pay" },
  { id: "text", label: "Notes and footer" },
] as const;

export type InvoiceTemplateGroup = (typeof INVOICE_TEMPLATE_GROUPS)[number]["id"];

export type InvoiceTemplateControl =
  /** Always printed: no control, and no api field hides it. */
  | { kind: "locked" }
  /**
   * A layout switch read live at every render (`invoice.*`, `PATCH /settings/invoice`). `shownWhenAbsent`: a hide*
   * key prints its section when the key is absent (true); a show* key prints nothing when absent (false), except showAccountBalance (IF-4a: the api returns true when absent, so the value the switch shows is the parsed GET value).
   */
  | { kind: "switch"; field: string; shownWhenAbsent: boolean }
  /**
   * A text. `store: "settings"` is a TenantConfig field saved by `PATCH /settings` (frozen on each invoice when it is
   * created); `store: "invoice"` is an `invoice.*` key saved by `PATCH /settings/invoice`.
   */
  | {
      kind: "text";
      field: string;
      max: number;
      store: "invoice" | "settings";
      placeholder?: string;
    }
  /** A switch read once when an invoice is created and frozen on it (`PATCH /settings/invoice`). */
  | { kind: "seed"; field: string }
  /** Edited on another tab; the editor links there. */
  | { kind: "link"; href: string; linkLabel: string }
  /** Another item owns it; renders nothing. */
  | { kind: "pending"; owner: string };

export interface InvoiceTemplateSection {
  /** Unique, stable id. */
  id: string;
  group: InvoiceTemplateGroup;
  label: string;
  help: string;
  control: InvoiceTemplateControl;
}

/** The default customer notes and terms: no server limit today; the editor counts up to this. */
export const INVOICE_TEMPLATE_TEXT_MAX = 5000;

/** The footer text limit; the api pins its own copy (INVOICE_FOOTER_TEXT_MAX, invoice-layout.ts) equal in the parity spec. */
export const INVOICE_FOOTER_TEXT_MAX = 500;

/** The footer text's line cap; the api pins its own copy (INVOICE_FOOTER_MAX_LINES, invoice-layout.ts) equal in invoice-footer-text.spec.ts. */
export const INVOICE_FOOTER_MAX_LINES = 18;

/** The footer limits in plain words: the field's help line and the answer to a 400 FOOTER_TEXT_TOO_LONG. */
export const INVOICE_FOOTER_LIMIT_WORDS = `Up to ${INVOICE_FOOTER_MAX_LINES} lines and ${INVOICE_FOOTER_TEXT_MAX} characters.`;

export const INVOICE_TEMPLATE_SECTIONS: readonly InvoiceTemplateSection[] = [
  // Branding
  {
    id: "letterhead",
    group: "branding",
    label: "Business name and address",
    help: "Printed at the top of every invoice.",
    control: { kind: "locked" },
  },
  {
    id: "logoAndBusinessDetails",
    group: "branding",
    label: "Logo and business details",
    help: "Your logo, phone, email and website come from your business profile.",
    control: {
      kind: "link",
      href: "/settings?tab=profile",
      linkLabel: "Edit logo and business details",
    },
  },
  // Customer
  {
    id: "billTo",
    group: "customer",
    label: "Bill To name and address",
    help: "The customer's name and billing address.",
    control: { kind: "locked" },
  },
  {
    id: "invoiceIdentity",
    group: "customer",
    label: "Invoice number and date",
    help: "Every invoice carries its number and date.",
    control: { kind: "locked" },
  },
  // Lines
  {
    id: "lineItems",
    group: "lines",
    label: "Line description, quantity, price and amount",
    help: "Each line's own description and figures.",
    control: { kind: "locked" },
  },
  {
    id: "hideOriginalPrice",
    group: "lines",
    label: "Show original price on discounted lines",
    help: "When off, invoices show only the final unit price — no struck-through original price or badge. Applies to the invoice page, the PDF, the email, reminders and receipts.",
    control: { kind: "switch", field: "hideOriginalPrice", shownWhenAbsent: true },
  },
  {
    id: "hideBarcodes",
    group: "lines",
    label: "Show barcodes on invoices",
    help: "Prints each product's barcode and code on its line in the PDF. Turn off to print invoices without them.",
    control: { kind: "switch", field: "hideBarcodes", shownWhenAbsent: true },
  },
  {
    id: "hidePerPiece",
    group: "lines",
    label: "Show price per piece on invoices",
    help: "Adds a Per piece column beside pack lines, on the invoice page, the PDF, the email and reminders. Turn off to print invoices without it.",
    control: { kind: "switch", field: "hidePerPiece", shownWhenAbsent: true },
  },
  {
    id: "lineGrouping",
    group: "lines",
    label: "Group lines by category",
    help: "New invoices list their lines under a heading for each product category, with an Other items section last. Invoices already created stay as they were.",
    control: { kind: "seed", field: "showCategorySections" },
  },
  {
    id: "hideSectionSubtotals",
    group: "lines",
    label: "Show a subtotal under each category section",
    help: "Only matters when lines are grouped by category. Turn off to leave the subtotal rows out of the PDF, the invoice email and reminders. The invoice page still shows them.",
    control: { kind: "switch", field: "hideSectionSubtotals", shownWhenAbsent: true },
  },
  // Totals
  {
    id: "totals",
    group: "totals",
    label: "Subtotal, discounts, tax, levies and total",
    help: "Every invoice prints how its total is made.",
    control: { kind: "locked" },
  },
  {
    id: "creditsApplied",
    group: "totals",
    label: "Credit and advance applied",
    help: "Printed when a credit memo or an advance pays part of the invoice.",
    control: { kind: "locked" },
  },
  {
    id: "hideAmountPaid",
    group: "totals",
    label: "Show amount paid",
    help: "Prints the Amount Paid line, the list of payments, the Paid or Partial stamp and the paid date on the PDF and the email. Reminders always show the amount paid.",
    control: { kind: "switch", field: "hideAmountPaid", shownWhenAbsent: true },
  },
  {
    id: "hideBalanceDue",
    group: "totals",
    label: "Show balance due",
    help: "Prints the Balance Due line on the PDF and the email. Reminders always show it.",
    control: { kind: "switch", field: "hideBalanceDue", shownWhenAbsent: true },
  },
  {
    id: "sectionSubtotals",
    group: "totals",
    label: "Show a summary by category",
    help: "Only matters when lines are grouped by category. Adds a Summary by category block (one total per category) above the invoice totals, on the invoice page, the PDF, the email and reminders. Off by default.",
    control: { kind: "switch", field: "showCategorySummary", shownWhenAbsent: false },
  },
  // Account
  {
    id: "showAccountBalance",
    group: "account",
    label: "Show open balance on invoices",
    help: "Adds the customer's other unpaid invoices and open balance under Balance Due, on the invoice page, the PDF and the email. Appears only when another invoice is unpaid. Not on walk-in or counter sales paid at the till, or on reminders. With Balance Due off, shows just the open balance. A customer with credit also sees Credit available and Balance after credit.",
    control: { kind: "switch", field: "showAccountBalance", shownWhenAbsent: false },
  },
  {
    id: "availableCredit",
    group: "account",
    label: "Show credit on account",
    help: "",
    control: { kind: "pending", owner: "W-1486 PR-6" },
  },
  // Payment
  {
    id: "paymentInstructionsLink",
    group: "payment",
    label: "Payment instructions",
    help: "Bank, check and other payment details are kept on the Remittance tab.",
    control: {
      kind: "link",
      href: "/settings?tab=remittance",
      linkLabel: "Edit payment instructions",
    },
  },
  {
    id: "showPaymentInstructions",
    group: "payment",
    label: "Show how to pay",
    help: "Prints your payment instructions on the PDF of an invoice that still asks for payment. Not on invoices that are paid or were paid at the counter.",
    control: { kind: "switch", field: "showPaymentInstructions", shownWhenAbsent: false },
  },
  {
    id: "hideDueTerms",
    group: "payment",
    label: "Show due date and terms",
    help: "Prints the Due Date and Terms lines on the invoice PDF and the invoice email. Invoices paid at the counter never print them.",
    control: { kind: "switch", field: "hideDueTerms", shownWhenAbsent: true },
  },
  // Notes and terms
  {
    id: "invoiceNotes",
    group: "text",
    label: "Customer notes",
    help: 'Printed on every new invoice under "Notes". Preserves line breaks.',
    control: {
      kind: "text",
      field: "invoiceNotes",
      max: INVOICE_TEMPLATE_TEXT_MAX,
      store: "settings",
      placeholder:
        "Thank you for your business.\n\nPlease write check in favor of\nYOUR COMPANY NAME\nZelle: billing@yourcompany.com",
    },
  },
  {
    id: "invoiceTerms",
    group: "text",
    label: "Terms & Conditions",
    help: 'Printed on every new invoice under "Terms & Conditions". Preserves line breaks.',
    control: {
      kind: "text",
      field: "invoiceTerms",
      max: INVOICE_TEMPLATE_TEXT_MAX,
      store: "settings",
      placeholder: "Your standard terms & conditions shown on every invoice.",
    },
  },
  {
    id: "footerText",
    group: "text",
    label: "Footer text",
    help: `Plain text printed in the PDF footer and at the end of the invoice email. ${INVOICE_FOOTER_LIMIT_WORDS} Leave empty to print nothing.`,
    control: { kind: "text", field: "footerText", max: INVOICE_FOOTER_TEXT_MAX, store: "invoice" },
  },
  {
    id: "poweredBy",
    group: "text",
    // the product name comes from the one brand constant at render (templateLabel), never typed here (SA-C)
    label: "Powered by {brand} and the generated date",
    help: "Printed in the footer of every invoice.",
    control: { kind: "locked" },
  },
];

/**
 * GET / PATCH `/settings/invoice` (moved from apps/web/lib/api/invoices.ts). Every layout switch here is a key of the
 * api's `INVOICE_LAYOUT_KEYS`; absent = the key was never written.
 */
export interface InvoiceSettingsDto {
  defaultTerms: string;
  hideOriginalPrice?: boolean;
  /** SA-1031: true = the invoice PDF prints no product barcode (or the code under it). Absent/false = shown. */
  hideBarcodes?: boolean;
  /** Owner ruling 2026-11-04: true = no Per piece column on the invoice page, PDF or email. Absent/false = shown. */
  hidePerPiece?: boolean;
  /** W-1485 PR2c: true = a grouped invoice PDF prints no per-section subtotal row. Absent/false = shown. */
  hideSectionSubtotals?: boolean;
  /** W-1485 PR-4: true = each NEW invoice is created grouped by category (frozen on it). Not a layout switch. Absent/false = off. */
  showCategorySections?: boolean;
  /** W-1367 PR-3: true = a category-grouped invoice prints a Summary by category block. Absent/false = off. */
  showCategorySummary?: boolean;
  /** true = no Amount Paid line or payments list on printed invoices. Absent/false = shown. */
  hideAmountPaid?: boolean;
  /** true = no Balance Due line on printed invoices. Absent/false = shown. */
  hideBalanceDue?: boolean;
  /** SA-1197: true = an account customer's invoices print the open balance block. IF-4a: absent = on; only false turns it off. */
  showAccountBalance?: boolean;
  /** IF-4b: `account` = the open balance block prints the statement's own figures, credit available and balance after credit included. Absent = `owed` (today). */
  accountBalanceMode?: "owed" | "account";
  /** W-3739: where the open balance block prints on the PDF and the invoice pages. Absent = `due` (under Balance Due). */
  accountBalancePlace?: "due" | "top" | "bottom";
  /** W-1486: true = the invoice PDF and email print no Due Date or Terms line. Absent/false = shown. */
  hideDueTerms?: boolean;
  /** W-1486: true = an invoice that still asks for payment prints the How to pay block on its PDF. Absent/false = off. */
  showPaymentInstructions?: boolean;
  /** W-1486: plain text in the PDF footer and the invoice email; absent/"" = nothing. */
  footerText?: string;
  /** W-2719: the places "Total by product" shows (`ProductTotalsPlace` in @routeflow/pricing); [] = none. */
  productTotalsPlaces?: string[];
  /** W-2719: the product lines a person confirmed for it (`ProductLine` in @routeflow/pricing). */
  productLines?: Array<{ name: string; products: string[] }>;
  /** Tenant-wide deposit default (0–100). null/absent = no tenant deposit policy;
   *  a customer's own `defaultDepositPercent` still wins when set. */
  depositDefaultPercent?: number | null; // GET: null when never set; PATCH: a number (0 clears), never null
  /** When true, an order's mirror invoice is ISSUED (SENT, no email) at
   *  placement so the deposit can be paid immediately; the order stays
   *  editable until delivery. */
  depositCollectAtOrder?: boolean;
  /**
   * "Automatically apply credits" (SA-436, B1660 R-1616): when true, a new credit memo is used right away on the
   * customer's oldest unpaid invoices and a new invoice uses credit already on the account. A `TenantConfig` column,
   * read and written through this DTO; a business that never wrote it reads false (new businesses start true, R-1617).
   */
  creditAutoApplyOnSend?: boolean;
}

/**
 * A row's label as the editor prints it: `{brand}` is the product name from the one brand constant
 * (`@routeflow/types/brand`, kept off this package's root so the API never loads it). Pure.
 */
export function templateLabel(label: string, brandName: string): string {
  return label.split("{brand}").join(brandName);
}
