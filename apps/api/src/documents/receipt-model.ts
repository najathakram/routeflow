import { InvoiceStatus } from "@prisma/client";
import {
  cashierNameOf,
  billedChargeLines,
  counterMethodLine,
  explainedTaxRatePercent,
  formatReceiptMoney,
  orderDateDrift,
  receiptFigures,
  receiptLineAmounts,
  receiptLineDetail,
  roundMoney,
  storedTaxRatePercent,
  sumConfirmed,
  type ProductLine,
} from "@routeflow/pricing";
import type { ReceiptLine, ReceiptModel } from "@routeflow/types";
import {
  checkReferenceOf,
  servedCashTendered,
  servedChange,
} from "../orders/counter-sale/counter-sale-readback";
import { CREDIT_WORDS_API } from "../common/credit-words";
import { RECEIPT_FOOTER_MAX_CHARS } from "../system-config/receipt-footer";
import {
  counterReturnSplit,
  type CreditNoteFact,
  type ReturnProvenance,
  type TodayOrderRecord,
  TODAYS_SALE_METHOD_ORDER,
  todaysMethodOf,
} from "../orders/counter-sale/counter-sale-today";
import { receiptProductTotals } from "./receipt-product-totals";

/**
 * The pure half of the order receipt (SA-751r): stored rows in, the shared `ReceiptModel` out. It mirrors the web's
 * `receiptModelFromOrder` (the print view's reprint), line for line, so the email and the print can never print different
 * figures for the same sale. Money goes through @routeflow/pricing; nothing here reads a clock, a database or a request.
 *
 * ONE money model (SA-762r): Tax is the order's tax, Adjustments whatever remains after it, and the tax rate is named only
 * when `explainedTaxRatePercent` says the stored line rate reproduces the tax. The same helper names the rate on the counter
 * receipt and the reprint; nothing here derives it differently.
 */

/** An order line as the receipt select returns it (Decimals arrive as strings or Decimal objects: always `Number()`ed). */
export interface ReceiptLineInput {
  id: string;
  name: string | null;
  status: string;
  qty: unknown;
  unitPrice: unknown;
  /** the stored LIST price (`OrderItem.originalPrice`); null = none */
  originalPrice?: unknown;
  /** the stored price type: the invoices' original-price rule (`showOriginalPrice`) reads it */
  priceType?: string | null;
  /** the cashier's per-line note (`OrderItem.notes`), printed under the line */
  notes?: string | null;
  unitsPerBox: number | null;
  boxes: number | null;
  pieces: number | null;
  /** SA-1040 B4a: the stored selling unit of a unit line ("Case"); null or absent on a pack line */
  unitLabel?: string | null;
  /** W-2719: what "Total by product" counts with */
  productId?: string | null;
  packLabel?: string | null;
  baseLabel?: string | null;
  product: {
    id?: string;
    name: string;
    variantName: string | null;
    parentProductId: string | null;
    tenantId?: string | null;
    parent: { name: string; tenantId?: string | null } | null;
    /** the product's own selling unit ("each", "lb"): the unit word a plain line's detail prints (row 317b) */
    unit?: string | null;
    unitsPerBox?: number | null;
  } | null;
}

export interface ReceiptOrderInput {
  id: string;
  orderNumber: string | null;
  status: string;
  total: unknown;
  tax: unknown;
  createdAt: Date;
  orderDate: Date | null;
  counterSale: boolean;
  /** cash handed over (`Order.counterCashTendered`); null on a legacy or non-cash sale: no Tendered / Change */
  counterCashTendered?: unknown;
  /** only the name and the walk-in flag: the customer's email is never read (the address is the cashier's to type) */
  customer: { businessName: string | null; isWalkIn: boolean | null } | null;
  /** row 317: the staff user who rang the sale (`Order.soldBy`, the username only); absent/null on an older sale */
  soldBy?: { username: string | null } | null;
  lineItems: ReceiptLineInput[];
}

export interface ReceiptInvoiceInput {
  id: string;
  invoiceNumber: string | null;
  status: string;
  /** the stored line rates the tax rate is read from; absent = no rate can be named. CQ-03: the billed levy and its category. */
  items?: ReadonlyArray<{
    taxRate?: unknown;
    categoryTaxAmount?: unknown;
    trackedCategoryId?: string | null;
    categoryTaxType?: string | null;
    trackedCategory?: { id?: string | null; name?: string | null; taxType?: string | null } | null;
  }>;
}

