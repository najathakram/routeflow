import { Logger, NotFoundException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { priceEditAllowedFor } from "../auth/permissions/price-edit";
import { countedInPieces } from "../invoices/loose-line-pack";
import type { PrismaService } from "../prisma/prisma.service";
import type { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { readEditedOrder } from "./order-edit-cancelled";
import { pricedAtOf } from "./priced-at";

const logger = new Logger("TypedPrices");

type Typed = { id?: string; priceTyped?: boolean; productId?: string | null; unitPrice?: number };
/** W-3965: takes the flag off every line before the save reads it; the ids of the lines whose price somebody typed, moved or not. */
export function takeTypedPrices(items?: Typed[]): string[] {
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
  before: Array<{ id: string; line: object; undo: boolean; at?: Date }> = [],
) {
  try {
    if (!(await priceEditAllowedFor(prisma, user, "typed price"))) return;
    const pricedAt = new Date();
    const db = prisma.forTenant();
    // W-4009: counted in single pieces, a line stays so at the same price
    const where = { AND: [orderLines, { id: { notIn: await countedInPieces(db, orderLines) } }] };
    await db.orderItem.updateMany({ where, data: { pricedAt } });
    // and a box that a bill left on a bare count goes, as with another price
    const bare = { ...where, unitLabel: null, boxes: null, pieces: null };
    await db.orderItem.updateMany({ where: bare, data: { unitsPerBox: null } });
    if (invoiceLines) await db.invoiceItem.updateMany({ where: invoiceLines, data: { pricedAt } });
    for (const { id, line, undo, at } of before) {
      await db.invoiceItem.updateMany({ where: line, data: { pricedAt: at } });
      if (undo) await db.orderItem.updateMany({ where: { id }, data: { pricedAt: at } });
    }
  } catch (e) {
    logger.error(`typed prices not recorded: ${(e as Error)?.message}`);
  }
}

/**
 * The same for an invoice: the order lines behind those lines, or a plain invoice's own, read before the save. On a line that
 * stores another box than today's any price is for that box, as its page says: it keeps its time (W-4009).
 * `before`: the older time, kept on the sale's invoice line for Undo (false).
 */
export async function typedOnInvoice(prisma: PrismaService, invoiceId: string, items?: Typed[]) {
  if (!items?.length) return null;
  const where = { invoiceId, id: { in: items.flatMap((i) => i.id ?? []) } };
  const include = { product: { select: { unitsPerBox: true } }, orderItem: true };
  const held = (await prisma.forTenant().invoiceItem.findMany({ where, include })).filter((l) => {
    const now = items.find((i) => i.id === l.id)!;
    const oldBox = Number(l.unitsPerBox) > 1 && l.unitsPerBox !== (l.product?.unitsPerBox ?? 1);
    const moved = now.productId === l.productId && Number(now.unitPrice) !== Number(l.unitPrice);
    return now.priceTyped != null || (oldBox && moved);
  });
  const typed = takeTypedPrices(items);
  if (!held.length) return null;
  const before = held.flatMap(({ id, orderItem: o, ...l }) => {
    const [undo, line] = [!typed.includes(id), { invoiceId, orderItemId: o?.id }];
    return o
      ? {
          id: o.id,
          line,
          undo,
          at: pricedAtOf(undo || Number(l.unitPrice) !== Number(o.unitPrice) ? l : o),
        }
      : [];
  });
  const lines = held.filter((l) => [null, l.product?.unitsPerBox ?? 1].includes(l.unitsPerBox));
  const sold = lines.flatMap((l) => (typed.includes(l.id) && l.orderItemId) || []);
  const plain = lines.flatMap((l) => (l.orderItemId || !typed.includes(l.id) ? [] : l.id));
  return [{ id: { in: sold } }, { id: { in: plain } }, before] as const;
}
