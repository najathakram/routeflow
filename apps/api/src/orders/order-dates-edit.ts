import { BadRequestException, ForbiddenException, NotFoundException } from "@nestjs/common"; // discount-source: exempt (moves days; reads and writes no money)
import { InvoiceStatus } from "@prisma/client";
import { tenantDayOf } from "@routeflow/pricing";
import { IsDateString, IsOptional } from "class-validator";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { calendarDateFromIso, calendarFieldStamp, tenantTodayDay } from "../common/calendar-date";
import { TERMINAL_ORDER_STATUSES } from "../common/terminal-order-statuses";
import { retryOnTxConflict } from "../common/tx-retry";
import { lockOrderRow } from "../credit-notes/credit-note-locks";
import {
  regulatedMonthWords,
  saleHeaderOf,
  saveSaleHeaderInTx,
} from "../invoices/correction/sale-header-edit";
import { lockInvoiceRow } from "../invoices/invoice-send-guard";
import { mayEditIssuedInvoice } from "../invoices/issued-edit-permission";
import { assertDeliveryDateNotPast } from "./delivery-date-guard";
import { assertCreateOrderDateOpen, resolveCreate } from "./order-date";
import type { OrdersService } from "./orders.service";

/** PATCH /orders/:id/dates: a field left out does not change; a null delivery day clears it, a null order day is left out. */
export class OrderDatesDto {
  @IsOptional() @IsDateString() orderDate?: string | null;
  @IsOptional() @IsDateString() requestedDeliveryDate?: string | null;
}

const DEAD: InvoiceStatus[] = [InvoiceStatus.VOID, InvoiceStatus.WRITTEN_OFF];
const dayOf = calendarDateFromIso;

/**
 * W-3627: a saved order's two days, in one transaction. An invoice dated on the old order day follows it (its due and
 * deposit day as on the invoice page, W-3148); one on a day of its own stays. No amount, payment or stock row moves.
 * A sent invoice moves only for someone who may edit it on its own page (`invoicing.issuedEditBy`); for anyone else the
 * whole save is refused. An order on a route keeps its place there. Locks: the order, then its invoices by id.
 */
export async function changeOrderDates(
  self: OrdersService,
  id: string,
  dto: OrderDatesDto,
  user: JwtPayload,
) {
  const { prisma } = self;
  const tenantId = prisma.getTenantId();
  const order = await prisma.forTenant().order.findUnique({
    where: { id },
    include: { lineItems: { select: { productId: true } } },
  });
  if (!order) throw new NotFoundException("Order not found");
  const resent = dto.orderDate?.slice(0, 10) === dayOf(order.orderDate); // the stored day is no change, however old
  const { orderDate, orderZone } = await resolveCreate(prisma, resent ? {} : dto, user, order);
  // With no order date the day it was entered counts, on the business's own calendar.
  const saleDay = (o: { orderDate: Date | null; createdAt: Date }) =>
    dayOf(o.orderDate) || tenantDayOf(o.createdAt, orderZone);
  if (orderDate && dayOf(orderDate).slice(0, 7) !== saleDay(order).slice(0, 7))
    await assertCreateOrderDateOpen(prisma, orderDate, order.lineItems);
  const mayMoveSent = !!orderDate && (await mayEditIssuedInvoice(prisma, user, tenantId));
  const sent = dto.requestedDeliveryDate;
  const delivery = sent ? calendarFieldStamp(sent, "requestedDeliveryDate") : sent;
  if (!TERMINAL_ORDER_STATUSES.includes(order.status))
    await assertDeliveryDateNotPast(prisma, sent, {
      tenantId,
      existing: order.requestedDeliveryDate,
    });

  return retryOnTxConflict("order.dates", () =>
    prisma.tenantTransaction(async (tx) => {
      await lockOrderRow(tx, tenantId, id);
      const now = await tx.order.findUnique({ where: { id } });
      if (!now) throw new NotFoundException("Order not found");
      const data: Record<string, unknown> = {};
      const meta: Record<string, { from: string | null; to: string | null }> = {};
      const invoices: { invoiceNumber: string; issueDate: Date; dueDate: Date | null }[] = [];

      if (orderDate && dayOf(orderDate) !== dayOf(now.orderDate)) {
        const [from, to] = [saleDay(now), dayOf(orderDate)];
        meta.orderDate = { from, to };
        Object.assign(data, {
          orderDate,
          skipAutoMerge: true, // as create() for a dated order: the hourly join must not fold it into another day's
        });
        // A copy of the old order day follows, never into the future; a real hand-over time stays.
        if (now.orderDate && now.deliveredAt?.getTime() === now.orderDate.getTime())
          data.deliveredAt = to > tenantTodayDay(orderZone) ? new Date() : orderDate;
        const ids: { id: string }[] = await tx.invoice.findMany({
          where: { orderId: id },
          select: { id: true },
          orderBy: { id: "asc" },
        });
        for (const row of ids) {
          const inv = await lockInvoiceRow(tx, row.id, null);
          if (!inv || DEAD.includes(inv.status) || dayOf(inv.issueDate) !== from) continue;
          const change = { issueDate: to };
          const header = saleHeaderOf(inv, change, user);
          if (!header) continue;
          if (inv.status !== InvoiceStatus.DRAFT && !mayMoveSent)
            throw new ForbiddenException({
              code: API_ERROR_CODES.INVOICE_SALE_DETAIL_REFUSED,
              message: `This order is on invoice ${inv.invoiceNumber}, already sent. Ask an admin to change its date.`,
            });
          const message = await regulatedMonthWords(tx, inv, header);
          if (message)
            throw new BadRequestException({
              code: API_ERROR_CODES.INVOICE_SALE_DETAIL_REFUSED,
              message,
            });
          const after = await saveSaleHeaderInTx(tx, inv, change, header, tenantId);
          const { invoiceNumber, issueDate, dueDate } = after;
          invoices.push({ invoiceNumber, issueDate, dueDate });
        }
      }
      if (delivery !== undefined && dayOf(delivery) !== dayOf(now.requestedDeliveryDate)) {
        data.requestedDeliveryDate = delivery;
        const [from, to] = [dayOf(now.requestedDeliveryDate) || null, dayOf(delivery) || null];
        meta.requestedDeliveryDate = { from, to };
      }
      if (Object.keys(data).length > 0) {
        await tx.order.update({ where: { id }, data });
        if (data.orderDate) await self.commissionEngine.syncOrderInvoices(id, tx); // counted by the order day
        await tx.auditLog.create({
          data: {
            tenantId,
            userId: user.sub,
            impersonatedBy: user.impersonatedBy ?? null,
            action: AUDIT_ACTIONS.ORDER_DATES_CHANGED,
            entityType: "Order",
            entityId: id,
            meta,
          },
        });
      }
      return { id, invoices };
    }),
  );
}
