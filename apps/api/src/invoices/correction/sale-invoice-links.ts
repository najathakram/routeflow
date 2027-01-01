import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { shouldSkipInPlaceResync } from "../../orders/merge-idempotency";
import { loadResyncInputs } from "../resync-plan";

/** One live invoice of a sale, as the translator and its refusals read it. */
export interface SaleInvoiceLink {
  id: string;
  invoiceNumber: string | null;
  invoiceGroupId: string | null;
  status: string;
  /** IF-1S PR 8: a delivery batch's invoice is never part of an editable sibling group. */
  deliveryBatchId: string | null;
  /** IF-1S PR 8: a sibling's token, as this read saw it (checked again in the edit transaction). */
  updatedAt: Date;
  /** W-3150: what this invoice gives of the sale's discount, and its shipping. */
  subtotal?: unknown;
  discount?: unknown;
  shippingFee?: unknown;
}

/**
 * IF-1S PR 3 (decision 2026-12-01, "PR 3 — translator"): the ONE predicate for "the live invoices of this sale". Every
 * invoice that names the sale's hidden order and is not VOID is live: a SENT, PAID or WRITTEN_OFF document still bills
 * the goods. It is the same set the order edit restates in its transaction (`restateInvoices`, status not VOID), so the
 * translator and the engine can never disagree on how many invoices a sale has.
 *
 * The translator edits a sale when exactly one invoice answers, or (IF-1S PR 8) when every answer is one sibling group
 * (`isEditableSaleGroup`). A partial bill, a delivery batch or a remainder bill is refused with `INVOICE_SALE_HAS_SIBLINGS`.
 */
export function liveInvoicesOfSale(
  db: { invoice: { findMany(args: object): Promise<SaleInvoiceLink[]> } },
  orderId: string,
): Promise<SaleInvoiceLink[]> {
  return db.invoice.findMany({
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    select: {
      id: true,
      invoiceNumber: true,
      invoiceGroupId: true,
      status: true,
      deliveryBatchId: true,
      updatedAt: true,
      subtotal: true,
      discount: true,
      shippingFee: true,
    },
    orderBy: { id: "asc" },
  });
}

/** Is a line of this sale's invoices sold at a discount of its own? A sale's edit would drop it (W-3647). */
export async function hasLineDiscount(
  db: { invoiceItem: { findMany(args: object): Promise<unknown[]> } },
  orderId: string,
): Promise<boolean> {
  const invoice = { orderId, status: { not: InvoiceStatus.VOID } };
  const discounted = { where: { invoice, discount: { gt: 0 } }, select: { id: true }, take: 1 };
  return (await db.invoiceItem.findMany(discounted)).length > 0;
}

/** The sale's invoices bill every line of the order in full, each row linked: a restatement can stand in for them. */
export async function billsWholeOrder(db: any, orderId: string): Promise<boolean> {
  const plan = await loadResyncInputs(db, orderId);
  return !!plan && !shouldSkipInPlaceResync(plan.order.lineItems);
}

/** The 409 of a sale billed by more than one live invoice: the one-click route is the sale editor (`path`). */
export function saleHasSiblings(orderId: string): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.INVOICE_SALE_HAS_SIBLINGS,
    message:
      "This sale is billed on more than one invoice, so its lines are changed from the sale. Open the sale to change them.",
    orderId,
    path: `/orders/${orderId}`,
  });
}
