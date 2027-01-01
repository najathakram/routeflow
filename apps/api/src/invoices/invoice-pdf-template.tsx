import React from "react";
import { Document, Page, Text, View, StyleSheet, Image, Link } from "@react-pdf/renderer";
import { carrierLabel, getTrackingUrl } from "../common/shipping";
import { fmtPdfMoney } from "../common/pdf-money";
import { collectedDayOf } from "../common/calendar-date";
import {
  addressText,
  asOfText,
  baseUnitSuffix,
  formatInvoiceLineCounts,
  formatPerBaseUnitPrice,
  invoiceTaxSplit,
  movedToCreditWords,
  roundMoney,
  type PerBaseUnitPrice,
} from "@routeflow/pricing";
import {
  promoNote,
  qtyCellText,
  showOriginalPrice,
  type PdfItemDisplay,
  type PdfSubLine,
} from "./invoice-pdf-item";
import { CREDIT_NOTE_METHOD, resolveConfirmedAmounts } from "./payment-predicates";
import { pdfTermsView } from "./invoice-pdf-terms";
import { FOOTER_TEXT_SIZE, footerTextForPrint, footerTextLineCount } from "./invoice-footer-text";

export { footerTextForPrint, footerTextLineCount } from "./invoice-footer-text";
import { PdfHowToPay } from "../common/pdf-how-to-pay";
import type { HowToPayRow } from "../system-config/how-to-pay";
import { pdfTotalsVisibility } from "./invoice-pdf-totals-visibility";
import { categorySummaryRows, planPdfSections } from "./invoice-pdf-sections";
import { PdfProductTotals } from "./pdf-product-totals";
import { pdfPaymentState, pdfStatusBadge, type PdfStatusBadge } from "./invoice-pdf-status";
import type { InvoiceAccountRow } from "@routeflow/types";
import { invoiceAddresses } from "./invoice-bill-to";
import { methodWords } from "../customers/account-statement-pdf-model";

type DecimalLike = { toNumber(): number } | number | string;

export interface InvoicePdfData {
  /** W-2719: "Total by product" rows; absent = not printed. */
  productTotals?: import("@routeflow/pricing").FamilyRow[];
  id: string;
  invoiceNumber: string;
  status: string;
  /** W-1470 PR-B: the server's balance and overdue rule (`classifyInvoiceBalance`) and the tenant's day; the badge reads them, never works out lateness. Absent = the stored status's own word. */
  balanceDue?: number | null;
  isOverdue?: boolean | null;
  tenantDay?: string | null;
  /** Row 401: the paid-at-sale rule reads the invoice's creation instant, the order's `counterSale` and each payment's. */
  createdAt?: Date | string | null;
  order?: { counterSale?: boolean | null } | null;
  /**
   * Document stage: "draft" renders a DRAFT watermark + badge (a pre-delivery
   * proforma the wholesaler can print/send before the order ships); "final"
   * renders a FINAL badge (the issued invoice, typically post-delivery).
   * Undefined = legacy render (no draft/final marker).
   */
  variant?: "draft" | "final";
  /** When this PDF was generated/extracted — stamped small at the page bottom. */
  generatedAt?: Date | string;
  /** SA-1209 D3: the tenant's zone the "Generated" stamp prints in (absent = UTC, named); never the server's zone. */
  tenantZone?: string;
  issueDate: Date | string;
  dueDate?: Date | string | null;
  /**
   * Structured "Net 30"-style label, persisted alongside the due date so the
   * two can never disagree. Null on historical invoices predating this field
   * — renders nothing (not "Net 30" and not the raw dueDate arithmetic).
   */
  paymentTermsLabel?: string | null;
  paidAt?: Date | string | null;
  /** W-1485: frozen at create ("category" or null); the section headings and totals read it, never a live setting. */
  lineGrouping?: string | null;
  subtotal: DecimalLike;
  taxAmount: DecimalLike;
  discount: DecimalLike;
  shippingFee: DecimalLike;
  total: DecimalLike;
  /**
   * Deposit schedule (Tier 1). Null = no deposit on this invoice — renders
   * nothing (byte-identical PDF). When set, `depositAmount` is computed
   * server-side (roundMoney(total*percent/100), same convention as
   * invoices.service's computeDepositFields) — the template never derives it.
   */
  depositPercent?: DecimalLike | null;
  /** Date the deposit portion is due; only meaningful when depositPercent is set. */
  depositDueDate?: Date | string | null;
  depositAmount?: number | null;
  /**
   * CONFIRMED (PAID)-basis amount already collected — computed server-side via
   * `sumConfirmed(payments)` (F03/R1/B97). The `payments` array below still lists
   * DRAFT rows (a listing read, not a summing one) so they can render with a
   * "Pending confirmation" label; this field is what the headline Amount Paid /
   * Balance Due actually uses, never a reduce over that array.
   */
  totalPaid?: number | null;
  /**
   * CONFIRMED-basis amounts NOT counted in `totalPaid` (B421) — a credit note
   * or advance applied to this invoice, split out so the headline never shows
   * either as cash the customer paid. Zero/absent renders no extra line.
   */
  creditApplied?: number | null;
  advanceApplied?: number | null;
  /** R6a: the tenant's Paid / Balance Due switches (absent = shown); see pdfTotalsVisibility. */
  hideAmountPaid?: boolean;
  hideBalanceDue?: boolean;
  /** W-1486: true leaves the Due Date and Terms lines off (a paid-at-sale invoice has none either way). */
  hideDueTerms?: boolean;
  /** W-1486: plain text for the footer; absent or empty prints nothing. */
  footerText?: string | null;
  /** W-1486: the How to pay rows, handed in only when the switch is on and howToPayApplies. */
  howToPay?: HowToPayRow[];
  /** SA-1197: the server's account rows (accountBlockRows), printed as given under Balance Due; absent = none. */
  accountRows?: InvoiceAccountRow[];
  /** W-3739: where those rows print; absent = under Balance Due. */
  accountPlace?: "due" | "top" | "bottom";
  /** Tenant's "hide original/pre-promo price" setting (F03/R9) — same source as
   *  the invoice detail endpoint's `hideOriginalPrice` field. */
  hideOriginalPrice?: boolean | null;
  /** Tenant's `invoice.hidePerPiece` (owner ruling 2026-11-04): true leaves the Per piece column off. */
  hidePerPiece?: boolean | null;
  /** W-1485 PR2b: true leaves the per-section subtotal rows off a grouped invoice (headings and lines still print). Absent = shown. */
  hideSectionSubtotals?: boolean | null;
  /** W-1367 PR-3: the tenant's showCategorySummary (off by default): prints the Summary by category block. */
  showCategorySummary?: boolean | null;
  notes?: string | null;
  terms?: string | null;
  shippingCarrier?: string | null;
  shippingTrackingNumber?: string | null;
  customer: {
    businessName: string;
    contactName?: string | null;
    phone?: string | null;
    addresses?: Array<{
      line1: string;
      line2?: string | null;
      city: string;
      state: string;
      zip: string;
      isDefault: boolean;
    }>;
  };
  /** W-3703: the addresses stored on the invoice (Json; null = the customer's own). */
  billTo?: unknown;
  shipTo?: unknown;
  items: Array<{
    id: string;
    description: string;
    qty: DecimalLike;
    unitPrice: DecimalLike;
    discount: DecimalLike;
    taxRate: DecimalLike;
    subtotal: DecimalLike;
    /** Boxed denomination snapshot — rendered as "2 boxes + 3 pcs" when present. */
    boxes?: number | null;
    pieces?: number | null;
    unitsPerBox?: number | null;
    /** units_v1 (B653): the line's own selling unit ("Case") — see `qtyCellText`. */
    unitLabel?: string | null;
    /** W-1185: the sale-time unit words (frozen at issue) and the system marker the Items count reads. */
    packLabel?: string | null;
    baseLabel?: string | null;
    systemKind?: string | null;
    /** W-1485: the line's frozen section heading (null = "Other items" when the invoice is grouped). */
    productCategoryLabel?: string | null;
    /**
     * Suggested retail price snapshot, per PIECE, taken when this line was
     * created — display-only, never re-read from the live product. Null/undefined
     * renders nothing.
     */
    msrp?: DecimalLike | null;
    /** Per-line note (buyer-visible) — italic line under the description. */
    notes?: string | null;
    /**
     * Pre-promo/pre-adjustment per-unit price, for the strikethrough (F03/R9) —
     * null renders no strike. See `showOriginalPrice`/`promoNote` in
     * `./invoice-pdf-item` for the exact display decisions.
     */
    originalPrice?: DecimalLike | null;
    priceType?: string | null;
    /** BUY_N_GET_M free units on this line — null/0 renders no note. */
    promoFreeUnits?: number | null;
    product?: { name: string; unit?: string | null; unitsPerBox?: number | null } | null;
    /** CQ-03: the levy this line billed and its category: the totals show it as its own named charge, not inside Tax. */
    categoryTaxAmount?: DecimalLike | null;
    trackedCategoryId?: string | null;
    categoryTaxType?: string | null;
    trackedCategory?: { id?: string | null; name?: string | null; taxType?: string | null } | null;
    barcodeDataUri?: string;
    barcodeText?: string;
    /** #2717 M3: frozen sub-lines of a composed (mixed-pack) line, "(included)": display only, never summed. */
    subLines?: PdfSubLine[];
    /** SA-827: the pieces / components layout; absent = today's row. */
    display?: PdfItemDisplay;
    /** SA-1029: price per base piece of a pack line; display only, absent = no per-piece figure. */
    perBaseUnit?: PerBaseUnitPrice | null;
  }>;
  /** #2717 M3: PNG data URI of the order QR (order-linked invoice, mixed_packs on); absent = no QR. */
  qrDataUri?: string;
  payments: Array<{
    id: string;
    amount: DecimalLike;
    method: string;
    /** DRAFT (unconfirmed) rows stay listed (R2) but render a "Pending
     *  confirmation" label instead of counting toward Amount Paid (R1/B97). */
    status: string;
    reference?: string | null;
    notes?: string | null;
    paidAt: Date | string;
    /** Row 401: when the row was written (the paid-at-sale rule compares it with the invoice's creation). */
    createdAt?: Date | string | null;
    /** Present on CREDIT_NOTE payments — read live via the relation so a later
     *  edit of the credit's reason shows up on the next PDF render. */
    creditNote?: { creditNoteNumber: string; reason: string | null } | null;
  }>;
  tenant?: {
    businessName?: string | null;
    addressLine1?: string | null;
    addressLine2?: string | null;
    city?: string | null;
    state?: string | null;
    zip?: string | null;
    country?: string | null;
    phone?: string | null;
    website?: string | null;
    customerEmail?: string | null;
    primaryColor?: string | null;
    logoDataUri?: string | null;
  } | null;
}

