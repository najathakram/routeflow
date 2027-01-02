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
  /** W-3599: the admin's switch "Can change any invoice". */
  mayEdit: boolean;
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

const address = only("id label line1 line2 city state zip isDefault addressType");
const ADDRESSES = { billTo: address, shipTo: address };
export const savedAddresses = only("id", ADDRESSES);

export const invoice = only(
  `id invoiceNumber status issueDate dueDate createdAt updatedAt sentAt viewedAt customerId orderId subtotal taxAmount
  discount discountTaxBase shippingFee total notes terms paymentTermsLabel referenceNumber subject lineGrouping
  issueSaleOffered deliverLater pendingMirror sendLocked orderRevisionNumber leftAsDraft pdfVariant hideOriginalPrice
  hidePerPiece showCategorySummary editAction linesEditableBeforeDelivery isOverdue emailed`,
  {
    ...ADDRESSES,
    customer: only(CUSTOMER, { addresses: address }),
    order: only("orderNumber status"),
    sendState: only("state lastSentAt lastSentTo"),
    items: only(
      `categoryTaxRate categoryPriceIncludesTax
      id productId description lineCode qty boxes pieces unitsPerBox unitLabel baseLabel packLabel unitPrice originalPrice
      priceType discount lineDiscount taxRate subtotal promoFreeUnits notes position productCategoryLabel categoryTaxAmount
      categoryTaxType trackedCategoryId displayUnit perBaseUnit orderItemId systemKind`,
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
  addresses: address,
  tagAssignments: only("", { tag: only("id name color") }),
});
export const createdCustomer = only("", { customer });
export const customerPrice = only("id productId pricingTier orderUnitRef invoiceUnitRef", {
  product: only(`${PRODUCT} pricePerUnit priceTier2 priceTier3 priceTier4 priceTier5`),
});
const soldAt = only("date unitPrice unitLabel unitsPerBox salePack");
/** W-3924: per product the newest sale in each unit and pack; no older price, no low or high. */
export const priceSummary: Answer = (row) =>
  Object.fromEntries(
    Object.entries(row as Record<string, { last3: Row[] }>).map(([id, { last3 }]) => {
      const same = (a: Row) => (b: Row) => a.unitLabel === b.unitLabel && a.salePack === b.salePack;
      return [id, { last3: last3.filter((r) => last3.find(same(r)) === r).map(soldAt) }];
    }),
  );
export const sentEmail = only("success sentTo alreadyEmailed copiedTo warning");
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
/** W-3599: what the edit page reads beside the open fields, with the switch only. */
const editFields = only("issuedEditOn creditedLineIds discountEnds feeForPaymentId", {
  editBlocked: only("reason orderId orderNumber draft"),
  movedPrices: only("id was reason price back left unread"), // W-3621
});
const withReasons = (out: Row, row: Row): Row => {
  const reasons = only("", { items: only("id overrideReason packAtNewPrice") })(row).items as
    Row[] | undefined;
  const items = out.items as Row[] | undefined;
  return items ? { ...out, items: items.map((line, i) => ({ ...line, ...reasons![i] })) } : out;
};
export const invoiceDetail: Answer = (row, who) => {
  const payment = only("id paidAt method amount status reference checkNumber");
  const payments = (p: Row) => ({ ...payment(p), mine: p.recordedById === who.sub });
  const out = {
    ...withFigures(row, who),
    ...(who.access === "INVOICES_AND_PAYMENTS" ? only("", { payments })(row) : {}),
    addressesEditable: who.editable || who.mayEdit,
    editableByMe: who.editable || (who.mayEdit && row.status === "DRAFT"),
  };
  return who.mayEdit ? { ...withReasons(out, row), ...editFields(row) } : out;
};
/** The save's `notice` names a line it couldn't take off and quotes the reason, which can hold an amount: fixed words. */
const stayed = (row: Row) =>
  row.notice
    ? { notice: "A line can't be taken off here, so it stayed on the invoice. Ask your admin." }
    : {};
/** That credit moved, on any of these, not how much: Undo can't give it back. */
const creditMoved = (rows: Row[]) =>
  rows.some((r) => r.creditCreated || r.creditReturned || r.creditUsed || r.memoUsed)
    ? { creditMoved: true }
    : {};
const goodsInvoice = only("", { goodsInvoice: only("id invoiceNumber total") }); // W-3415
/** A save's answer. With the switch also each line's reason, which Undo puts back, and if credit moved on any invoice of the sale. */
export const savedInvoice: Answer = (row, who) =>
  who.mayEdit
    ? {
        ...withReasons(invoice(row), row),
        ...stayed(row),
        ...goodsInvoice(row),
        ...creditMoved((row.invoicesRestated ?? []) as Row[]),
      }
    : invoice(row);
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

const FIGURES = `route wouldRefuse statusAfter totalAfter subtotalAfter taxAfter taxDifference balanceAfter creditCreated
  creditInAll reason`;
/** Which rule or payment holds a refused change: words and a yes/no, never an amount. */
const HOLD = "heldBy by uncited";
const saleFigures = only(
  `${FIGURES} ${HOLD} delivered billed lineId productName retryable orderBackToPending`,
  { stock: only("productId pieces") },
);
const saleAnswer = (row: Row): Row => ({
  ...saleFigures(row),
  ...stayed(row),
  ...creditMoved([row]),
});
/**
 * W-3599: "What changes" of this one invoice. The customer's credit, credit limit and credit memos are not in it, nor
 * `excess`: the page says one sentence without it.
 */
export const editPreview = only(
  `${FIGURES} orderId periodKey stockOwner statusBefore totalBefore taxBefore paid`,
  {
    refusal: only("reason"),
    goodsInvoice: only("total owed"),
    resyncs: only("commission ledger"),
    stockEffect: only("productId description qtyBefore qtyAfter change applied"),
    reductionLines: only("sourceLineId productId description qty boxes pieces unitsPerBox"),
    saleEdit: only("", {
      shippedCuts: only("orderItemId description delivered qtyBefore qtyAfter countFromInvoice"),
      byAnswer: only("", { KEPT: saleAnswer, CAME_BACK: saleAnswer }),
    }),
  },
);

/** What a page reads of a refusal: the words, and which sale, invoice or order was saved before it (ids and numbers). */
const refusal = only("statusCode error code message orderId invoiceId missing", {
  saved: only("orderId orderNumber status"),
  recorded: only("orderId orderNumber"),
  invoices: only("id number"),
});
/** Of a refused edit also its reason and this invoice's own figures, never a sentence that may hold an amount. */
const editRefusal = only(
  `reason draft storedTotal newTotal difference storedTax newTax cause paid periodKey lineId productName
  delivered billed ${HOLD}`,
);
/** Refusals of the gate itself and an old copy keep their words. */
const KEEPS_WORDS: unknown[] = [
  API_ERROR_CODES.INVOICE_STALE,
  API_ERROR_CODES.ACCESS_NOT_INCLUDED,
  API_ERROR_CODES.ACCESS_FIELD_NOT_INCLUDED,
];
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
  /** W-3599: a save by the switch, of an invoice that isn't this person's own draft. */
  bySwitch = false,
): unknown {
  const body = err instanceof HttpException ? err.getResponse() : null;
  if (!isRow(body)) return err;
  // A 403 that names no reason comes from a rule on staff rights: with the code his page switches at once.
  if (err instanceof ForbiddenException && !body.code) return fieldNotIncluded();
  const kept = refusal(body);
  if (bySwitch && !KEEPS_WORDS.includes(body.code))
    Object.assign(kept, editRefusal(body), {
      message: "This change can't be saved. Ask your admin.",
    });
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
