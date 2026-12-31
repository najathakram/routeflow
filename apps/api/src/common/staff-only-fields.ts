/**
 * Customer-facing order and invoice responses carry an ALLOWLIST of fields, never "everything but".
 *
 * A DENYLIST of staff-only keys leaks every column added to Order / OrderItem / Invoice /
 * InvoicePayment tomorrow (an idempotency key, a write-off reason, a payment's image key, a bounce
 * reason ...). Here a customer-facing response is a PROJECTION: only the keys listed below survive,
 * at every level, so a new column stays staff-only until someone lists it. The lists are built from
 * the fields the buyer screens read (apps/web/app/buyer/**, apps/mobile/app/(customer)/**) and the
 * shared buyer contract (packages/types/api/buyer.ts). The sibling of `pickSelfServiceFields`
 * (customers/self-service-fields.ts), which does the same for what a customer may WRITE.
 *
 * Applied at every CUSTOMER / buyer-portal read and write route, alongside `redactUpsellForCustomer`
 * (./upsell-redaction.ts, which must run FIRST: it nulls an upsell's base price in place). Every
 * helper returns a COPY and never mutates its input, so a staff caller holding the same row is
 * unaffected; staff responses never go through here. null / undefined pass through as-is, and a
 * non-object value passes through unchanged. Money fields derived from rows this helper trims
 * (balanceDue, paidAmount ...) must be computed BEFORE it runs.
 */
import { safeParentName } from "../invoices/invoice-line-name";
import { invoiceTaxSplit, type BilledChargeItem } from "@routeflow/pricing";
import { redactUpsellForCustomer } from "./upsell-redaction";
import { derivedBackordered, type BackorderVisibility } from "../orders/backorder-visibility";
import { notesWithoutStatusLines } from "../orders/order-status-lines";

/** Order scalars + relations a buyer screen reads. `customer`, `routeRun`, `editWindow` are projected below. */
export const CUSTOMER_ORDER_FIELDS = [
  "id",
  "orderNumber",
  "status",
  // Row 380: the edit revision a buyer edit sends back (a 409 ORDER_REVISION_STALE when it is behind).
  "revisionNumber",
  // W-1187 PR-2c: the compare-and-swap token a buyer's line reorder sends back (a 409 when the order moved on).
  "updatedAt",
  "createdAt",
  "requestedDeliveryDate",
  "deliveredAt",
  "notes",
  "urgent",
  "subtotal",
  "tax",
  "total",
  "discountAmount",
  "discountTaxBase", // W-3683: whether that discount comes off before or after tax, for the edit's live total
  "editWindow",
  // How the order reaches the buyer and, once shipped, its carrier details (the shipment card).
  "fulfillPath",
  "shippingCarrier",
  "shippingTrackingNumber",
  "shippedAt",
] as const;

/** Order line (OrderItem) scalars a buyer screen reads. `product` and `components` are projected below. */
export const CUSTOMER_ORDER_ITEM_FIELDS = [
  "id",
  "productId",
  "name",
  "qty",
  "deliveredQty",
  "unitPrice",
  "subtotal",
  "priceType",
  "originalPrice",
  "status",
  "boxes",
  "pieces",
  "unitsPerBox",
  "unitLabel",
  "promoFreeUnits",
  "categoryTaxAmount",
  "notes",
] as const;

/** Invoice scalars + the money fields the server derives for the buyer. `items` / `payments` are projected below. */
export const CUSTOMER_INVOICE_FIELDS = [
  "id",
  "invoiceNumber",
  "status",
  "issueDate",
  "dueDate",
  "createdAt",
  "sentAt",
  "paidAt",
  "orderId",
  "subtotal",
  "taxAmount",
  "discount",
  "shippingFee",
  "total",
  "notes",
  "terms",
  "pdfUrl",
  "paymentTermsLabel",
  "depositPercent",
  "depositDueDate",
  "depositAmount",
  "depositOverdue",
  "hideOriginalPrice",
  "hidePerPiece",
  "balanceDue",
  "paidAmount",
  "creditApplied",
  "advanceApplied",
  "isOverdue",
  "overpaidBy", // SA-763r P-3: derived, max(0, confirmed external paid - total)
  "revisedAt", // SA-763r P-3: derived, the latest invoice.revised audit row (null when never revised)
  "paidAtSale", // row 401: derived boolean (isPaidAtSale), so the buyer copy shows no due date / terms on a till sale
  "accountBlock", // SA-1228 D5: the detail read's account rows (SA-1197), as given; [] when the switch is off
  "accountPlace", // W-3739: where the business prints those rows
] as const;