export interface ReceiptPaymentInput {
  invoiceId: string;
  method: string;
  amount: unknown;
  status: string;
  /** W-713: the check number on a CHECK tender (`Payment.reference`); the emailed receipt prints it as the reprint does */
  reference?: string | null;
  /** SA-838: the credit note this payment applied, and the invoice that note was issued against (counter sales only) */
  creditNoteId?: string | null;
  creditNote?: { invoiceId: string | null } | null;
}

/** SA-838a: what a COUNTER sale's return split reads (the receipt service's reads; the Today's-sales page reads the same). */
export interface ReceiptReturnData {
  returns: TodayOrderRecord["returns"];
  carriedReturns: readonly ReturnProvenance[];
  creditNotes: ReadonlyMap<string, CreditNoteFact>;
}

/** The receipt header and footer: TenantConfig first, the legacy SystemConfig values behind it (as `GET /settings` reads them). */
export interface ReceiptBranding {
  businessName?: string | null;
  street?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  phone?: string | null;
  /** SystemConfig `receiptFooter`: tenant text, at most 200 characters. HTML-escaped by the email template. */
  footer?: string | null;
  /** the tenant's configured rate in percent (`settings.taxRate`): a stored line rate is named only when it equals this */
  configuredTaxPercent?: number | null;
  /** the tenant's `invoice.hideOriginalPrice`: no struck price and no Discounts row (the invoices' own setting) */
  hideOriginalPrice?: boolean;
  /** W-2719: the business picked the counter receipt for "Total by product" */
  productTotals?: boolean;
  productLines?: ReadonlyArray<ProductLine>;
}

const DEAD_INVOICE_STATUSES: readonly string[] = [InvoiceStatus.VOID, InvoiceStatus.WRITTEN_OFF];

/** A live invoice: not VOID and not written off (the same rule Today's sales uses for "voided"). */
export const isLiveInvoice = (i: Pick<ReceiptInvoiceInput, "status">): boolean =>
  !DEAD_INVOICE_STATUSES.includes(i.status);

/** Sign first: a downward reprice reads "-$1.00", never "$-1.00". The ONE formatter (pricing), shared with the web. */
export { formatReceiptMoney };

const clean = (s: string | null | undefined): string => (s ?? "").trim();
const num = (v: unknown): number => (v == null ? 0 : Number(v));

/**
 * A non-counter (delivery) order's Payment method line, exactly as master printed it: labels only, in master's order,
 * an advance application read as credit (#3576 Opus MUST: R7b is counter-only, so delivery emails never change the
 * order or the fold). SA-1211 A1.7 supersedes "exactly as master printed it" for the WORD only: Store credit now reads Credit.
 */
const DELIVERY_METHOD_ORDER = ["CASH", "CARD", "CHECK", "OTHER", "STORE_CREDIT"] as const;
const DELIVERY_METHOD_LABEL: Record<(typeof DELIVERY_METHOD_ORDER)[number], string> = {
  CASH: "Cash",
  CARD: "Card",
  CHECK: "Check",
  OTHER: "Other",
  STORE_CREDIT: CREDIT_WORDS_API.noun,
};
function deliveryMethodLine(tenders: ReadonlyArray<{ method: string }>): string {
  const used = new Set(tenders.map((t) => (t.method === "ADVANCE" ? "STORE_CREDIT" : t.method)));
  return DELIVERY_METHOD_ORDER.filter((m) => used.has(m))
    .map((m) => DELIVERY_METHOD_LABEL[m])
    .join(" + ");
}

/** "Oct 7, 2026, 11:15 AM" in the given zone; a zone Intl does not know falls back to UTC (never a RangeError). */
export function formatSaleTime(at: Date, timeZone?: string | null): string {
  const format = (zone: string | undefined) =>
    new Intl.DateTimeFormat("en-US", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: zone,
    }).format(at);
  try {
    return format(timeZone || undefined);
  } catch {
    return format("UTC");
  }
}

