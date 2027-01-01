/**
 * W-3761: a reopened order goes back to Delivered as it was: on its old day, with no customer message and no credit check
 * (the goods left long ago). The way there is `changeStatus` itself, so stock, invoice, credit settle, roles and the
 * compare-and-set are those of "Mark delivered". Whether the order was delivered, and when, is read here, never sent.
 * W-3828: a parcel the carrier delivered on an earlier day takes the same way, on the day the person picks.
 */
import { BadRequestException, ConflictException } from "@nestjs/common";
import { FulfillPath, type Order, OrderStatus, UserRole } from "@prisma/client";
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
  | "id"
  | "tenantId"
  | "status"
  | "routeRunStopId"
  | "orderDate"
  | "createdAt"
  | "fulfillPath"
  | "shippedAt"
>;

type Db = ReturnType<PrismaService["forTenant"]>;

/**
 * An order reopened before the reopen wrote its day down: only a DELIVERED write stamps a line that has no delivery
 * record of its own, and an order whose every line is fully delivered was delivered too. A partly delivered one is neither.
 * W-3828: when no line that is left was delivered, the order's history may still say one was (`correctedAway`).
 */
async function leftInFull(db: Db, orderId: string) {
  const lines = await db.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" } },
    select: { id: true, qty: true, deliveredQty: true },
  });
  const gone = lines.filter((l) => Number(l.deliveredQty) > 0);
  if (gone.length === 0) return lines.length > 0 && correctedAway(db, orderId);
  if (lines.every((l) => Number(l.deliveredQty) >= Math.max(Number(l.qty), 0.001))) return true;
  const basis = await deliveredBasisByLine(db, orderId);
  return gone.some((l) => !hasDeliveryEvidence(basis, l.id));
}

/**
 * W-3828: a delivered line that was taken off holds a count of 0; the count it had is in the audit row of that correction.
 * A row that lowered counted deliveries (`evidenceRows`) means a part delivery: then the whole order stays as it is.
 * "Never left us" (`stampedAnswer`) says the goods were not delivered; refused at the door since, they came back.
 */
async function correctedAway(db: Db, orderId: string) {
  const rows = await db.auditLog.findMany({
    where: { entityType: "Order", entityId: orderId, action: AUDIT_ACTIONS.ORDER_LINE_CORRECTED },
    orderBy: { createdAt: "desc" },
    select: { meta: true, createdAt: true },
  });
  const fixes = rows.map((r) => ({ ...(r.meta as unknown as LineCorrection), at: r.createdAt }));
  if (fixes.some((f) => f.evidenceRows.length > 0)) return false;
  const proof = fixes.find(
    (f) => !f.stampedAnswer && f.deliveredQty.before > 0 && f.deliveredQty.after === 0,
  );
  return !!proof && !(await refusedSince(db, orderId, proof.at));
}
/** What `writeCorrectionAudit` (delivered-line-correction.ts) wrote of one line. */
type LineCorrection = {
  deliveredQty: { before: number; after: number };
  evidenceRows: unknown[];
  stampedAnswer?: string;
};

/** Refused at the door since, then "Deliver again": the goods came back, so the old day is over. */
async function refusedSince(db: Db, orderId: string, since: Date) {
  const where = { orderId, type: "REFUSED", createdAt: { gte: since } } as const;
  return (await db.deliveryMutation.count({ where })) > 0;
}

/** W-3828: the days a shipped parcel can have arrived on, or null when it left today or did not go by carrier. */
async function parcelDays(prisma: PrismaService, order: ReopenedOrder) {
  if (order.fulfillPath !== FulfillPath.SHIP || order.routeRunStopId) return null;
  const zone = await tenantTimeZone(prisma, { tenantId: order.tenantId });
  const max = tenantTodayDay(zone);
  const min = collectedDayOf(order.shippedAt ?? order.createdAt, zone);
  const view = { day: "", basis: "shipped" as const, min, max };
  return min < max ? { at: null, view } : null;
}

/**
 * Where a CONFIRMED order goes back to, or null when it was never delivered (a route delivery reopens at its stop).
 * `at` is null when only the person can say the day.
 */
export async function wayBack(
  prisma: PrismaService,
  order: ReopenedOrder,
): Promise<{ at: Date | null; view: BackToDeliveredView } | null> {
  if (order.status === OrderStatus.OUT_FOR_DELIVERY) return parcelDays(prisma, order);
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
  const record = last?.meta as { deliveredAt: string; toStatus: string } | undefined;
  if (record ? record.toStatus !== OrderStatus.CONFIRMED : !(await leftInFull(db, order.id)))
    return null;
  if (last && (await refusedSince(db, order.id, last.createdAt))) return null;

  const zone = await tenantTimeZone(prisma, { tenantId: order.tenantId });
  const max = tenantTodayDay(zone);
  const entered = collectedDayOf(order.createdAt, zone);
  const dated = order.orderDate ? collectedDayOf(order.orderDate, zone) : entered;
  const min = dated < entered ? dated : entered;
  if (record) {
    const at = new Date(record.deliveredAt);
    const view = { day: collectedDayOf(at, zone), basis: "recorded" as const, min, max };
    return { at, view };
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
  if (!back || (!back.at && !dto.deliveredOn))
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: "This order has changed. Reload the page and check it.",
    });
  let deliveredAt = back.at ?? undefined;
  const { basis, min, max } = back.view;
  if (dto.deliveredOn && basis !== "recorded") {
    const picked = dto.deliveredOn.slice(0, 10);
    deliveredAt = new Date(isoFromCalendarDate(picked < min ? min : picked > max ? max : picked));
  }
  try {
    return await orders.changeStatus(id, to, user, {
      silent: true,
      deliveredAt,
    });
  } catch (e) {
    if (!changedMeanwhile(e)) throw e;
    const now = await orders.findOneOrThrow(id);
    if (now.status === OrderStatus.DELIVERED) return now;
    throw e;
  }
}