/** Invoice line scalars a buyer screen reads. `product`, `components` and the category NAME are projected below; the
 *  line's tracked subcategory is not (no buyer screen renders it). */
export const CUSTOMER_INVOICE_ITEM_FIELDS = [
  "id",
  "description",
  "productId",
  "qty",
  "unitPrice",
  "discount",
  "originalPrice",
  "msrp",
  "priceType",
  "subtotal",
  "unitLabel",
  "boxes",
  "pieces",
  "unitsPerBox",
  "promoFreeUnits",
  "notes",
  "categoryTaxAmount",
  "displayUnit", // SA-827: derived { kind, label } of the unit the line is shown in (never a stored column)
  "perBaseUnit", // SA-1029: derived { price, unit } per base piece of a pack line (the raw baseLabel stays off the wire)
] as const;

/** Invoice payment scalars a buyer screen reads (no memo, image key, bank charge, bounce reason or replaced-payment link). */
export const CUSTOMER_PAYMENT_FIELDS = [
  "id",
  "invoiceId",
  "amount",
  "method",
  "reference",
  "paidAt",
  "day", // W-3064: computed by the buyer route, never stored
  "createdAt",
  "status",
  "checkStatus",
  "nsfFeeAmount",
] as const;

/** The invoice stub an order's detail carries. */
const CUSTOMER_ORDER_INVOICE_FIELDS = ["id", "invoiceNumber", "status", "total"] as const;
const CUSTOMER_PRODUCT_FIELDS = [
  "id",
  "name",
  "unit",
  "unitsPerBox",
  // W-2424: what a line needs to read "<Family> - <Variant>"; the parent goes out as its name only
  "variantName",
  "nameIsWhole",
  "parentProductId",
] as const;
const CUSTOMER_COMPONENT_FIELDS = [
  "id",
  "componentProductId",
  "name",
  "qty",
  "unitSku",
  "unitBarcode",
  "barcodeSymbology",
  "displayUnitPrice4",
  "position",
] as const;
const CUSTOMER_CREDIT_NOTE_FIELDS = [
  "id",
  "creditNoteNumber",
  "reason",
  "amount",
  "amountUsed",
  "status",
] as const;
const CUSTOMER_CHANGE_REQUEST_FIELDS = [
  "id",
  "orderId",
  "orderItemId",
  "productId",
  "type",
  "status",
  "payload",
  "note",
  "resolution",
  "resolutionReason",
  "nextOrderId",
  "resolvedAt",
  "createdAt",
] as const;

/** A payment row is confirmed only when PAID (the same rule as `splitConfirmed`). */
const CONFIRMED_PAYMENT_STATUS = "PAID";
const DRAFT_INVOICE_STATUS = "DRAFT";

export type Row = Record<string, unknown>;

