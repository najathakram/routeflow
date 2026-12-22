import { ConflictException } from "@nestjs/common";
import { InvoiceStatus, OrderStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { confirmInvoiceLed } from "../orders/delivered-line-facts";
import type * as TakeBack from "./correction/take-back-payments";
import type * as VoidSale from "./correction/void-sale";
import { externalPaidOn, voidRefusal } from "./invoice-send-guard";

/** A draft was never issued and a void one is already voided: both keep today's answer. */
const NO_GOODS: InvoiceStatus[] = [InvoiceStatus.DRAFT, InvoiceStatus.VOID];

/**
 * W-2620: `voidInvoice`'s refusals on the LOCKED row, before any write. The plain void of an invoice-led business's
 * delivered sale would leave the goods off the shelf, so it is closed where Void sale (which asks what came back) takes
 * the same invoice, and only there (ruling 2026-12-22 08:01Z: `voidSaleAccepts`, no second copy of its rules). Then the
 * money refusal (returned as words). The switch is read from the database, and only for the invoice of a delivered order.
 */
export async function lockedVoidRefusal(
  db: any,
  inv: { id: string; orderId?: string | null; tenantId: string | null },
  locked: { status: InvoiceStatus; payments?: Parameters<typeof externalPaidOn>[0] },
): Promise<string | null> {
  if (inv.orderId && inv.tenantId && !NO_GOODS.includes(locked.status)) {
    const order = await db.order.findUnique({
      where: { id: inv.orderId },
      select: { status: true },
    });
    if (order?.status === OrderStatus.DELIVERED && (await confirmInvoiceLed(db, inv.tenantId))) {
      // Loaded on use: void-sale imports InvoicesService, which imports this file through invoice-void-tx (a cycle).
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { voidSaleAccepts } = require("./correction/void-sale") as typeof VoidSale;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const money = require("./correction/take-back-payments") as typeof TakeBack;
      // Void sale is not offered after such a refund, so the plain void asks the same question itself.
      await money.assertNoCashRefundOfSale(db, inv.orderId);
      // The database just said the switch is on; Void sale's test is told so, not left to its cached read.
      const on = { getEffectiveMode: async () => "on" };
      const sale = { id: inv.id, orderId: inv.orderId, status: locked.status };
      if (await voidSaleAccepts(on, inv.tenantId, db, sale))
        throw new ConflictException({
          code: API_ERROR_CODES.INVOICE_VOID_DELIVERED_SALE,
          message: "This sale was delivered. Use Void sale, so RouteFlow can ask what came back.",
        });
    }
  }
  return voidRefusal(externalPaidOn(locked.payments ?? []));
}