/**
 * SA-1058 A-1: a line's row stays whole across a page, so a name can't leave its barcode behind. Not past
 * this many sub-lines: a row taller than a page can't wrap, and react-pdf runs it off the page, logging only.
 */
const MAX_WHOLE_ROW_SUBLINES = 12;

const toNum = (val: DecimalLike): number => {
  if (typeof val === "number") return val;
  if (typeof val === "string") return parseFloat(val);
  return val.toNumber();
};
const fmt = (val: DecimalLike) => fmtPdfMoney(toNum(val));
// Calendar dates (issueDate/dueDate) are stored as UTC-midnight instants.
// Formatting via local-time components would render them a day early for any
// negative-UTC-offset viewer, so we read the UTC calendar components directly.
// A paidAt can be a real moment: it goes through fmtPaidDay.
const fmtDate = (val: Date | string | null | undefined): string => {
  if (!val) return "—";
  return new Date(val).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
};

// W-3064: a payment's day is the business's; a typed day (00:00Z) keeps its literal date.
const fmtPaidDay = (val: Date | string | null | undefined, zone: string | undefined): string =>
  fmtDate(val ? collectedDayOf(new Date(val), zone) : val);

const DEFAULT_NAVY = "#1B3A5C";
const DEFAULT_BRAND = "#3B6FCA";
const GRAY = "#64748b";
const LIGHT_GRAY = "#f1f5f9";
const BORDER = "#e2e8f0";
const SUCCESS = "#16a34a";
const WARNING = "#d97706";
const DANGER = "#dc2626";

