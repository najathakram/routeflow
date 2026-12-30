/**
 * W-3761: a reopened order goes back to Delivered as it was: on its old day, with no customer message and no credit check
 * (the goods left long ago). The way there is `changeStatus` itself, so stock, invoice, credit settle, roles and the
 * compare-and-set are those of "Mark delivered". Whether the order was delivered, and when, is read here, never sent.
 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { InvoiceStatus, type Order, OrderStatus, UserRole } from "@prisma/client";
import type { BackToDeliveredView } from "@routeflow/types";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { collectedDayOf, isoFromCalendarDate, tenantTodayDay } from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { deliveredBasisByLine } from "../invoices/delivered-basis-by-line";
import type { PrismaService } from "../prisma/prisma.service";
import { hasDeliveryEvidence } from "./delivered-stamp";
import type { ChangeOrderStatusDto } from "./dto/change-order-status.dto";
import type { OrdersService } from "./orders.service";

type ReopenedOrder = Pick<
  Order,
  "id" | "tenantId" | "status" | "routeRunStopId" | "orderDate" | "createdAt"
>;

/**
 * An order reopened before the reopen wrote its day down: only a DELIVERED write stamps a line that has no delivery
 * record of its own, and an order whose every line is fully delivered was delivered too. A partly delivered one is neither.
 */
async function leftInFull(db: ReturnType<PrismaService["forTenant"]>, orderId: string) {
  const lines = await db.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    select: { id: true, qty: true, deliveredQty: true },
  });
  const gone = lines.filter((l) => Number(l.deliveredQty) > 0);
  if (gone.length === 0) return false;
  if (lines.every((l) => Number(l.deliveredQty) >= Math.max(Number(l.qty), 0.001))) return true;
  const basis = await deliveredBasisByLine(db, orderId);
  return gone.some((l) => !hasDeliveryEvidence(basis, l.id));
}

/** The goods and prices of an order that was billed and has only void invoices now, else null. */
export async function voidedGoods(
  db: {
    invoice: { findMany(args: any): Promise<Array<{ status: string }>> };
    order: { findUnique(args: any): Promise<unknown> };
  },
  orderId: string,
): Promise<string | null> {
  const bills = await db.invoice.findMany({ where: { orderId }, select: { status: true } });
  if (!bills.length || bills.some((b) => b.status !== InvoiceStatus.VOID)) return null;
  const lines = {
    where: { status: { not: "CANCELLED" } },
    select: { productId: true, qty: true, unitPrice: true, subtotal: true },
    orderBy: [{ productId: "asc" }, { qty: "asc" }, { unitPrice: "asc" }],
  };
  const select = { total: true, shippingFee: true, lineItems: lines };
  return JSON.stringify(await db.order.findUnique({ where: { id: orderId }, select }));
}

/** Where a CONFIRMED order goes back to, or null when it was never delivered (a route delivery reopens at its stop). */
export async function wayBack(
  prisma: PrismaService,
  order: ReopenedOrder,
): Promise<{ at: Date; view: BackToDeliveredView; voided?: string | null } | null> {
  if (order.status !== OrderStatus.CONFIRMED || order.routeRunStopId) return null;
  const db = prisma.forTenant();
  // A cancel after the delivery ends it: the order starts afresh.
  const last = await db.auditLog.findFirst({
    where: {
      entityType: "Order",
      entityId: order.id,
      action: { in: [AUDIT_ACTIONS.ORDER_DELIVERY_REOPENED, AUDIT_ACTIONS.ORDER_CANCELLED] },
    },
    orderBy: { createdAt: "desc" },
    select: { action: true, meta: true, createdAt: true },
  });
  if (last?.action === AUDIT_ACTIONS.ORDER_CANCELLED) return null;
  const record = last?.meta as
    { deliveredAt: string; toStatus: string; voidedGoods: string | null } | undefined;
  if (record ? record.toStatus !== OrderStatus.CONFIRMED : !(await leftInFull(db, order.id)))
    return null;
  // Refused at the door since, then "Deliver again": the goods came back, so the old day is over.
  const refused = {
    orderId: order.id,
    type: "REFUSED",
    createdAt: { gte: last?.createdAt },
  } as const;
  if (last && (await db.deliveryMutation.count({ where: refused }))) return null;

  const zone = await tenantTimeZone(prisma, { tenantId: order.tenantId });
  const max = tenantTodayDay(zone);
  const entered = collectedDayOf(order.createdAt, zone);
  const dated = order.orderDate ? collectedDayOf(order.orderDate, zone) : entered;
  const min = dated < entered ? dated : entered;
  if (record) {
    const at = new Date(record.deliveredAt);
    const view = { day: collectedDayOf(at, zone), basis: "recorded" as const, min, max };
    return { at, view, voided: record.voidedGoods };
  }
  const day = dated > max ? max : dated; // a till sale may be dated ahead
  const basis = order.orderDate ? "orderDate" : "none";
  return { at: new Date(isoFromCalendarDate(day)), view: { day, basis, min, max } };
}

const changedMeanwhile = (e: unknown) =>
  e instanceof BadRequestException || // the other press was already in when this one read the order
  (e as { response?: { code?: string } })?.response?.code ===
    API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT;

/** The press. A second one, or one that lost to another person's, gets the delivered order and changes nothing. */
export async function backToDelivered(
  orders: OrdersService,
  id: string,
  dto: Pick<ChangeOrderStatusDto, "deliveredOn">,
  user: JwtPayload,
) {
  const to = { status: OrderStatus.DELIVERED };
  if (user.role !== UserRole.OPERATOR && user.role !== UserRole.TENANT_ADMIN)
    return orders.changeStatus(id, to, user); // refused there, in the words it always had
  const order = await orders.findOneOrThrow(id);
  if (order.status === OrderStatus.DELIVERED) return order;
  const back = await wayBack(orders.prisma, order);
  if (!back)
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: "This order has changed. Reload the page and check it.",
    });
  let deliveredAt = back.at;
  const { basis, min, max } = back.view;
  if (dto.deliveredOn && basis !== "recorded") {
    const picked = dto.deliveredOn.slice(0, 10);
    deliveredAt = new Date(isoFromCalendarDate(picked < min ? min : picked > max ? max : picked));
  }
  // A void bill stays the last word only while nothing changed since the reopen; else the goods are billed as ever.
  const leaveVoided = async () =>
    !!back.voided && back.voided === (await voidedGoods(orders.prisma.forTenant(), id));
  try {
    return await orders.changeStatus(id, to, user, {
      silent: true,
      deliveredAt,
      leaveVoided: () => leaveVoided().catch(() => false), // delivered by then: when in doubt, bill
    });
  } catch (e) {
    if (!changedMeanwhile(e)) throw e;
    const now = await orders.findOneOrThrow(id);
    if (now.status === OrderStatus.DELIVERED) return now;
    throw e;
  }
}
