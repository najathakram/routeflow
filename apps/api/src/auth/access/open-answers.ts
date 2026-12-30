import { ForbiddenException, HttpException } from "@nestjs/common";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { isRow, pick, shape, type Row } from "../../common/staff-only-fields";
import { deriveInvoiceDetailFields } from "../../invoices/invoice-detail-read";
import { buildCreditRefusal, type CreditRefusedAction } from "../../orders/credit-sites";
import type { AccessLimit } from "./invoices-only";

/**
 * W-3531: what a person with a ready-made access gets back. Allowed fields only, at every level (the pattern of
 * common/staff-only-fields.ts), so a new column stays out until someone lists it. Paid and owed figures are added for
 * "Invoices and payments" alone, and only of the one invoice; a balance, credit or sum over invoices for nobody.
 */
export interface Viewer {
  sub: string;
  access: AccessLimit;
  /** The invoice asked for is a draft this person saved and may still change. */
  editable: boolean;
}
export type Answer = (out: Row, who: Viewer) => Row;

/** The listed keys, then each relation the row carries through its own list. */
const only = (list: string, inner: Record<string, (row: Row) => Row> = {}) => {
  const keys = list.trim().split(/\s+/);
  return (row: Row): Row => {
    const out = pick(row, keys);
    for (const [key, fn] of Object.entries(inner)) if (key in row) out[key] = shape(row[key], fn);
    return out;
  };
};

const PRODUCT = "id name sku unit unitsPerBox";
const CUSTOMER = `id businessName displayName contactName salutation firstName lastName customerType phone mobile email
  fulfillPath isTaxExempt invoiceUnitDefault pricingTier defaultPaymentTerms isWalkIn createdAt updatedAt`;

export const invoice = only(
  `id invoiceNumber status issueDate dueDate createdAt updatedAt sentAt viewedAt customerId orderId subtotal taxAmount
  discount discountTaxBase shippingFee total notes terms paymentTermsLabel referenceNumber subject lineGrouping
  issueSaleOffered deliverLater pendingMirror sendLocked orderRevisionNumber leftAsDraft pdfVariant hideOriginalPrice
  hidePerPiece showCategorySummary editAction linesEditableBeforeDelivery isOverdue emailed`,
  {
    customer: only(CUSTOMER),
    order: only("orderNumber status"),
    sendState: only("state lastSentAt lastSentTo"),
    items: only(
      `id productId description lineCode qty boxes pieces unitsPerBox unitLabel baseLabel packLabel unitPrice originalPrice
      priceType discount taxRate subtotal promoFreeUnits notes position productCategoryLabel categoryTaxAmount
      categoryTaxType displayUnit perBaseUnit orderItemId systemKind`,
      {
        product: only(PRODUCT),
        trackedCategory: only("id name taxType invoiceTreatment"),
        components: only(
          "id componentProductId name qty unitSku unitBarcode displayUnitPrice4 position",
        ),
      },
    ),
  },
);
export const sold = only("id", { sold: only("name headline") }); // W-3656: names and counts
export const customer = only(CUSTOMER, {
  user: only("status"),
  addresses: only("id label line1 line2 city state zip isDefault addressType"),
  tagAssignments: only("", { tag: only("id name color") }),
});
export const createdCustomer = only("", { customer });
export const customerPrice = only("id productId pricingTier orderUnitRef invoiceUnitRef", {
  product: only(`${PRODUCT} pricePerUnit priceTier2 priceTier3 priceTier4 priceTier5`),
});
export const sentEmail = only("success sentTo copiedTo warning");
export const settings =
  only(`businessName phone street city state zip taxRate logoUrl receiptFooter hideOriginalPrice
  productTotalsPlaces invoiceNotes invoiceTerms timezone navLayout listColumns listDefaultPageSize listKitRollout
  invoiceStartMode invoiceLed`);
export const invoiceSettings = only(
  `defaultTerms hideOriginalPrice hideBarcodes hidePerPiece hideSectionSubtotals
  showCategorySummary showCategorySections hideDueTerms footerText productTotalsPlaces`,
  { productLines: only("name products") },
);

