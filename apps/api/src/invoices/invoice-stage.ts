/**
 * The ONE server answer to "which stage does this invoice default to" (DRAFT proforma vs FINAL).
 * The PDF service renders with it and the invoice detail puts it on the wire as `pdfVariant`, so web
 * and mobile read it instead of keying on `order.status === "DELIVERED"` (neither client can see the
 * tenant's fulfilment mode).
 *
 * The invoice raised at SHIPMENT of a carrier order is already sendable and editable (it is not a
 * pending mirror, see pending-mirror.ts) and the order was settled at shipment (`shippedAt`), so it is
 * FINAL even though the order is not delivered. So is a pending mirror that was issued before (W-3620): it may go out
 * again at once, and what goes out is the invoice, not a proforma. Every other invoice keeps `deriveInvoiceVariant`.
 */
import { InvoiceStatus, type FulfillPath, type OrderStatus } from "@prisma/client";
import { settledAtShipment } from "../orders/order-status-invoicing";
import { deriveInvoiceVariant, type InvoicePdfVariant } from "./invoice-pdf-variant";
import { resolvePendingMirror } from "./pending-mirror";

/**
 * W-3620: this DRAFT was issued before and taken back (a customer move, Revert, Reopen), so the pre-delivery lock never
 * stops it from going out again. The row is written in the same transaction as the return to draft.
 */
export async function issuedBefore(db: any, invoiceId: string): Promise<boolean> {
  const back = await db.auditLog.findFirst({
    where: {
      entityType: "invoice",
      entityId: invoiceId,
      action: { in: ["invoice.reverted-to-draft", "invoice.reopened"] },
    },
    select: { id: true },
  });
  return back != null;
}

export async function resolveInvoiceVariant(
  featureConfig: Parameters<typeof settledAtShipment>[0],
  tenantId: string | null | undefined,
  inv: {
    id: string;
    orderId: string | null;
    status: InvoiceStatus;
    deliveryBatchId: string | null;
  },
  order:
    { status: OrderStatus; fulfillPath: FulfillPath; shippedAt?: Date | null } | null | undefined,
  /** The caller's tenant-scoped client. */
  db: any,
): Promise<InvoicePdfVariant> {
  if (
    order &&
    inv.orderId &&
    inv.status === InvoiceStatus.DRAFT &&
    inv.deliveryBatchId == null &&
    ((await resolvePendingMirror(featureConfig, tenantId, inv, order))
      ? await issuedBefore(db, inv.id)
      : await settledAtShipment(featureConfig, tenantId, order))
  ) {
    return "final";
  }
  return deriveInvoiceVariant({ status: inv.status, order });
}
