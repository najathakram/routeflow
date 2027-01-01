import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { ChangeInvoiceCustomerDto } from "./dto/change-invoice-customer.dto";
import { lastCustomerMove } from "./invoice-moved-from";

/** W-3910, `extra.sale` on each History row of one press: what moved; `order` is false when the order was already there. */
export type MovedSale = { id: string; invoices: string[]; order: boolean };
export const movedSaleOf = (move: any): MovedSale | null =>
  JSON.parse(move?.meta?.extra?.sale ?? "null");

export const changedMeanwhile = () =>
  new ConflictException({
    code: API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY,
    message: "This invoice changed while it was being moved. Reload it and try again.",
  });

/** `ids`: the pressed invoice, then the others by id. `whole`: the person saw the list, or takes their own move back. */
export type MoveSet = { ids: string[]; order: boolean; whole: boolean };

/** W-3910: a sale has one customer, so its live invoices move together; a void one only when pressed, or taken back by Undo. */
export async function readMoveSet(
  db: any,
  tenantId: string,
  id: string,
  dto: Pick<ChangeInvoiceCustomerDto, "customerId" | "siblings" | "undoOf">,
): Promise<MoveSet> {
  const pressed = await db.invoice.findUnique({
    where: { id },
    select: { orderId: true, customerId: true },
  });
  if (!pressed?.orderId) return { ids: [id], order: false, whole: false };
  const last = dto.undoOf ? await lastCustomerMove(db, tenantId, id) : null;
  const undo = last?.id === dto.undoOf && last?.meta?.before?.customerId === dto.customerId;
  const back = undo ? movedSaleOf(last) : null;
  if (back?.order === false) return { ids: [id], order: false, whole: true };
  const order = await db.order.findUnique({
    where: { id: pressed.orderId },
    select: { customerId: true, createdAt: true }, // createdAt: the order-loader census
  });
  const others: Array<{ id: string; customerId: string; status: string; updatedAt: Date }> =
    await db.invoice.findMany({
      where: {
        orderId: pressed.orderId,
        id: { not: id },
        OR: [{ status: { not: "VOID" } }, { id: { in: back?.invoices ?? [] } }],
      },
      select: { id: true, customerId: true, status: true, updatedAt: true },
      orderBy: { id: "asc" },
    });
  const token = (invoiceId: string, at: Date | string) => `${invoiceId} ${+new Date(at)}`;
  // scan-ok: draft-payment-not-void — these are the order's invoices, not payments; a void one isn't on the list.
  const live = others.filter((o) => o.status !== "VOID").map((o) => token(o.id, o.updatedAt));
  const seen = dto.siblings?.map((s) => token(s.invoiceId, s.expectedUpdatedAt));
  if (seen && seen.sort().join() !== live.sort().join()) throw changedMeanwhile();
  const whole = undo || !!seen;
  // One at a third customer isn't part of this sale's move: it stays out, and the rule refuses by its number.
  const same = others.filter((o) => whole && o.customerId === pressed.customerId).map((o) => o.id);
  return { ids: [id, ...same], order: order?.customerId !== dto.customerId, whole };
}
