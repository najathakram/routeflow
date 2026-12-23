import { OrderStatus } from "@prisma/client";
import { ROLE_SATISFIES } from "../auth/guards/roles.guard";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import type { PrismaService } from "../prisma/prisma.service";
import { DEAD_INVOICE_STATUSES } from "./counter-sale/counter-sale-today";
import { assertInvoiceFirstSaleDoor } from "./invoice-first-sale-gate";
import { beganAsInvoiceFirstDraft, savedToDeliverLater } from "./invoice-first-origin";
import { assertStopDoneForOfficeDelivered } from "./office-delivered-route-stop";

/** The statuses a finalize can resume (sale-replay-guard.ts); a sale staff moved on is not issued from here. */
const RESUMABLE: ReadonlySet<string> = new Set([
  OrderStatus.DRAFT,
  OrderStatus.PENDING,
  OrderStatus.DELIVERED,
]);

export type IssuableInvoice = { id: string; orderId?: string | null; status: string };
/** `done`: delivered and no invoice of the sale is still a draft, so there is nothing left to do. */
export type IssuableSale = { key: string; done: boolean };

/**
 * W-2627: the ONE rule of POST /invoices/:id/issue-sale and of the invoice page's `issueSaleOffered`: the invoice's sale
 * began as an invoice-first draft (the marker) and has a stored key. Anything else (a till sale, an ordinary order's
 * invoice, a dead invoice, a cancelled or moved-on sale) is null. W-2860: a sale saved to deliver later is this door's only
 * while its order is PENDING; delivered, or put back to draft, on its order it is finished as any order's invoice. `db` is
 * tenant-scoped.
 */
export async function readIssuableSale(
  db: any,
  invoice: IssuableInvoice,
): Promise<IssuableSale | null> {
  const { orderId } = invoice;
  if (!orderId || (DEAD_INVOICE_STATUSES as readonly string[]).includes(invoice.status))
    return null;
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { id: true, idempotencyKey: true, status: true },
  });
  if (!order?.idempotencyKey || !RESUMABLE.has(order.status)) return null;
  const done =
    order.status === OrderStatus.DELIVERED &&
    (await db.invoice.count({ where: { orderId, status: "DRAFT" } })) === 0;
  const savedDraft = !done && order.status !== OrderStatus.PENDING;
  if (!(await beganAsInvoiceFirstDraft(db, order, undefined, savedDraft))) return null;
  if (!done && invoice.status !== "DRAFT") return null; // only a draft is issued from its page
  return { key: order.idempotencyKey, done };
}

/** A sale in one of these can still wait for its driver. */
const UNDELIVERED: ReadonlySet<string> = new Set([
  OrderStatus.PENDING,
  OrderStatus.CONFIRMED,
  OrderStatus.OUT_FOR_DELIVERY,
]);

/** W-2860: 409 naming the stop while the order waits for its driver, who finishes it; any other order passes. */
export async function assertNotWaitingForStop(
  prisma: Pick<PrismaService, "forTenant">,
  order: { status: OrderStatus; routeRunStopId?: string | null } | null,
): Promise<void> {
  if (order && UNDELIVERED.has(order.status))
    await assertStopDoneForOfficeDelivered(prisma, order, OrderStatus.DELIVERED);
}

/** The order columns `assertNotWaitingForStop` reads. */
export const STOP_ORDER_SELECT = { status: true, routeRunStopId: true } as const;

/** The flag of the staff invoice read: true only when the door would take this invoice from this person. */
export async function issueSaleOffered(
  deps: {
    prisma: { forTenant(): any; getTenantId(): string | null | undefined };
    featureConfig?: Parameters<typeof assertInvoiceFirstSaleDoor>[0]["featureConfig"];
  },
  actor: JwtPayload | undefined,
  invoice: IssuableInvoice,
): Promise<boolean> {
  const prisma = deps.prisma as unknown as PrismaService;
  if (!actor || !prisma.getTenantId() || !ROLE_SATISFIES[actor.role]?.includes("OPERATOR"))
    return false;
  const db = prisma.forTenant();
  const sale = await readIssuableSale(db, invoice);
  if (!sale || sale.done) return false;
  const where = { id: invoice.orderId! };
  const order = await db.order.findUnique({ where, select: STOP_ORDER_SELECT });
  // a saved draft is offered whatever its stop
  const byStop = !!order?.routeRunStopId && (await savedToDeliverLater(db, where));
  const permissions = new OperatorPermissionsService(prisma);
  return assertNotWaitingForStop(prisma, byStop ? order : null)
    .then(() =>
      assertInvoiceFirstSaleDoor(
        { permissions, featureConfig: deps.featureConfig, prisma },
        actor,
        sale.key,
      ),
    )
    .then(
      () => true,
      () => false,
    );
}
