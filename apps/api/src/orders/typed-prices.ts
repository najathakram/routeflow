import { Logger, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { priceEditAllowedFor } from "../auth/permissions/price-edit";
import type { PrismaService } from "../prisma/prisma.service";
import type { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { readEditedOrder } from "./order-edit-cancelled";

const logger = new Logger("TypedPrices");

/** W-3965: takes the flag off every line before the save reads it; the ids of the lines whose price somebody typed, moved or not. */
export function takeTypedPrices(items?: Array<{ id?: string; priceTyped?: boolean }>): string[] {
  const typed = (items ?? []).filter((i) => i.priceTyped && i.id).map((i) => i.id!);
  for (const i of items ?? []) delete i.priceTyped;
  return typed;
}

/**
 * The same for an order. Staff's line that says nothing else is no change: saved, it would turn a sent invoice back into a
 * draft. `alone`: nothing else is left to save.
 */
export function takeOrderTypedPrices(dto: UpdateOrderItemsDto, { role }: JwtPayload) {
  const ids = takeTypedPrices(dto.items);
  if (!ids.length || dto.replaceAll || role === "CUSTOMER" || role === "DRIVER")
    return { ids, alone: false };
  const says = ([k, v]: [string, unknown]) => v !== undefined && k !== "id" && v !== "UPDATE";
  dto.items = dto.items.filter((i) => !ids.includes(i.id!) || Object.entries(i).some(says));
  const other = dto.shippingFee ?? dto.appliedCreditNotes ?? dto.invoiceUpdate ?? dto.inlineReturn;
  return { ids, alone: !dto.items.length && other == null && dto.orderNotes === undefined };
}

export async function orderAsItIs(prisma: PrismaService, orderId: string) {
  const order = await readEditedOrder(prisma, orderId);
  if (!order) throw new NotFoundException("Order not found");
  return order;
}

/** After the save: these prices were chosen now, by somebody who may. It never fails a save that is already stored. */
export async function stampTypedPrices(
  prisma: PrismaService,
  user: JwtPayload,
  orderLines: Prisma.OrderItemWhereInput,
  invoiceLines?: Prisma.InvoiceItemWhereInput,
) {
  try {
    if (!(await priceEditAllowedFor(prisma, user, "typed price"))) return;
    const pricedAt = new Date();
    await prisma.forTenant().orderItem.updateMany({ where: orderLines, data: { pricedAt } });
    if (invoiceLines)
      await prisma.forTenant().invoiceItem.updateMany({ where: invoiceLines, data: { pricedAt } });
  } catch (e) {
    logger.error(`typed prices not recorded: ${(e as Error)?.message}`);
  }
}

/**
 * The same for an invoice: the order lines behind those lines, or a plain invoice's own, read before the save. A line that
 * stores another box than today's is left out: its price is for that box (W-1871).
 */
export async function typedOnInvoice(prisma: PrismaService, invoiceId: string, ids: string[]) {
  if (!ids.length) return null;
  const where = { invoiceId, id: { in: ids } };
  const include = { product: { select: { unitsPerBox: true } } };
  const held = await prisma.forTenant().invoiceItem.findMany({ where, include });
  const lines = held.filter((l) => [null, l.product?.unitsPerBox ?? 1].includes(l.unitsPerBox));
  const sold = lines.flatMap((l) => l.orderItemId ?? []);
  const plain = lines.flatMap((l) => (l.orderItemId ? [] : l.id));
  return [{ id: { in: sold } }, { id: { in: plain } }] as const;
}