/** "Fri, Nov 6, 2026" for a chosen business day (a YYYY-MM-DD string has no time and no zone). */
export function formatSaleDay(day: string): string {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00Z`));
}

/** A catalogue product's display name, the web's `displayProductName` rule: a variant reads "<parent> - <variant>". */
function productName(p: NonNullable<ReceiptLineInput["product"]>): string {
  if (!p.parentProductId && !p.parent) return p.name;
  const variant = (p.variantName ?? p.name).trim();
  if (!variant) return p.name;
  const parent = p.parent?.name;
  if (!parent) return variant;
  // a legacy variant name that already starts with the parent's must not double up
  return variant.toLowerCase().startsWith(`${parent} - `.toLowerCase())
    ? variant
    : `${parent} - ${variant}`;
}

function lineName(l: ReceiptLineInput): string {
  const base = clean(l.product ? productName(l.product) : l.name) || clean(l.name);
  return base || "Item";
}

/** "3 × $2.50 each" or "1 box + 3 pcs × $12.00 per box": the ONE text (pricing's `receiptLineDetail`), the same the web prints. */
function lineDetail(l: ReceiptLineInput): string {
  return receiptLineDetail({
    unitPrice: num(l.unitPrice),
    qty: num(l.qty),
    unitsPerBox: l.unitsPerBox,
    boxes: l.boxes,
    pieces: l.pieces,
    unit: l.product?.unit,
    unitLabel: l.unitLabel ?? null,
  });
}

function receiptHeader(b: ReceiptBranding) {
  const cityLine = [[clean(b.city), clean(b.state)].filter(Boolean).join(", "), clean(b.zip)]
    .filter(Boolean)
    .join(" ");
  return {
    name: clean(b.businessName) || null,
    addressLines: [clean(b.street), cityLine].filter(Boolean),
    phone: clean(b.phone) || null,
  };
}

export function buildReceiptModel(
  order: ReceiptOrderInput,
  invoices: readonly ReceiptInvoiceInput[],
  payments: readonly ReceiptPaymentInput[],
  branding: ReceiptBranding,
  zone: string | null,
  returnData?: ReceiptReturnData,
): ReceiptModel {
  const live = invoices.filter(isLiveInvoice);
  const shown = live[0] ?? invoices[0];
  const liveIds = new Set(live.map((i) => i.id));
  const livePayments = payments.filter((p) => liveIds.has(p.invoiceId));

  const lines: ReceiptLine[] = order.lineItems
    .filter((l) => l.status !== "CANCELLED")
    .map((l) => {
      // ONE rule for a lowered price (pricing's receiptLineAmounts, shared with the counter receipt and the reprint): the
      // stored list price is struck and the difference is a Discounts row, only when the price was LOWERED
      const { total, original, discount } = receiptLineAmounts({
        unitPrice: num(l.unitPrice),
        originalPrice: l.originalPrice == null ? null : num(l.originalPrice),
        priceType: l.priceType,
        hideOriginalPrice: !!branding.hideOriginalPrice,
        qty: num(l.qty),
        boxes: l.boxes,
        pieces: l.pieces,
        unitsPerBox: l.unitsPerBox,
      });
      return {
        key: l.id,
        name: lineName(l),
        detail: lineDetail(l),
        note: clean(l.notes) || null,
        total,
        original,
        discount,
      };
    });
  const netSubtotal = roundMoney(lines.reduce((sum, l) => sum + l.total, 0));
  const discounts = roundMoney(lines.reduce((sum, l) => sum + l.discount, 0));
  const total = roundMoney(num(order.total));
  // everything paid on the live invoices, the own return credit included: the balance is what is left of the total after ALL of it
  const paidInAll = roundMoney(
    sumConfirmed(livePayments.map((p) => ({ amount: p.amount, status: p.status }))),
  );
  const balanceDue = Math.max(0, roundMoney(total - paidInAll));

  // A COUNTER sale prints the reprint's lines (SA-838 + SA-838a): the SAME `counterReturnSplit` the Today's-sales row calls splits
  // what was TENDERED from the sale's own return credit and settles each own return, so Paid, the Payment method and the
  // Returned / Refunded / Credit kept / Credit used / Return in progress lines are the reprint's, never a second derivation.
  // Any other order keeps every payment a tender and prints no return line (R7b is counter-only: no carried or credit-note
  // reads are made for it either).
  const split = order.counterSale
    ? counterReturnSplit({
        orderId: order.id,
        invoiceIds: invoices.map((i) => i.id),
        payments: livePayments,
        returns: returnData?.returns ?? [],
        carriedReturns: returnData?.carriedReturns,
        creditNotes: returnData?.creditNotes,
      })
    : null;
  // the till's ONE method order and labels (an ADVANCE application is a tender here exactly as on the print: SA-838)
  const tenders = split
    ? split.tenderMethods
    : TODAYS_SALE_METHOD_ORDER.map((method) => ({
        method,
        amount: roundMoney(
          sumConfirmed(
            livePayments
              .filter((p) => todaysMethodOf(p.method) === method)
              .map((p) => ({ amount: p.amount, status: p.status })),
          ),
        ),
      })).filter((t) => t.amount > 0);
  const paid = split ? split.tenderPaid : paidInAll;
  const hasTender = tenders.length > 0;
  const onAccount = !hasTender && balanceDue > 0;
  // CQ-03: the levy the live invoices billed is its own named charge; Tax is the regular tax only; Adjustments the rest
  const { tax, charges, adjustments } = receiptFigures({
    netSubtotal,
    total,
    tax: num(order.tax),
    charges: billedChargeLines(live.flatMap((i) => i.items ?? [])),
  });
  const taxRatePercent = explainedTaxRatePercent({
    base: netSubtotal,
    tax,
    // a STORED line rate corroborated by the configured rate; never inferred from the tax (pricing)
    ratePercent: storedTaxRatePercent(
      live.map((i) => ({ lines: i.items ?? [] })),
      branding.configuredTaxPercent,
    ),
  });
  // Tendered is what was handed over, and Change the SERVER's figure: both come from the gates the POST / by-key response and the
  // Today's row use (`servedCashTendered`: a CASH-first sale; `servedChange`: that, with nothing left to pay), never recomputed
  // here. The payments arrive in the order they were taken (the service orders them), because the first stored tender decides.
  const tendered = servedCashTendered(order.counterCashTendered, livePayments);
  // cut by code points (never through a surrogate pair) at the ONE footer cap the settings route enforces
  const footer = Array.from(clean(branding.footer)).slice(0, RECEIPT_FOOTER_MAX_CHARS).join("");
  const walkIn = !order.customer || !!order.customer.isWalkIn;
  const customerName = walkIn ? "" : clean(order.customer?.businessName);
  // a counter sale is dated when it was rung, unless it was dated to another day (W-1188: it prints that day and carries the
  // entry time apart); any other order by its business date
  const drift = order.counterSale ? orderDateDrift(order.orderDate, order.createdAt, zone) : null;
  const soldAt = order.counterSale ? order.createdAt : (order.orderDate ?? order.createdAt);

  const productTotals = branding.productTotals
    ? receiptProductTotals(order.lineItems, branding.productLines)
    : [];

  return {
    ...(productTotals.length ? { productTotals } : {}),
    header: receiptHeader(branding),
    orderNumber: order.orderNumber ?? "",
    invoiceNumber: shown?.invoiceNumber ?? "",
    invoiceId: shown?.id ?? "",
    dateLabel: drift ? formatSaleDay(drift.day) : formatSaleTime(soldAt, zone),
    ...(drift ? { enteredLabel: formatSaleTime(order.createdAt, zone) } : {}),
    lines,
    cashier: cashierNameOf(order.soldBy),
    customerName: customerName || null,
    subtotal: roundMoney(netSubtotal + discounts),
    discounts,
    tax,
    charges,
    adjustments,
    taxRatePercent,
    footer: footer || null,
    total,
    paid,
    balanceDue,
    onAccount,
    paymentNotRecorded: false,
    showPaid: hasTender,
    showBalance: onAccount || balanceDue > 0,
    // a counter sale: the reprint's very line (pricing's counterMethodLine), amounts and all; any other order: master's
    methodLabel: !hasTender
      ? null
      : split
        ? counterMethodLine(tenders, { checkReference: checkReferenceOf(livePayments) })
        : deliveryMethodLine(tenders),
    tendered,
    tenderedAsEntered: false,
    change: servedChange(order.counterCashTendered, livePayments, balanceDue),
    changeAsEntered: false,
    ...(split
      ? {
          returned: split.returnLines.applied > 0 ? split.returnLines.applied : null,
          refunded: split.returnLines.refunded > 0 ? split.returnLines.refunded : null,
          creditKept: split.returnLines.kept > 0 ? split.returnLines.kept : null,
          creditUsed: split.returnLines.used > 0 ? split.returnLines.used : null,
          returnPending: split.returnLines.pending,
        }
      : {}),
  };
}
