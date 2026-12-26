import { invoiceTaxSplit, isPaidAtSale, perBaseUnitPrice } from "@routeflow/pricing";
import { formatDate } from "../messaging/messaging.helpers";
import { computeDepositFields } from "./deposit-fields";
import { confirmedBalance } from "./invoice-balance-classify";
import { invoiceLinesInOrder } from "./invoice-line-position";
import { withFamilyNames } from "./invoice-line-name";
import { invoiceItemQtyFields } from "./invoice-pdf-item";
import { CREDIT_NOTE_METHOD, splitConfirmed } from "./payment-predicates";
import type { InvoiceEmailAttachment } from "./invoice-attachment";
import { accountBlockRows, type InvoiceAccountBalance } from "../customers/invoice-account-balance";

/**
 * The email body's inputs for `InvoicesService.deliverEmail`, moved out of the service verbatim (the service is on the
 * size ratchet; #2088). Pure: it reads the loaded invoice and what the caller resolved (recipient, PDF link /
 * attachment, the tenant's hide-original-price setting).
 *
 * F03/R8/T-B102: CONFIRMED (PAID) basis - mirrors the PDF and the invoice detail's own paidAmount/balanceDue math. A
 * DRAFT (unconfirmed) payment must not inflate what the email tells the customer they've already paid. B421:
 * totalPaid is cash-only - a CREDIT_NOTE or ADVANCE application must never render as "Amount Paid"; balanceDue stays on
 * the full confirmed total. F03/R9: the item table honours the hide-original-price preference like the PDF does.
 */
/**
 * The ONE paid basis of every invoice email (W-680, SA-848 LOW 2): the invoice email and the reminder both read this.
 * F03/R8/T-B102: CONFIRMED (PAID) rows only, so a DRAFT payment never inflates what the customer is told they paid and a
 * reminder demands the true outstanding balance. B421: `totalPaid` is cash only; a CREDIT_NOTE or ADVANCE application never
 * reads as "Amount Paid", and the credit notes that were applied are listed once each.
 */
export function emailPaidBasis(inv: { total: unknown; payments?: any[] | null }) {
  const { cash: totalPaid, creditApplied, advanceApplied } = splitConfirmed(inv.payments);
  const balanceDue = confirmedBalance(inv.total as never, inv.payments as never);
  const creditNoteNumbers: string[] = Array.from(
    new Set<string>(
      (inv.payments ?? [])
        .filter((p: any) => p.method === CREDIT_NOTE_METHOD)
        .map((p: any) => p.creditNote?.creditNoteNumber)
        .filter((n: unknown): n is string => !!n),
    ),
  );
  return { totalPaid, creditApplied, advanceApplied, creditNoteNumbers, balanceDue };
}

/**
 * W-3270: the lines between the products and the balance, from the stored figures and in the words of the PDF's totals
 * box. A zero line is left out, and with none the payload carries no key.
 */
function emailChargeRows(inv: any) {
  const split = invoiceTaxSplit(inv.taxAmount, invoiceLinesInOrder<any>(inv.items ?? []));
  const chargeRows = [
    { label: "Tax", amount: split.tax },
    ...split.charges.map(({ label, amount }) => ({ label, amount })),
    { label: "Discount", amount: -Number(inv.discount ?? 0) },
    { label: "Shipping", amount: Number(inv.shippingFee ?? 0) },
  ].filter((r) => r.amount); // drops 0 and -0
  return chargeRows.length > 0 ? { chargeRows } : {};
}

/** SA-1029: the per-piece price beside a pack line (display only); the unit word is the frozen label, else the live product's. */
function itemPerBaseUnit(it: any) {
  return perBaseUnitPrice(
    { ...it, unitPrice: it.unitPrice != null ? Number(it.unitPrice) : null },
    it.baseLabel ?? it.product?.baseUnitLabel,
  );
}

/** W-1485 PR-2c: what the email needs to print category sections (a null/blank stored subtotal stays null, never 0). */
function emailGroupingFields(inv: any) {
  const raw = inv.subtotal;
  const stored = raw == null || String(raw).trim() === "" ? null : Number(raw);
  return {
    sectionGrouping: (inv.lineGrouping ?? null) as string | null,
    storedSubtotal: stored != null && Number.isFinite(stored) ? stored : null,
  };
}

