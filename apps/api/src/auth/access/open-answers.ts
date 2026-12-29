import { HttpException } from "@nestjs/common";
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
  issueSaleOffered pendingMirror sendLocked orderRevisionNumber leftAsDraft pdfVariant hideOriginalPrice hidePerPiece
  showCategorySummary editAction linesEditableBeforeDelivery`,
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
export const invoiceSettings =
  only(`defaultTerms hideOriginalPrice hideBarcodes hidePerPiece hideSectionSubtotals
  showCategorySummary showCategorySections hideDueTerms footerText productTotalsPlaces`);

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

/** A refusal keeps its status, code and sentence and loses every other field; over the credit limit, the figures too. */
export function plainError(err: unknown, action: CreditRefusedAction): unknown {
  const body = err instanceof HttpException ? err.getResponse() : null;
  if (!isRow(body)) return err;
  if (body.code === API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED)
    return buildCreditRefusal({ action, limit: 0, exposure: 0 }, false);
  const kept = pick(body, ["statusCode", "error", "code", "message"]);
  return new HttpException(kept, (err as HttpException).getStatus());
}