const page =
  (fn: Answer): Answer =>
  (out, who) =>
    only("", { meta: only("total page limit totalPages"), data: (row) => fn(row, who) })(out);

/** What was paid on this invoice and what is left; a writer's answer has the payments but not the two figures. */
const withFigures: Answer = (row, who) => {
  if (who.access !== "INVOICES_AND_PAYMENTS") return invoice(row);
  const from = row.balanceDue === undefined && row.payments ? deriveInvoiceDetailFields(row) : row;
  return { ...invoice(row), ...pick(from as Row, ["paidAmount", "balanceDue"]) };
};
export const invoicePage = page(withFigures);
export const customerPage = page(customer);
export const invoiceDetail: Answer = (row, who) => {
  const payment = only("id paidAt method amount status reference checkNumber");
  const payments = (p: Row) => ({ ...payment(p), mine: p.recordedById === who.sub });
  return {
    ...withFigures(row, who),
    ...(who.access === "INVOICES_AND_PAYMENTS" ? only("", { payments })(row) : {}),
    editableByMe: who.editable,
  };
};
export const recordedPayment: Answer = (row, who) => ({
  ...withFigures(row, who),
  ...pick(row, ["createdPaymentId"]),
});
export const paymentKey = only("state scope replayed createdPaymentId excess", {
  payments: only("id amount"),
});
export const recordedWithCredit: Answer = (out) => ({
  ...paymentKey(out),
  createdPaymentId: (out.payments as Row[] | undefined)?.[0]?.id,
});

/** What a page reads of a refusal: the words, and which sale, invoice or order was saved before it (ids and numbers). */
const refusal = only("statusCode error code message orderId invoiceId missing", {
  saved: only("orderId orderNumber status"),
  recorded: only("orderId orderNumber"),
  invoices: only("id number"),
});
export const fieldNotIncluded = () =>
  new ForbiddenException({
    statusCode: 403,
    code: API_ERROR_CODES.ACCESS_FIELD_NOT_INCLUDED,
    message: "Your access doesn't include this change. Ask your account admin to make it.",
  });
/** A refusal keeps its status; over the credit limit it loses the figures, on a restricted product the way around it. */
export function plainError(
  err: unknown,
  action: CreditRefusedAction,
  access: AccessLimit,
): unknown {
  const body = err instanceof HttpException ? err.getResponse() : null;
  if (!isRow(body)) return err;
  // A 403 that names no reason comes from a rule on staff rights: with the code his page switches at once.
  if (err instanceof ForbiddenException && !body.code) return fieldNotIncluded();
  const kept = refusal(body);
  if (body.code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED)
    Object.assign(kept, buildCreditRefusal({ action, limit: 0, exposure: 0 }, false).getResponse());
  if (
    body.code === API_ERROR_CODES.RESTRICTION_WARNING ||
    body.code === API_ERROR_CODES.SELLING_RESTRICTED
  )
    Object.assign(kept, restrictedProducts((body.lines ?? body.blockedLines ?? []) as Row[]));
  if (body.code === API_ERROR_CODES.DUPLICATE_PAYMENT_REF && access === "INVOICES_AND_PAYMENTS")
    kept.existingPayment = shape(body.existingPayment, only("paidAt amount invoiceNumber"));
  return new HttpException(kept, (err as HttpException).getStatus());
}
/** Selling a restricted product anyway is the admin's, so the sentence names it and doesn't ask for a reason. */
const restrictedProducts = (lines: Row[]) => {
  const names = [...new Set(lines.map((l) => `"${String(l.displayName ?? l.productName)}"`))];
  const [are, them] = names.length === 1 ? ["is", "it"] : ["are", "them"];
  return {
    code: API_ERROR_CODES.ACCESS_PRODUCT_RESTRICTED,
    message: `${names.join(", ")} ${are} restricted for this customer. Ask your admin to add ${them} to the invoice.`,
  };
};
