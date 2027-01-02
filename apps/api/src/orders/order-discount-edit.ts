import { BadRequestException, ConflictException } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertMoneyInvariantsOrThrow } from "../common/money-invariants.util";
import { liveInvoicesOfSale } from "../invoices/correction/sale-invoice-links";
import { isDiscountAlone } from "../invoices/order-edit-revert-set";
import type { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { LINE_DISCOUNT_INCLUDE, takenDiscount } from "./line-discounts";

const code = API_ERROR_CODES.ORDER_DISCOUNT_REFUSED;

/** W-3627: the discount staff typed on a saved order, under its lock, with its History row; undefined when it is the stored one. */
export async function discountSent(
  tx: any,
  orderId: string,
  dto: Partial<UpdateOrderItemsDto>,
  user: Partial<JwtPayload> | undefined,
  stored: { discountAmount?: unknown },
): Promise<number | undefined> {
  const [before, after] = [stored, dto].map((o) => roundMoney(Number(o.discountAmount ?? 0)));
  if (dto.discountAmount == null || after === before) return undefined;
  const alone = "Save the discount on its own, then the other changes to this order.";
  if (!isDiscountAlone(dto)) throw new BadRequestException({ code, message: alone });
  const live = (await liveInvoicesOfSale(tx, orderId)).map((i) => i.invoiceNumber ?? "a draft");
  if (live.length) {
    const on = new Intl.ListFormat("en").format(live);
    const message = `This order is billed on ${on}, so its discount can't change here.`;
    throw new ConflictException({ code, message });
  }
  const order = await tx.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { lineItems: { include: LINE_DISCOUNT_INCLUDE } },
  });
  // a line's own discount gives way to the order's (`refit`), so the goods count before it
  const goods = order.lineItems
    .filter((l: any) => l.status !== "CANCELLED")
    .reduce((sum: number, l: any) => sum + Number(l.subtotal) + takenDiscount(l), 0);
  assertMoneyInvariantsOrThrow({ subtotal: roundMoney(goods), discount: after, total: 0 });
  await tx.auditLog.create({
    data: {
      tenantId: order.tenantId,
      userId: user?.sub,
      impersonatedBy: user?.impersonatedBy ?? null,
      action: AUDIT_ACTIONS.ORDER_DISCOUNT_CHANGED,
      entityType: "Order",
      entityId: orderId,
      meta: { before, after },
    },
  });
  return after;
}
