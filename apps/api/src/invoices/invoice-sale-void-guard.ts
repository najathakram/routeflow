import { ConflictException } from "@nestjs/common";
import { InvoiceStatus, OrderStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { confirmInvoiceLed } from "../orders/delivered-line-facts";
import { externalPaidOn, voidRefusal } from "./invoice-send-guard";

/** A draft was never issued and a void one is already voided: both keep today's answer. */
const NO_GOODS: InvoiceStatus[] = [InvoiceStatus.DRAFT, InvoiceStatus.VOID];

/**
 * W-2620: `voidInvoice`'s refusals on the LOCKED row, before any write. An invoice-led business's delivered sale is voided
 * by Void sale, which asks what came back; the plain void would leave the goods off the shelf. Then the money refusal
 * (returned as words). The switch is read from the database, and only for the invoice of a delivered order.
 */
export async function lockedVoidRefusal(
  db: any,
  inv: { orderId?: string | null; tenantId: string | null },
  locked: { status: InvoiceStatus; payments?: Parameters<typeof externalPaidOn>[0] },
): Promise<string | null> {
  if (inv.orderId && inv.tenantId && !NO_GOODS.includes(locked.status)) {
    const order = await db.order.findUnique({
      where: { id: inv.orderId },
      select: { status: true },
    });
    if (order?.status === OrderStatus.DELIVERED && (await confirmInvoiceLed(db, inv.tenantId)))
      throw new ConflictException({
        code: API_ERROR_CODES.INVOICE_VOID_DELIVERED_SALE,
        message: "This sale was delivered. Use Void sale, so RouteFlow can ask what came back.",
      });
  }
  return voidRefusal(externalPaidOn(locked.payments ?? []));
}