export function buildInvoiceEmailPayload(
  inv: any,
  ctx: {
    recipientEmail: string;
    pdfUrl: string | undefined;
    attachment: InvoiceEmailAttachment | undefined;
    hideOriginalPrice: boolean;
    hidePerPiece?: boolean;
    hideAmountPaid?: boolean; // R6a: the invoice email only; the reminder keeps both lines
    hideBalanceDue?: boolean;
    /** W-1486: the tenant's footer text (plain), printed at the end of the invoice email. */
    footerText?: string;
    hideDueTerms?: boolean; // W-1486: the PDF's hideDueTerms; the two rows only
    /** W-1485: the PDF's hideSectionSubtotals, so the body never prints subtotals the attached PDF hides. */
    hideSectionSubtotals?: boolean;
    /** W-1367 PR-3: the tenant's showCategorySummary (off by default); the body prints the summary only when on. */
    showCategorySummary?: boolean;
    /** SA-1197 C4: the send's one account read (the same object the PDF got); absent = nothing to print. */
    account?: InvoiceAccountBalance;
  },
) {
  const { totalPaid, creditApplied, advanceApplied, creditNoteNumbers, balanceDue } =
    emailPaidBasis(inv);
  const accountRows = ctx.account
    ? accountBlockRows(ctx.account, { hideBalanceDue: !!ctx.hideBalanceDue })
    : [];
  return {
    to: ctx.recipientEmail,
    customerName: inv.customer?.businessName ?? "Customer",
    invoiceNumber: inv.invoiceNumber,
    invoiceId: inv.id,
    issueDate: formatDate(inv.issueDate),
    dueDate: formatDate(inv.dueDate),
    paymentTermsLabel: inv.paymentTermsLabel ?? undefined,
    total: Number(inv.total),
    totalPaid,
    creditApplied,
    advanceApplied,
    creditNoteNumbers,
    balanceDue,
    items: withFamilyNames(invoiceLinesInOrder(inv.items as any[])).map((it: any) => ({
      description: it.description,
      qty: Number(it.qty),
      unitPrice: Number(it.unitPrice),
      subtotal: Number(it.subtotal),
      msrp: it.msrp != null ? Number(it.msrp) : null,
      // F03/R9: without these, buildInvoiceEmail's strike/"N free" note and a BOGO line's reduced subtotal read as a pricing error.
      originalPrice: it.originalPrice != null ? Number(it.originalPrice) : null,
      priceType: it.priceType ?? null,
      promoFreeUnits: it.promoFreeUnits != null ? Number(it.promoFreeUnits) : null,
      ...invoiceItemQtyFields(it),
      perBaseUnit: itemPerBaseUnit(it),
      productCategoryLabel: it.productCategoryLabel ?? null,
    })),
    ...emailGroupingFields(inv),
    ...emailChargeRows(inv),
    pdfUrl: ctx.pdfUrl,
    attachment: ctx.attachment,
    isReminder: false,
    hideTerms: isPaidAtSale(inv),
    hideOriginalPrice: ctx.hideOriginalPrice,
    hidePerPiece: !!ctx.hidePerPiece,
    hideSectionSubtotals: !!ctx.hideSectionSubtotals,
    showCategorySummary: !!ctx.showCategorySummary,
    hideAmountPaid: !!ctx.hideAmountPaid,
    hideBalanceDue: !!ctx.hideBalanceDue,
    footerText: ctx.footerText ?? "",
    hideDueTerms: !!ctx.hideDueTerms,
    // Deposit schedule (display-only): derive with the same read-time math the detail endpoint uses; null when the
    // invoice carries no deposit.
    depositAmount: computeDepositFields(inv, 0, new Date().toISOString().slice(0, 10))
      .depositAmount,
    depositDueDate: inv.depositDueDate ? formatDate(inv.depositDueDate) : null,
    ...(accountRows.length > 0 ? { accountRows } : {}), // SA-1197 T18: absent when nothing prints
  };
}

/** The delivery inputs `buildReminderEmailPayload` takes; the paid basis is derived from the invoice (`emailPaidBasis`). */
export interface EmailPayloadParts {
  recipientEmail: string;
  pdfUrl: string | undefined;
  attachment: InvoiceEmailAttachment | undefined;
  hideOriginalPrice: boolean;
  hidePerPiece?: boolean;
  hideSectionSubtotals?: boolean;
  showCategorySummary?: boolean;
}

/** `InvoicesService.sendReminder`'s payload (the same item table, without the sendEmail-only terms / deposit fields). */
export function buildReminderEmailPayload(inv: any, x: EmailPayloadParts) {
  const {
    recipientEmail,
    pdfUrl,
    attachment,
    hideOriginalPrice,
    hidePerPiece,
    hideSectionSubtotals,
    showCategorySummary,
  } = x;
  const { totalPaid, creditApplied, advanceApplied, creditNoteNumbers, balanceDue } =
    emailPaidBasis(inv);
  return {
    to: recipientEmail,
    customerName: inv.customer?.businessName ?? "Customer",
    invoiceNumber: inv.invoiceNumber,
    invoiceId: inv.id,
    issueDate: formatDate(inv.issueDate),
    dueDate: formatDate(inv.dueDate),
    paymentTermsLabel: inv.paymentTermsLabel ?? undefined,
    total: Number(inv.total),
    totalPaid,
    creditApplied,
    advanceApplied,
    creditNoteNumbers,
    balanceDue,
    items: withFamilyNames(invoiceLinesInOrder(inv.items as any[])).map((it: any) => ({
      description: it.description,
      qty: Number(it.qty),
      unitPrice: Number(it.unitPrice),
      subtotal: Number(it.subtotal),
      msrp: it.msrp != null ? Number(it.msrp) : null,
      // F03/R9: see sendEmail's matching comment — a reminder renders the same
      // item table, so it needs the same promo scalars.
      originalPrice: it.originalPrice != null ? Number(it.originalPrice) : null,
      priceType: it.priceType ?? null,
      promoFreeUnits: it.promoFreeUnits != null ? Number(it.promoFreeUnits) : null,
      ...invoiceItemQtyFields(it),
      perBaseUnit: itemPerBaseUnit(it),
      productCategoryLabel: it.productCategoryLabel ?? null,
    })),
    ...emailGroupingFields(inv),
    ...emailChargeRows(inv),
    pdfUrl,
    attachment,
    isReminder: true,
    hideOriginalPrice,
    hidePerPiece: !!hidePerPiece,
    hideSectionSubtotals: !!hideSectionSubtotals,
    showCategorySummary: !!showCategorySummary,
  };
}