// Darken a hex color by a factor (0-1). Used to derive a "navy" from the
// tenant's primary color when they don't supply a separate dark color.
function darken(hex: string, factor = 0.55): string {
  const clean = hex.replace("#", "");
  if (clean.length !== 6) return DEFAULT_NAVY;
  const r = Math.max(0, Math.round(parseInt(clean.slice(0, 2), 16) * factor));
  const g = Math.max(0, Math.round(parseInt(clean.slice(2, 4), 16) * factor));
  const b = Math.max(0, Math.round(parseInt(clean.slice(4, 6), 16) * factor));
  const toHex = (v: number) => v.toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

// W-1486: the tenant footer text is a `fixed` block at FOOTER_TEXT_BOTTOM that grows upward, so the page's bottom space
// must grow with it or a long text prints over the line items and totals. The line estimate, the clamp (to
// INVOICE_FOOTER_MAX_LINES and INVOICE_FOOTER_TEXT_MAX) and the write-time refusal live in invoice-footer-text.ts; the clamped
// text is what prints, so what is measured is what is drawn.
const PAGE_BOTTOM_BASE = 50;
const FOOTER_TEXT_BOTTOM = 38;
const FOOTER_TEXT_LINE_HEIGHT = FOOTER_TEXT_SIZE * 1.2;

/** The page's bottom space: 50 as before with no footer text, else enough to clear the text block (never less than 50). */
export function pageBottomSpace(footerText: string | null | undefined): number {
  const lines = footerTextLineCount(footerText);
  if (lines === 0) return PAGE_BOTTOM_BASE;
  return Math.max(
    PAGE_BOTTOM_BASE,
    Math.ceil(FOOTER_TEXT_BOTTOM + lines * FOOTER_TEXT_LINE_HEIGHT + 4),
  );
}

function buildStyles(primary: string, navy: string, bottomSpace: number) {
  return StyleSheet.create({
    page: {
      fontFamily: "Helvetica",
      fontSize: 9,
      color: navy,
      paddingTop: 40,
      // Extra room at the bottom so the fixed footer + the floating Terms
      // block both fit without colliding with line items or totals.
      paddingBottom: bottomSpace,
      paddingHorizontal: 44,
      backgroundColor: "#ffffff",
      // Column flex lets `marginTop: "auto"` on the Terms wrapper push it
      // to the bottom of the page above the footer.
      flexDirection: "column",
    },
    header: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "flex-start",
      marginBottom: 28,
      paddingBottom: 20,
      borderBottomWidth: 2,
      borderBottomColor: navy,
    },
    logoBox: { flexDirection: "row", alignItems: "center", gap: 8 },
    logoImage: { height: 40, width: 40, objectFit: "contain" },
    logoSquare: {
      width: 28,
      height: 28,
      backgroundColor: primary,
      borderRadius: 4,
      alignItems: "center",
      justifyContent: "center",
    },
    logoText: { fontSize: 13, fontFamily: "Helvetica-Bold", color: navy },
    logoSub: { fontSize: 8, color: GRAY, marginTop: 2 },
    invoiceTitle: { fontSize: 22, fontFamily: "Helvetica-Bold", color: navy, letterSpacing: 1 },
    invoiceNumber: { fontSize: 9, color: GRAY, marginTop: 4 },
    badge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 20, marginTop: 6 },
    // DRAFT/FINAL stage badge — more prominent than the payment-status badge.
    docBadge: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 4, marginTop: 6 },
    docBadgeText: { fontSize: 11, fontFamily: "Helvetica-Bold", letterSpacing: 2 },
    // Full-page diagonal DRAFT watermark (draft variant only; repeats on every page).
    watermark: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      alignItems: "center",
      justifyContent: "center",
    },
    watermarkText: {
      fontSize: 130,
      fontFamily: "Helvetica-Bold",
      color: DANGER,
      opacity: 0.07,
      transform: "rotate(-45deg)",
      letterSpacing: 12,
    },
    billGrid: { flexDirection: "row", justifyContent: "space-between", marginBottom: 24 },
    billSection: { flex: 1, paddingRight: 16 },
    billLabel: {
      fontSize: 7,
      fontFamily: "Helvetica-Bold",
      color: GRAY,
      textTransform: "uppercase",
      letterSpacing: 0.5,
      marginBottom: 4,
    },
    billValue: { fontSize: 10, fontFamily: "Helvetica-Bold", color: navy, marginBottom: 2 },
    billSub: { fontSize: 9, color: GRAY, marginBottom: 1 },
    tableHeader: {
      flexDirection: "row",
      backgroundColor: navy,
      paddingVertical: 7,
      paddingHorizontal: 10,
    },
    tableHeaderText: {
      fontSize: 8,
      fontFamily: "Helvetica-Bold",
      color: "#ffffff",
      textTransform: "uppercase",
      letterSpacing: 0.5,
    },
    tableRow: {
      flexDirection: "row",
      paddingVertical: 7,
      paddingHorizontal: 10,
      borderBottomWidth: 1,
      borderBottomColor: BORDER,
    },
    tableRowAlt: { backgroundColor: LIGHT_GRAY },
    colDescription: { flex: 3 },
    colQty: { flex: 1, textAlign: "right" },
    colUnit: { flex: 1.4, textAlign: "right" },
    colPerUnit: { flex: 1.2, textAlign: "right" },
    colSubtotal: { flex: 1.4, textAlign: "right" },
    cellText: { fontSize: 9, color: navy },
    cellTextRight: { fontSize: 9, color: navy, textAlign: "right" },
    totalsWrapper: { flexDirection: "row", justifyContent: "flex-end", marginTop: 12 },
    totalsBox: { width: 220 },
    totalRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 4 },
    totalLabel: { fontSize: 9, color: GRAY },
    // SA-1197 (G7): the account block, smaller than Balance Due and neutral (never DANGER or SUCCESS)
    accountRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 2 },
    accountLabel: { fontSize: 8, color: GRAY },
    accountHeading: { fontSize: 8, color: GRAY, fontFamily: "Helvetica-Bold", marginTop: 6 },
    accountValue: { fontSize: 8, color: GRAY, fontFamily: "Helvetica-Bold" },
    totalValue: { fontSize: 9, color: navy, fontFamily: "Helvetica-Bold" },
    // W-1185: the count can list several units; it wraps right-aligned inside the box, off its label.
    itemsLabel: { fontSize: 9, color: GRAY, flexShrink: 0 },
    itemsValue: {
      fontSize: 9,
      color: navy,
      fontFamily: "Helvetica-Bold",
      flex: 1,
      flexShrink: 1,
      textAlign: "right",
      marginLeft: 8,
    },
    totalDivider: { borderTopWidth: 1, borderTopColor: BORDER, marginVertical: 4 },
    totalBigRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 5 },
    totalBigLabel: { fontSize: 11, fontFamily: "Helvetica-Bold", color: navy },
    totalBigValue: { fontSize: 11, fontFamily: "Helvetica-Bold", color: navy },
    sectionTitle: {
      fontSize: 8,
      fontFamily: "Helvetica-Bold",
      color: GRAY,
      textTransform: "uppercase",
      letterSpacing: 0.5,
      marginBottom: 6,
      marginTop: 20,
    },
    paymentRow: {
      flexDirection: "row",
      justifyContent: "space-between",
      paddingVertical: 5,
      paddingHorizontal: 10,
      borderBottomWidth: 1,
      borderBottomColor: BORDER,
    },
    footer: {
      position: "absolute",
      bottom: 20,
      left: 44,
      right: 44,
      borderTopWidth: 1,
      borderTopColor: BORDER,
      paddingTop: 8,
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
    },
    footerText: { fontSize: 7, color: GRAY },
    footerMuted: { fontSize: 7, color: "#94a3b8" },
    // Terms block — fills the remaining space above the page footer so the
    // T&Cs always sit at the bottom of the printed page rather than directly
    // under the totals. The light-gray fill + accent border make them feel
    // like a separate section without dominating the rest of the layout.
    termsWrapper: {
      marginTop: "auto",
      paddingTop: 14,
    },
    termsBox: {
      borderTopWidth: 2,
      borderTopColor: navy,
      backgroundColor: LIGHT_GRAY,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderRadius: 4,
    },
    termsLabel: {
      fontSize: 8,
      fontFamily: "Helvetica-Bold",
      color: navy,
      textTransform: "uppercase",
      letterSpacing: 1,
      marginBottom: 6,
    },
    termsBody: {
      fontSize: 8.5,
      color: "#475569",
      lineHeight: 1.45,
    },
  });
}