export function isRow(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The listed keys of `row` that are present, copied (a Decimal / Date value is carried by reference). */
export function pick(row: Row, keys: readonly string[]): Row {
  const out: Row = {};
  for (const key of keys) if (Object.prototype.hasOwnProperty.call(row, key)) out[key] = row[key];
  return out;
}

/** `value` projected through `fn` when it is a row, mapped when it is an array, as-is otherwise (null stays null). */
export function shape(value: unknown, fn: (row: Row) => Row): unknown {
  if (Array.isArray(value)) return value.map((v) => (isRow(v) ? fn(v) : v));
  return isRow(value) ? fn(value) : value;
}

const customerProduct = (p: Row) => {
  const out = pick(p, CUSTOMER_PRODUCT_FIELDS);
  const family = safeParentName(p as { tenantId?: string | null; parent?: { name?: string } }); // B1211
  if (family) out.parent = { name: family };
  return out;
};
const customerComponent = (c: Row) => pick(c, CUSTOMER_COMPONENT_FIELDS);
const customerCategory = (c: Row) => pick(c, ["name"]);

/** What the order projection may derive from the seller's settings (never from a client). */
export interface CustomerOrderOptions {
  /**
   * OOS PR2: the seller's `orders.buyerBackorderVisibility`. Only "show" adds the derived
   * `backordered` flag to a line (and only when the line carries the persisted marker); "hide" and
   * an absent option add NOTHING, and the raw marker column is in no allowlist.
   */
  backorderVisibility?: BackorderVisibility;
}

function customerOrderItem(line: Row, opts: CustomerOrderOptions = {}): Row {
  const out = pick(line, CUSTOMER_ORDER_ITEM_FIELDS);
  const backordered = derivedBackordered(opts.backorderVisibility ?? "hide", line);
  if (backordered !== undefined) out.backordered = backordered;
  if ("product" in line) out.product = shape(line.product, customerProduct);
  if ("components" in line) out.components = shape(line.components, customerComponent);
  return out;
}

function customerInvoiceItem(line: Row): Row {
  const out = pick(line, CUSTOMER_INVOICE_ITEM_FIELDS);
  if ("product" in line) out.product = shape(line.product, customerProduct);
  if ("components" in line) out.components = shape(line.components, customerComponent);
  // SA-827: the pieces view's "{category} tax" row names the category: the NAME only (no id, no tax type)
  if ("trackedCategory" in line)
    out.trackedCategory = shape(line.trackedCategory, customerCategory);
  return out;
}

/**
 * W-1903 R7: the derived flag a loader stamps on a payment row linked to its own fee invoice (`withNsfFeeVisible`, in
 * invoices/nsf-fee-invoice.ts): the fee note shows only while that invoice is billed. A linked row without it reads as hidden.
 */
export const NSF_FEE_VISIBLE_KEY = "nsfFeeVisible";

function customerPayment(payment: Row): Row {
  const out = pick(payment, CUSTOMER_PAYMENT_FIELDS);
  if ("nsfFeeAmount" in out && payment.nsfFeeInvoiceId && payment[NSF_FEE_VISIBLE_KEY] !== true)
    out.nsfFeeAmount = null; // the fee went to its own invoice and that one is void, a draft or gone: never shown as owed
  if ("creditNote" in payment) {
    out.creditNote = shape(payment.creditNote, (c) => pick(c, CUSTOMER_CREDIT_NOTE_FIELDS));
  }
  return out;
}

/**
 * W-1469 H-3p (owner, Q4b: "Hide voids from customers"): a payment row a customer may see. The portal shows received
 * payments (PAID) and bounced checks (stored VOID with checkStatus BOUNCED) only; a staff void, an unconfirmed (DRAFT) and
 * a pending (PENDING) row are staff-only. `CUSTOMER_VISIBLE_PAYMENT_WHERE` is the same rule for a Prisma read.
 */
export function isCustomerVisiblePayment(p: { status?: unknown; checkStatus?: unknown }): boolean {
  return (
    p.status === CONFIRMED_PAYMENT_STATUS || (p.status === "VOID" && p.checkStatus === "BOUNCED")
  );
}
export const CUSTOMER_VISIBLE_PAYMENT_WHERE = {
  OR: [{ status: "PAID" as const }, { status: "VOID" as const, checkStatus: "BOUNCED" as const }],
};

/**
 * A customer-facing copy of an invoice: the allowlisted scalars, its lines and its payments, each
 * projected the same way. Payment rows follow `isCustomerVisiblePayment` (H-3p). `confirmedPaymentsOnly` keeps
 * only PAID payment rows (the customer's invoice LIST shows money received, never an unconfirmed or VOID row).
 */
export function pickCustomerInvoiceFields<T>(
  invoice: T,
  opts: { confirmedPaymentsOnly?: boolean } = {},
): T {
  if (!isRow(invoice)) return invoice;
  const out = pick(invoice, CUSTOMER_INVOICE_FIELDS);
  if ("customer" in invoice) {
    out.customer = shape(invoice.customer, (c) => pick(c, ["id", "businessName"]));
  }
  if ("items" in invoice) out.items = shape(invoice.items, customerInvoiceItem);
  // Row 398: the header `taxAmount` holds the regular tax PLUS the levy (deposit, excise). The buyer sees them apart, as
  // on the PDF: the regular tax and one named charge per category, derived from the RAW lines here (the projected line
  // carries neither the category row nor the snapshot type). The stored header is left as it is.
  if (Array.isArray(invoice.chargeLines) && typeof invoice.regularTaxAmount === "number") {
    // already projected (the service and the controller may both apply this): the stripped lines carry no category,
    // so recomputing would rename the charges. Carry the first pass through.
    out.regularTaxAmount = invoice.regularTaxAmount;
    out.chargeLines = invoice.chargeLines;
  } else if ("items" in invoice && Array.isArray(invoice.items) && "taxAmount" in invoice) {
    const split = invoiceTaxSplit(invoice.taxAmount, invoice.items as BilledChargeItem[]);
    out.regularTaxAmount = split.tax;
    // the key is opaque: the buyer's line carries no category id (trackedCategoryId is off the allowlist on purpose)
    out.chargeLines = split.charges.map((c, i) => ({ ...c, key: String(i) }));
  }
  if ("payments" in invoice) {
    const payments = !Array.isArray(invoice.payments)
      ? invoice.payments
      : opts.confirmedPaymentsOnly
        ? invoice.payments.filter((p) => isRow(p) && p.status === CONFIRMED_PAYMENT_STATUS)
        : invoice.payments.filter((p) => !isRow(p) || isCustomerVisiblePayment(p));
    out.payments = shape(payments, customerPayment);
  }
  return out as T;
}

/**
 * A page of invoices for a caller: a CUSTOMER gets the allowlist of each, with confirmed (PAID)
 * payment rows only (the money is derived from the payments BEFORE this runs); staff get `rows`
 * itself.
 */
export function customerInvoiceList<T>(rows: T[], isCustomer: boolean): T[] {
  return isCustomer
    ? rows.map((inv) => pickCustomerInvoiceFields(inv, { confirmedPaymentsOnly: true }))
    : rows;
}

/**
 * What a CUSTOMER / buyer response carries for an order, in the one right order: an upsell line's
 * base price is redacted first (in place, on the freshly read row — `redactUpsellForCustomer`),
 * then the allowlist projects a copy. Use this at every customer-reachable order route.
 */
export function toCustomerOrder<T>(order: T, opts: CustomerOrderOptions = {}): T {
  return pickCustomerOrderFields(redactUpsellForCustomer(order), opts);
}

const CUSTOMER_ROLE = "CUSTOMER";
type Caller = { role?: string } | null | undefined;

/** `toCustomerOrder` for a CUSTOMER caller; anyone else gets the order as read. */
export function orderFor<T>(user: Caller, order: T, opts: CustomerOrderOptions = {}): T {
  return user?.role === CUSTOMER_ROLE ? toCustomerOrder(order, opts) : order;
}

/** `orderFor` over a page of orders. */
export function ordersFor<T>(user: Caller, rows: T[], opts: CustomerOrderOptions = {}): T[] {
  return user?.role === CUSTOMER_ROLE ? rows.map((r) => toCustomerOrder(r, opts)) : rows;
}

/**
 * The invoice detail for a CUSTOMER caller (the allowlist, DRAFT invoices already 404ed by the caller:
 * a DRAFT is the seller's unissued working copy); anyone else gets the detail as read.
 */
export function invoiceDetailFor<T>(user: Caller, detail: T): T {
  return user?.role === CUSTOMER_ROLE ? pickCustomerInvoiceFields(detail) : detail;
}

/**
 * A customer-facing copy of an order: the allowlisted scalars, its lines, its change requests, its
 * run's status and its invoice stubs. The order's own invoice list (when present) loses its DRAFT
 * invoices (the seller's unissued working copies).
 */
export function pickCustomerOrderFields<T>(order: T, opts: CustomerOrderOptions = {}): T {
  if (!isRow(order)) return order;
  const out = pick(order, CUSTOMER_ORDER_FIELDS);
  if ("notes" in out) out.notes = notesWithoutStatusLines(out.notes); // W-3206
  if ("customer" in order) {
    out.customer = shape(order.customer, (c) => pick(c, ["id", "businessName"]));
  }
  if ("lineItems" in order) {
    out.lineItems = shape(order.lineItems, (line) => customerOrderItem(line, opts));
  }
  if ("changeRequests" in order) {
    out.changeRequests = shape(order.changeRequests, (c) =>
      pick(c, CUSTOMER_CHANGE_REQUEST_FIELDS),
    );
  }
  if ("_count" in order) {
    // The orders-list "pending change requests" badge count (a number, never a row).
    out._count = shape(order._count, (c) => pick(c, ["changeRequests"]));
  }
  if ("routeRun" in order) {
    out.routeRun = shape(order.routeRun, (r) => pick(r, ["status", "startedAt"]));
  }
  if ("invoices" in order && Array.isArray(order.invoices)) {
    out.invoices = order.invoices
      .filter((inv) => !(isRow(inv) && inv.status === DRAFT_INVOICE_STATUS))
      .map((inv) => (isRow(inv) ? pick(inv, CUSTOMER_ORDER_INVOICE_FIELDS) : inv));
  }
  return out as T;
}