function StatusBadge({
  badge,
  styles,
}: {
  status: string; // kept as a prop: the paid-switch spec reads it off the element
  badge: PdfStatusBadge;
  styles: ReturnType<typeof buildStyles>;
}) {
  return (
    <View style={[styles.badge, { backgroundColor: badge.bg }]}>
      <Text style={{ color: badge.color, fontSize: 8, fontFamily: "Helvetica-Bold" }}>
        {badge.label}
      </Text>
    </View>
  );
}

/** A word too long for its column breaks, with no hyphen added; any other word as always. */
const wrapLong = (word: string, usual: (word: string) => string[]) =>
  word.length > 24
    ? word.match(/[^]{1,16}/g)!.map((string) => ({ string, hyphen: null }))
    : usual(word);

export function InvoicePdfTemplate({ invoice }: { invoice: InvoicePdfData }) {
  // Row 401: a counter sale paid at the till prints no due date / terms (the invoice page's CQ-26 rule).
  const terms = pdfTermsView(invoice);
  const subtotal = toNum(invoice.subtotal);
  // CQ-03: the header tax holds the regular tax plus the levy; the document names the levy apart (CRV deposit, excise).
  const taxSplit = invoiceTaxSplit(invoice.taxAmount, invoice.items);
  const taxAmount = taxSplit.tax;
  // W-1485: a grouped invoice prints each section's heading and (when the totals reconcile) its total.
  const sectionPlan = planPdfSections(invoice.items, invoice.lineGrouping, invoice.subtotal);
  const categorySummary = categorySummaryRows(sectionPlan, !!invoice.showCategorySummary);
  const sectionedRows = (
    render: (item: InvoicePdfData["items"][number], idx: number) => React.ReactNode,
  ) => {
    if (!sectionPlan) return invoice.items.map(render);
    let idx = 0;
    const bold = { fontFamily: "Helvetica-Bold" };
    return sectionPlan.sections.map((section) => (
      <View key={`section-${section.key}`}>
        <View
          wrap={false}
          minPresenceAhead={40}
          style={[styles.tableRow, { backgroundColor: LIGHT_GRAY }]}
        >
          <Text style={[styles.cellText, bold, { flex: 1 }]}>{section.title}</Text>
        </View>
        {section.lines.map((item) => render(item, idx++))}
        {section.total != null && !invoice.hideSectionSubtotals ? (
          <View wrap={false} style={[styles.tableRow, { borderTopWidth: 1, borderTopColor: GRAY }]}>
            <View style={styles.colDescription}>
              <Text style={[styles.cellText, bold]}>{section.title} subtotal</Text>
            </View>
            <View style={styles.colQty} />
            <View style={styles.colUnit} />
            {showPerPiece ? <View style={styles.colPerUnit} /> : null}
            <Text style={[styles.cellTextRight, styles.colSubtotal, bold]}>
              {fmt(section.total)}
            </Text>
          </View>
        ) : null}
      </View>
    ));
  };
  const discount = toNum(invoice.discount);
  const shippingFee = toNum(invoice.shippingFee);
  const total = toNum(invoice.total);
  // F03/R1/B97: prefer the service's CONFIRMED-basis `totalPaid` (splitConfirmed).
  // The `payments` array is a LISTING read — it still carries DRAFT rows so they
  // can render below with a "Pending confirmation" label — so a fallback split
  // over it (for any caller that hasn't been updated to pass `totalPaid`) uses
  // the same shared predicate, never a bare PAID reduce that would count a
  // credit note or advance application as cash (B421). All-or-nothing on
  // `totalPaid`: `resolveConfirmedAmounts` never mixes a caller's own
  // `totalPaid` with a freshly re-split `creditApplied`/`advanceApplied`,
  // which would subtract the same credit twice and understate the balance.
  const {
    cash: totalPaid,
    creditApplied,
    advanceApplied,
  } = resolveConfirmedAmounts(invoice, invoice.payments);
  // B421 (review F3): roundMoney before the > 0 comparison/coloring below —
  // this subtracts three separately-computed figures, so an invoice fully
  // settled by a mix of cash/credit/advance can leave a sub-cent float
  // remnant that would otherwise render a red "Balance Due $0.00".
  const balance = roundMoney(total - totalPaid - creditApplied - advanceApplied);
  // W-1470 PR-B: the stamp is decided on the server's payment state; the Amount Paid switch is read only in pdfTotalsVisibility.
  const badgeInput = {
    status: invoice.status,
    total: toNum(invoice.total),
    balanceDue: invoice.balanceDue,
    isOverdue: invoice.isOverdue,
    dueDate: invoice.dueDate ? new Date(invoice.dueDate).toISOString() : null,
    tenantDay: invoice.tenantDay,
  };
  const show = pdfTotalsVisibility({
    ...invoice,
    paymentState: pdfPaymentState(badgeInput),
    totalPaid,
    paymentCount: invoice.payments.length,
  });
  const badge = pdfStatusBadge(badgeInput, !show.paymentFact);
  // B421: customer-facing wording is "Credit issued — CN-…" (brief ruling #3),
  // never folded into Amount Paid. Dedup + list every confirmed credit note
  // number applied to this invoice; falls back to the plain label if the
  // relation didn't resolve one.
  const creditNoteNumbers = Array.from(
    new Set(
      invoice.payments
        .filter((p) => p.status === "PAID" && p.method === CREDIT_NOTE_METHOD)
        .map((p) => p.creditNote?.creditNoteNumber)
        .filter((n): n is string => !!n),
    ),
  );
  const hideOriginalPrice = !!invoice.hideOriginalPrice;
  const showPerPiece =
    !invoice.hidePerPiece && invoice.items.some((i) => !i.display && !!i.perBaseUnit);
  // Deposit schedule (Tier 1): depositAmount arrives pre-computed from the
  // service (roundMoney(total*percent/100)); the remainder is simply what's
  // left of the total after it — independent of payments actually recorded.
  // (its "Remainder due <date>" is a due date, so a paid-at-sale invoice carries no schedule either)
  const hasDeposit =
    terms.showDueAndTerms && invoice.depositPercent != null && invoice.depositAmount != null;
  const depositAmount = invoice.depositAmount ?? 0;
  const remainderAmount = total - depositAmount;
  const where = invoiceAddresses(invoice);
  const billTo = addressText(where.billTo);
  const shipTo = addressText(where.shipTo);

  const tenant = invoice.tenant ?? null;
  const hasTenant = !!tenant?.businessName;
  const tenantAddrLine = [tenant?.city, [tenant?.state, tenant?.zip].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(", ");

  // Resolve per-render brand colors from tenant, with safe fallbacks.
  const primary =
    tenant?.primaryColor && /^#([0-9A-Fa-f]{6}|[0-9A-Fa-f]{3})$/.test(tenant.primaryColor)
      ? tenant.primaryColor
      : DEFAULT_BRAND;
  const navy = primary === DEFAULT_BRAND ? DEFAULT_NAVY : darken(primary);
  const styles = buildStyles(primary, navy, pageBottomSpace(invoice.footerText));
  const address = { style: styles.billSub, hyphenationCallback: wrapLong };
  // W-2875: a terms box that fits on a page moves to the next one whole; only a longer text may split.
  // 80 characters is under one printed line and 40 lines under one page, both with room to spare.
  const termsLines = (terms.termsAndConditions ?? "")
    .split("\n")
    .reduce((n, line) => n + Math.max(1, Math.ceil(line.length / 80)), 0);
  const termsMaySplit = termsLines > 40;

  const variant = invoice.variant;
  const generatedAt = invoice.generatedAt ?? new Date();
  const titlePrefix = variant === "draft" ? "DRAFT " : "";

  // W-3739: one block, printed once, at the place the business chose.
  const accountPlace = invoice.accountPlace ?? "due";
  const accountRows = (invoice.accountRows ?? []).map((row) => (
    <View key={row.kind} style={styles.accountRow}>
      <Text style={row.amount == null ? styles.accountHeading : styles.accountLabel}>
        {row.label}
      </Text>
      {row.amount == null ? null : <Text style={styles.accountValue}>{fmt(row.amount)}</Text>}
    </View>
  ));

  return (
    <Document
      title={`${titlePrefix}Invoice ${invoice.invoiceNumber}`}
      author={tenant?.businessName ?? undefined}
    >
      <Page size="A4" style={styles.page}>
        {/*
          Wrap everything *above* the Terms in a flexGrow:1 container.
          react-pdf occasionally ignores `marginTop: auto` alone — making
          the wrapper grow guarantees the Terms block ends up flush with
          the bottom of the page (above the fixed footer) regardless of
          how short the invoice body is.
        */}
        <View style={{ flexGrow: 1 }}>
          {/* Header */}
          <View style={styles.header}>
            <View>
              {hasTenant ? (
                <>
                  <View style={styles.logoBox}>
                    {tenant.logoDataUri ? (
                      <Image src={tenant.logoDataUri} style={styles.logoImage} />
                    ) : null}
                    <Text style={styles.logoText}>{tenant.businessName}</Text>
                  </View>
                  {tenant.addressLine1 ? (
                    <Text style={styles.logoSub}>{tenant.addressLine1}</Text>
                  ) : null}
                  {tenant.addressLine2 ? (
                    <Text style={styles.logoSub}>{tenant.addressLine2}</Text>
                  ) : null}
                  {tenantAddrLine ? <Text style={styles.logoSub}>{tenantAddrLine}</Text> : null}
                  {tenant.phone ? <Text style={styles.logoSub}>{tenant.phone}</Text> : null}
                  {tenant.customerEmail ? (
                    <Text style={styles.logoSub}>{tenant.customerEmail}</Text>
                  ) : null}
                  {tenant.website ? <Text style={styles.logoSub}>{tenant.website}</Text> : null}
                </>
              ) : (
                <View style={styles.logoBox}>
                  <View style={styles.logoSquare}>
                    <Text style={{ fontSize: 9, fontFamily: "Helvetica-Bold", color: "#fff" }}>
                      RF
                    </Text>
                  </View>
                  <Text style={styles.logoText}>RouteFlow</Text>
                </View>
              )}
            </View>
            <View style={{ alignItems: "flex-end" }}>
              <Text style={styles.invoiceTitle}>INVOICE</Text>
              <Text style={styles.invoiceNumber}>{invoice.invoiceNumber}</Text>
              {variant === "draft" ? (
                <View
                  style={[
                    styles.docBadge,
                    { backgroundColor: "#fef2f2", borderWidth: 1, borderColor: "#fecaca" },
                  ]}
                >
                  <Text style={[styles.docBadgeText, { color: DANGER }]}>DRAFT</Text>
                </View>
              ) : variant === "final" ? (
                <View style={[styles.docBadge, { backgroundColor: "#dcfce7" }]}>
                  <Text style={[styles.docBadgeText, { color: SUCCESS }]}>FINAL</Text>
                </View>
              ) : null}
              {show.statusBadge ? (
                <StatusBadge status={invoice.status} badge={badge} styles={styles} />
              ) : null}
              {accountPlace === "top" ? <View style={styles.totalsBox}>{accountRows}</View> : null}
            </View>
          </View>

          {/* Billing info */}
          <View style={styles.billGrid}>
            <View style={styles.billSection}>
              <Text style={styles.billLabel}>Bill To</Text>
              <Text style={styles.billValue}>{invoice.customer.businessName}</Text>
              {invoice.customer.contactName ? (
                <Text style={styles.billSub}>{invoice.customer.contactName}</Text>
              ) : null}
              {invoice.customer.phone ? (
                <Text style={styles.billSub}>{invoice.customer.phone}</Text>
              ) : null}
              {billTo ? <Text {...address}>{billTo}</Text> : null}
            </View>
            {shipTo && shipTo !== billTo ? (
              <View style={styles.billSection}>
                <Text style={styles.billLabel}>Ship To</Text>
                <Text style={styles.billValue}>{invoice.customer.businessName}</Text>
                <Text {...address}>{shipTo}</Text>
              </View>
            ) : null}
            <View style={{ flex: 1, alignItems: "flex-end" }}>
              <Text style={styles.billLabel}>Invoice Details</Text>
              <Text style={styles.billSub}>Invoice Date: {fmtDate(invoice.issueDate)}</Text>
              {terms.showDueAndTerms && !invoice.hideDueTerms && invoice.dueDate ? (
                <Text style={styles.billSub}>Due Date: {fmtDate(invoice.dueDate)}</Text>
              ) : null}
              {terms.showDueAndTerms && !invoice.hideDueTerms && invoice.paymentTermsLabel ? (
                <Text style={styles.billSub}>Terms: {invoice.paymentTermsLabel}</Text>
              ) : null}
              {show.paidDate && invoice.paidAt ? (
                <Text style={[styles.billSub, { color: SUCCESS }]}>
                  Paid: {fmtPaidDay(invoice.paidAt, invoice.tenantZone)}
                </Text>
              ) : null}
            </View>
          </View>

          {/* Line items */}
          {/* SA-1029: the Per piece column shows only when a today-layout line has a figure. */}
          <View style={styles.tableHeader}>
            <Text style={[styles.tableHeaderText, styles.colDescription]}>Description</Text>
            <Text style={[styles.tableHeaderText, styles.colQty]}>Qty</Text>
            <Text style={[styles.tableHeaderText, styles.colUnit]}>Unit Price</Text>
            {showPerPiece ? (
              <Text style={[styles.tableHeaderText, styles.colPerUnit]}>Per piece</Text>
            ) : null}
            <Text style={[styles.tableHeaderText, styles.colSubtotal]}>Subtotal</Text>
          </View>
          {sectionedRows((item, idx) => {
            // Plain numeric shape for the shared display-decision helpers — item's
            // own fields are `DecimalLike` (a Prisma Decimal is a valid member),
            // which InvoicePdfItemLike (a pure-function contract) doesn't accept.
            const itemForDisplay = {
              unitPrice: toNum(item.unitPrice),
              originalPrice: item.originalPrice != null ? toNum(item.originalPrice) : null,
              priceType: item.priceType ?? null,
              promoFreeUnits: item.promoFreeUnits ?? null,
            };
            const itemPromoNote = promoNote(itemForDisplay);
            const itemShowOriginal = showOriginalPrice(itemForDisplay, hideOriginalPrice);
            // SA-827: a mixed-pack line shown in pieces: one row per component, then the box row
            // carrying the stored amount, then the category-tax row. Every figure is pre-formatted by the mapper.
            const d = item.display?.layout === "components" ? item.display : null;
            const subLines = item.display?.layout === "components" ? undefined : item.subLines;
            // The box line's own row; in the components view it is the group row.
            const boxRow = (
              <View
                key={item.id}
                wrap={(subLines?.length ?? 0) > MAX_WHOLE_ROW_SUBLINES}
                style={[styles.tableRow, idx % 2 === 1 ? styles.tableRowAlt : {}]}
              >
                <View style={styles.colDescription}>
                  <Text style={styles.cellText}>{item.description}</Text>
                  {item.notes ? (
                    <Text
                      style={{ fontSize: 7, color: "#64748b", fontStyle: "italic", marginTop: 2 }}
                    >
                      {item.notes}
                    </Text>
                  ) : null}
                  {item.barcodeDataUri ? (
                    <View style={{ marginTop: 3 }}>
                      <Image
                        src={item.barcodeDataUri}
                        style={{ height: 18, width: 80, objectFit: "contain" }}
                      />
                      <Text style={{ fontSize: 6, color: "#64748b", marginTop: 1 }}>
                        {item.barcodeText}
                      </Text>
                    </View>
                  ) : null}
                  {/* #2717 M3: the pieces inside a mixed pack; the box line above stays authoritative. */}
                  {subLines?.map((sub, subIdx) => (
                    <View key={`${item.id}-sub-${subIdx}`} style={{ marginTop: 3, marginLeft: 8 }}>
                      <Text style={{ fontSize: 7, color: "#334155" }}>
                        {[
                          sub.name,
                          sub.qtyText,
                          sub.unitSku ? `SKU ${sub.unitSku}` : null,
                          sub.priceText,
                        ]
                          .filter(Boolean)
                          .join("  |  ")}
                      </Text>
                      {sub.barcodeDataUri ? (
                        <Image
                          src={sub.barcodeDataUri}
                          style={{ height: 14, width: 70, objectFit: "contain", marginTop: 1 }}
                        />
                      ) : null}
                      {sub.barcodeText ? (
                        <Text style={{ fontSize: 6, color: "#64748b" }}>{sub.barcodeText}</Text>
                      ) : null}
                    </View>
                  ))}
                </View>
                <View style={styles.colQty}>
                  <Text style={styles.cellTextRight}>
                    {item.display?.layout === "pieces"
                      ? item.display.qtyText
                      : qtyCellText({
                          qty: item.qty,
                          boxes: item.boxes,
                          pieces: item.pieces,
                          unitLabel: item.unitLabel,
                        })}
                  </Text>
                  {/* BUY_N_GET_M: name the free units, or the reduced subtotal reads
                    as a pricing error (F03/R9, mirrors the web renderer). */}
                  {itemPromoNote ? (
                    <Text
                      style={{
                        fontSize: 6.5,
                        color: WARNING,
                        textAlign: "right",
                        fontFamily: "Helvetica-Bold",
                        marginTop: 1,
                      }}
                    >
                      {itemPromoNote}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.colUnit}>
                  <Text style={styles.cellTextRight}>
                    {item.display?.layout === "pieces"
                      ? item.display.priceText
                      : fmt(item.unitPrice)}
                  </Text>
                  {itemShowOriginal && item.display?.layout !== "pieces" ? (
                    <Text
                      style={{
                        fontSize: 7.5,
                        color: GRAY,
                        textAlign: "right",
                        textDecoration: "line-through",
                      }}
                    >
                      {fmt(item.originalPrice as DecimalLike)}
                    </Text>
                  ) : null}
                  {item.msrp != null ? (
                    <Text style={{ fontSize: 6.5, color: GRAY, textAlign: "right", marginTop: 1 }}>
                      MSRP {fmt(item.msrp)}/{baseUnitSuffix(item.perBaseUnit)}
                    </Text>
                  ) : null}
                </View>
                {showPerPiece ? (
                  <View style={styles.colPerUnit}>
                    <Text style={styles.cellTextRight}>
                      {!item.display && item.perBaseUnit
                        ? formatPerBaseUnitPrice(item.perBaseUnit)
                        : ""}
                    </Text>
                  </View>
                ) : null}
                <Text style={[styles.cellTextRight, styles.colSubtotal]}>{fmt(item.subtotal)}</Text>
              </View>
            );
            if (!d) return boxRow;
            return (
              <View key={item.id}>
                {d.rows.map((row, rowIdx) => (
                  <View
                    key={`${item.id}-row-${rowIdx}`}
                    wrap={false}
                    style={[styles.tableRow, idx % 2 === 1 ? styles.tableRowAlt : {}]}
                  >
                    <View style={styles.colDescription}>
                      <Text style={styles.cellText}>{row.name}</Text>
                      {row.unitSku ? (
                        <Text style={{ fontSize: 7, color: "#334155" }}>SKU {row.unitSku}</Text>
                      ) : null}
                      {row.barcodeDataUri ? (
                        <Image
                          src={row.barcodeDataUri}
                          style={{ height: 14, width: 70, objectFit: "contain", marginTop: 1 }}
                        />
                      ) : null}
                      {row.barcodeText ? (
                        <Text style={{ fontSize: 6, color: "#64748b" }}>{row.barcodeText}</Text>
                      ) : null}
                    </View>
                    <View style={styles.colQty}>
                      <Text style={styles.cellTextRight}>{row.qtyText}</Text>
                    </View>
                    <View style={styles.colUnit}>
                      <Text style={styles.cellTextRight}>{row.priceText}</Text>
                    </View>
                    {showPerPiece ? <View style={styles.colPerUnit} /> : null}
                    <Text style={[styles.cellTextRight, styles.colSubtotal]}>{row.amountText}</Text>
                  </View>
                ))}
                {boxRow}
                {d.categoryTax ? (
                  <View
                    wrap={false}
                    style={[styles.tableRow, idx % 2 === 1 ? styles.tableRowAlt : {}]}
                  >
                    <View style={styles.colDescription}>
                      <Text style={styles.cellText}>{d.categoryTax.label}</Text>
                    </View>
                    <View style={styles.colQty} />
                    <View style={styles.colUnit} />
                    {showPerPiece ? <View style={styles.colPerUnit} /> : null}
                    <Text style={[styles.cellTextRight, styles.colSubtotal]}>
                      {d.categoryTax.amountText}
                    </Text>
                  </View>
                ) : null}
              </View>
            );
          })}

          {/* #2717 M3: order QR (opens the order in the buyer portal). */}
          {invoice.qrDataUri ? (
            <View style={{ marginTop: 10, alignItems: "flex-end" }}>
              <Image src={invoice.qrDataUri} style={{ height: 64, width: 64 }} />
              <Text style={{ fontSize: 6.5, color: "#64748b", marginTop: 2 }}>
                Scan to view this order
              </Text>
            </View>
          ) : null}

          {/* W-1367: Summary by category, only when the section totals reconciled */}
          {categorySummary ? (
            <View style={styles.totalsWrapper} wrap={false}>
              <View style={styles.totalsBox}>
                <Text style={[styles.totalLabel, { fontFamily: "Helvetica-Bold" }]}>
                  Summary by category
                </Text>
                {categorySummary.map((row) => (
                  <View key={row.title} style={styles.totalRow}>
                    <Text style={styles.totalLabel}>{row.title}</Text>
                    <Text style={styles.totalValue}>{fmt(row.total)}</Text>
                  </View>
                ))}
              </View>
            </View>
          ) : null}

          <PdfProductTotals rows={invoice.productTotals} />

          {/* Totals */}
          <View style={styles.totalsWrapper} wrap={false}>
            {accountPlace === "bottom" ? (
              <View style={[styles.totalsBox, { marginRight: "auto", justifyContent: "flex-end" }]}>
                {accountRows}
              </View>
            ) : null}
            <View style={styles.totalsBox}>
              {/* W-1185: the item count opens the totals box. */}
              <View style={styles.totalRow}>
                <Text style={styles.itemsLabel}>Items</Text>
                <Text style={styles.itemsValue}>
                  {formatInvoiceLineCounts(
                    invoice.items.map((i) => ({
                      qty: toNum(i.qty),
                      boxes: i.boxes,
                      pieces: i.pieces,
                      unitsPerBox: i.unitsPerBox,
                      unitLabel: i.unitLabel,
                      packLabel: i.packLabel,
                      baseLabel: i.baseLabel,
                      unit: i.product?.unit,
                      product: { unitsPerBox: i.product?.unitsPerBox },
                      systemKind: i.systemKind,
                    })),
                  )}
                </Text>
              </View>
              <View style={styles.totalRow}>
                <Text style={styles.totalLabel}>Subtotal</Text>
                <Text style={styles.totalValue}>{fmt(subtotal)}</Text>
              </View>
              {taxAmount > 0 ? (
                <View style={styles.totalRow}>
                  <Text style={styles.totalLabel}>Tax</Text>
                  <Text style={styles.totalValue}>{fmt(taxAmount)}</Text>
                </View>
              ) : null}
              {taxSplit.charges.map((c) => (
                <View key={c.key} style={styles.totalRow}>
                  <Text style={styles.totalLabel}>{c.label}</Text>
                  <Text style={styles.totalValue}>{fmt(c.amount)}</Text>
                </View>
              ))}
              {discount > 0 ? (
                <View style={styles.totalRow}>
                  <Text style={[styles.totalLabel, { color: SUCCESS }]}>Discount</Text>
                  <Text style={[styles.totalValue, { color: SUCCESS }]}>-{fmt(discount)}</Text>
                </View>
              ) : null}
              {shippingFee > 0 ? (
                <View style={styles.totalRow}>
                  <Text style={styles.totalLabel}>Shipping</Text>
                  <Text style={styles.totalValue}>{fmt(shippingFee)}</Text>
                </View>
              ) : null}
              <View style={styles.totalDivider} />
              <View style={styles.totalBigRow}>
                <Text style={styles.totalBigLabel}>Total</Text>
                <Text style={styles.totalBigValue}>{fmt(total)}</Text>
              </View>
              {hasDeposit ? (
                <View>
                  <View style={styles.totalRow}>
                    <Text style={styles.totalLabel}>
                      Deposit due {fmtDate(invoice.depositDueDate)}
                    </Text>
                    <Text style={styles.totalValue}>{fmt(depositAmount)}</Text>
                  </View>
                  <View style={styles.totalRow}>
                    <Text style={styles.totalLabel}>Remainder due {fmtDate(invoice.dueDate)}</Text>
                    <Text style={styles.totalValue}>{fmt(remainderAmount)}</Text>
                  </View>
                </View>
              ) : null}
              {show.amountPaidRow ? (
                <View style={styles.totalRow}>
                  <Text style={[styles.totalLabel, { color: SUCCESS }]}>Amount Paid</Text>
                  <Text style={[styles.totalValue, { color: SUCCESS }]}>-{fmt(totalPaid)}</Text>
                </View>
              ) : null}
              {/* B421: a credit note or advance reduces the balance but is never
                  cash the customer paid — neutral styling, never SUCCESS-green. */}
              {creditApplied > 0 ? (
                <View style={styles.totalRow}>
                  <Text style={styles.totalLabel}>
                    Credit issued
                    {creditNoteNumbers.length > 0 ? ` — ${creditNoteNumbers.join(", ")}` : ""}
                  </Text>
                  <Text style={styles.totalValue}>-{fmt(creditApplied)}</Text>
                </View>
              ) : null}
              {advanceApplied > 0 ? (
                <View style={styles.totalRow}>
                  <Text style={styles.totalLabel}>Advance applied</Text>
                  <Text style={styles.totalValue}>-{fmt(advanceApplied)}</Text>
                </View>
              ) : null}
              {show.balanceDueRow ? <View style={styles.totalDivider} /> : null}
              {show.balanceDueRow ? (
                <View style={styles.totalBigRow}>
                  <Text style={[styles.totalBigLabel, { color: balance > 0 ? DANGER : SUCCESS }]}>
                    Balance Due
                  </Text>
                  <Text style={[styles.totalBigValue, { color: balance > 0 ? DANGER : SUCCESS }]}>
                    {fmt(balance > 0 ? balance : 0)}
                  </Text>
                </View>
              ) : null}
              {accountPlace === "due" ? accountRows : null}
            </View>
          </View>

          {/* Payment history */}
          {show.paymentHistory ? (
            <View>
              <Text style={styles.sectionTitle}>Payment History</Text>
              {invoice.payments.map((pmt) => {
                // F03/R1/R2/B97: a DRAFT (unconfirmed) row stays LISTED — it must
                // not silently disappear — but is never counted in Amount Paid
                // above, so it's labeled here instead of shown as confirmed money.
                const isDraft = pmt.status === "DRAFT";
                return (
                  <View key={pmt.id} style={styles.paymentRow}>
                    <View>
                      <Text style={{ fontSize: 9, color: navy }}>{methodWords(pmt.method)}</Text>
                      {isDraft ? (
                        <Text
                          style={{ fontSize: 7.5, color: WARNING, fontFamily: "Helvetica-Bold" }}
                        >
                          Pending confirmation
                        </Text>
                      ) : pmt.method === "CREDIT_NOTE" && pmt.creditNote?.reason ? (
                        <Text style={{ fontSize: 8, color: GRAY }}>
                          Credit {pmt.creditNote.creditNoteNumber} — {pmt.creditNote.reason}
                        </Text>
                      ) : pmt.reference ? (
                        <Text style={{ fontSize: 8, color: GRAY }}>Ref: {pmt.reference}</Text>
                      ) : null}
                      {movedToCreditWords(pmt) ? (
                        <Text style={{ fontSize: 8, color: GRAY }}>{movedToCreditWords(pmt)}</Text>
                      ) : null}
                    </View>
                    <View style={{ alignItems: "flex-end" }}>
                      <Text
                        style={{
                          fontSize: 9,
                          fontFamily: "Helvetica-Bold",
                          color: isDraft ? WARNING : SUCCESS,
                        }}
                      >
                        {fmt(pmt.amount)}
                      </Text>
                      <Text style={{ fontSize: 8, color: GRAY }}>
                        {fmtPaidDay(pmt.paidAt, invoice.tenantZone)}
                      </Text>
                    </View>
                  </View>
                );
              })}
            </View>
          ) : null}

          {/* Shipment tracking (carrier delivery) */}
          {invoice.shippingTrackingNumber ? (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.sectionTitle}>Shipment</Text>
              <Text style={{ fontSize: 9, color: GRAY }}>
                {invoice.shippingCarrier
                  ? `Shipped via ${carrierLabel(invoice.shippingCarrier)} — `
                  : ""}
                Tracking: {invoice.shippingTrackingNumber}
              </Text>
              {getTrackingUrl(invoice.shippingCarrier, invoice.shippingTrackingNumber) ? (
                <Link
                  src={
                    getTrackingUrl(
                      invoice.shippingCarrier,
                      invoice.shippingTrackingNumber,
                    ) as string
                  }
                  style={{ fontSize: 9, color: "#2563eb" }}
                >
                  Track this package
                </Link>
              ) : null}
            </View>
          ) : null}

          {/* Notes */}
          {invoice.notes ? (
            <View style={{ marginTop: 16 }}>
              <Text style={styles.sectionTitle}>Notes</Text>
              <Text style={{ fontSize: 9, color: GRAY }}>{invoice.notes}</Text>
            </View>
          ) : null}
        </View>
        {/* /flexGrow:1 wrapper */}

        {/*
          Terms & Conditions — sits OUTSIDE the flexGrow:1 wrapper above
          and is therefore pushed to the bottom of the last page (above
          the fixed footer) regardless of how short the invoice body is.
          Styled as a distinct callout block (accent top border + light
          fill) so it reads as a separate section rather than another row
          of body copy.
        */}
        {terms.termsAndConditions ? (
          // marginTop:auto pins it to the bottom of the page when short.
          <View style={styles.termsWrapper}>
            <View style={styles.termsBox} wrap={termsMaySplit}>
              <Text style={styles.termsLabel}>Terms &amp; Conditions</Text>
              <Text style={styles.termsBody}>{terms.termsAndConditions}</Text>
            </View>
          </View>
        ) : null}

        <PdfHowToPay rows={invoice.howToPay} color={navy} />

        {/* Footer */}
        {footerTextForPrint(invoice.footerText) ? (
          <View
            style={{ position: "absolute", bottom: FOOTER_TEXT_BOTTOM, left: 44, right: 44 }}
            fixed
          >
            <Text style={styles.footerText}>{footerTextForPrint(invoice.footerText)}</Text>
          </View>
        ) : null}
        <View style={styles.footer} fixed>
          <Text style={styles.footerText}>
            {hasTenant
              ? [tenant.businessName, tenant.website].filter(Boolean).join(" · ")
              : "RouteFlow"}
          </Text>
          <Text style={styles.footerMuted}>Powered by RouteFlow</Text>
          <Text style={styles.footerText}>
            Generated {asOfText(generatedAt, invoice.tenantZone ?? "UTC")}
          </Text>
        </View>

        {/*
          DRAFT watermark — drawn last (over the content) at a very low opacity so
          it clearly marks the page as a non-final proforma without harming
          readability. `fixed` repeats it on every page.
        */}
        {variant === "draft" ? (
          <View style={styles.watermark} fixed>
            <Text style={styles.watermarkText}>DRAFT</Text>
          </View>
        ) : null}
      </Page>
    </Document>
  );
}
