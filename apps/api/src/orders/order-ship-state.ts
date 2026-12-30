/**
 * Marker revisions that tell a deliberate UNMARK from a REOPEN after delivery (there is no order status
 * history table, and `shippedAt` survives both, by design: E-c's "no second shipped email").
 *
 * For a carrier (SHIP) order, `changeStatus` appends one `OrderRevision` with a marker `source` on:
 *  - OUT_FOR_DELIVERY -> CONFIRMED ("Unmark shipped"): the parcel never left, so a later cancel is fine
 *    (after ANY delivery it records a reopen instead: the rest is still out, #3219 S1);
 *  - DELIVERED -> CONFIRMED / PARTIALLY_DELIVERED (a reopen): the goods went out, so the order is
 *    "with the carrier" again and is not cancelled (`carrierCancelBlockedReason`).
 * The LAST marker decides. `OrderRevision.source` is a free string (not a Prisma enum): no migration.
 * Written only for a business that bills at shipment (the only one the guard reads them for), and kept
 * out of the order's edit history (`SHIP_STATE_SOURCES`): a marker is not an edit.
 *
 * ATOMIC (SA-689): the marker is written INSIDE the status transaction (`updateStatusWithShipMarker`), so
 * the two commit or roll back together. A lost REOPENED marker would read as "unmarked" and fail OPEN (the
 * order becomes cancellable, deletable or demotable while its goods are out), so a marker that cannot be
 * written fails the status change instead; the operator retries.
 *
 * KNOWN: legacy reopen without marker. A reopen from DELIVERED that happened BEFORE markers existed has
 * none, so it reads as unmarked: cancellable. There is no status history to rebuild it from (and
 * `shippedAt` survives an unmark too), so this is accepted and pinned in `carrier-cancel.spec.ts`.
 *
 * The marker constants live in `ship-state-markers.ts` (a leaf), so `order-status-invoicing.ts`, which
 * this file imports, can read them without importing this file back (SA-689 b).
 */
import { FulfillPath, OrderStatus } from "@prisma/client";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import type { PrismaService } from "../prisma/prisma.service";
import { voidedGoods } from "./back-to-delivered";
import { appendOrderRevisionInTx } from "./order-revisions";
import { type buildStatusUpdateData, writeStatusIfUnchanged } from "./order-status-claim";
import { billsAtShipment } from "./order-status-invoicing";
import { stampDeliveredInFull } from "./delivered-stamp";
import { noteUnbilled } from "./invoice-owed";
import { completeOfficeEvidencedLines } from "./office-evidence-completion";
import { routeHeldLines } from "./route-held-lines";
import {
  type OfficeDeliveryLine,
  leavePartialDeliveryInTx,
  recordPartialDeliveryInTx,
} from "./order-pd-quantities";
import { deliverAgainCredit, deliverAgainInTx } from "./deliver-again";
import { OUT_OF_STEP_PICKUP_MESSAGE, assertInvoicesInStep } from "../invoices/invoice-order-match";
import { DEMOTE_RETURN_MESSAGE, lockThenAssertNoLiveReturn } from "../returns/live-return-guard";
import { SHIP_STATE_REOPENED, SHIP_STATE_SOURCES, SHIP_STATE_UNMARKED } from "./ship-state-markers";

export {
  EDIT_REVISIONS,
  SHIP_STATE_REOPENED,
  SHIP_STATE_SOURCES,
  SHIP_STATE_UNMARKED,
} from "./ship-state-markers";

type ShipStateDeps = {
  prisma: PrismaService;
  featureConfig?: Parameters<typeof billsAtShipment>[0];
  /** W-1963 C4: OrdersService itself (a thin spec passes none: Deliver again is then not judged). */
  creditGate?: Parameters<typeof deliverAgainCredit>[0]["creditGate"];
};

/** The marker a status change leaves (SHIP orders only), or null when it is not one. */
export function shipStateMarker(
  fulfillPath: FulfillPath,
  from: OrderStatus,
  to: OrderStatus,
): string | null {
  if (fulfillPath !== FulfillPath.SHIP) return null;
  if (from === OrderStatus.OUT_FOR_DELIVERY && to === OrderStatus.CONFIRMED)
    return SHIP_STATE_UNMARKED;
  if (
    from === OrderStatus.DELIVERED &&
    (to === OrderStatus.CONFIRMED || to === OrderStatus.PARTIALLY_DELIVERED)
  ) {
    return SHIP_STATE_REOPENED;
  }
  return null;
}

/** SA-1101 A-5 (B1272): a live return stands on the order only while it is DELIVERED or REFUSED, so the two edges out of DELIVERED refuse. */
async function guardDeliveredDemotion(
  tx: Parameters<typeof lockThenAssertNoLiveReturn>[0] & {
    auditLog: { create(args: any): Promise<unknown> };
    invoice: { findMany(args: any): Promise<Array<{ status: string }>> };
    order: { findUnique(args: any): Promise<unknown> };
  },
  order: Pick<ShipStateOrder, "id" | "status" | "tenantId" | "deliveredAt">,
  to: OrderStatus,
  tenantId: string | null,
  user: JwtPayload | undefined,
) {
  if (
    order.status === OrderStatus.DELIVERED &&
    (to === OrderStatus.CONFIRMED || to === OrderStatus.PARTIALLY_DELIVERED)
  ) {
    await lockThenAssertNoLiveReturn(tx, [order.id], DEMOTE_RETURN_MESSAGE);
    // W-3761: the write below clears the delivery day; "Back to delivered" reads it from here.
    if (order.deliveredAt)
      await tx.auditLog.create({
        data: {
          tenantId: order.tenantId ?? tenantId,
          userId: user?.sub ?? null,
          impersonatedBy: user?.impersonatedBy ?? null,
          action: AUDIT_ACTIONS.ORDER_DELIVERY_REOPENED,
          entityType: "Order",
          entityId: order.id,
          meta: {
            deliveredAt: order.deliveredAt.toISOString(),
            toStatus: to,
            voidedGoods: await voidedGoods(tx, order.id),
          },
        },
      });
  }
}

type ShipStateOrder = {
  id: string;
  customerId: string;
  tenantId?: string | null;
  status: OrderStatus;
  deliveredAt?: Date | null;
  fulfillPath: FulfillPath;
  subtotal: unknown;
  tax: unknown;
  total: unknown;
};

/**
 * Write an order's status change and, when it is a ship-state change (SHIP orders of a business that bills
 * at shipment), its marker, in ONE transaction. Any other change is the plain update it always was. The
 * marker is never best-effort: if it cannot be written the status change rolls back with it (SA-689).
 * Both paths write the status as the B1095 compare-and-set (`writeStatusIfUnchanged`, on the status the
 * transition was validated against): a lost CAS is the 409 ORDER_CHANGED_DURING_EDIT and, on the marked
 * path, throws BEFORE the marker, so a status that did not change leaves no marker.
 */
export async function updateStatusWithShipMarker(
  deps: ShipStateDeps,
  order: ShipStateOrder,
  {
    status: to,
    reason,
    deliveries,
  }: { status: OrderStatus; reason?: string | null; deliveries?: readonly OfficeDeliveryLine[] },
  user: JwtPayload | undefined,
  data: ReturnType<typeof buildStatusUpdateData>,
  opts: { requireInvoiceInStep?: boolean } = {},
) {
  const { prisma, featureConfig } = deps;
  const source = shipStateMarker(order.fulfillPath, order.status, to);
  if (
    !source ||
    !(await billsAtShipment(featureConfig, order.tenantId ?? prisma.getTenantId(), order))
  ) {
    if (order.status === OrderStatus.REFUSED && to === OrderStatus.CONFIRMED) {
      // SA-1101 A-3: Deliver again = the move + the run-link release + the live-return guard, in one tx.
      const credit = await deliverAgainCredit(deps, order, user); // W-1963 C4: before the tx opens
      return prisma.tenantTransaction((tx) => deliverAgainInTx(tx, order.id, data, credit));
    }
    if (to === OrderStatus.PARTIALLY_DELIVERED) {
      // B692: a manual PARTIALLY_DELIVERED books its per-line quantities (or refuses) in the SAME tx as the status.
      return prisma.tenantTransaction(async (tx) => {
        await guardDeliveredDemotion(tx, order, to, prisma.getTenantId(), user);
        const row = await writeStatusIfUnchanged(tx, order.id, order.status, data);
        await recordPartialDeliveryInTx(tx, order.id, deliveries);
        return row;
      });
    }
    // Depends on shipStateMarker(PARTIALLY_DELIVERED -> OUT_FOR_DELIVERY) being null (pinned in b692-office-pd-quantities.spec.ts).
    if (order.status === OrderStatus.PARTIALLY_DELIVERED && to === OrderStatus.OUT_FOR_DELIVERY) {
      // B692: "Back out for delivery" on a legacy PD row (no quantities) is refused in the SAME tx as the status.
      return prisma.tenantTransaction(async (tx) => {
        const row = await writeStatusIfUnchanged(tx, order.id, order.status, data);
        await leavePartialDeliveryInTx(tx, order.id, deliveries);
        return row;
      });
    }
    if (to !== OrderStatus.DELIVERED) {
      if (order.status === OrderStatus.DELIVERED) {
        // SA-1101 A-5: the delivered demotion alone moves into a transaction, for the lock and the live-return count.
        return prisma.tenantTransaction(async (tx) => {
          await guardDeliveredDemotion(tx, order, to, prisma.getTenantId(), user);
          return writeStatusIfUnchanged(tx, order.id, order.status, data);
        });
      }
      // B1624: a reason line is appended after the CAS in the SAME tx (its row lock covers the notes read).
      return data.statusNote
        ? prisma.tenantTransaction((tx) => writeStatusIfUnchanged(tx, order.id, order.status, data))
        : writeStatusIfUnchanged(prisma.forTenant(), order.id, order.status, data);
    }
    // SA-763r: a manual DELIVERED books what left, in the SAME tx as the status write (no ship marker here).
    return prisma.tenantTransaction(async (tx) => {
      // B1659 (F3): a hand-over never completes on an out-of-step invoice; judged under the R-1 locks, before the write.
      if (opts.requireInvoiceInStep)
        await assertInvoicesInStep(tx, order.id, {
          rule: "issue",
          tenantId: order.tenantId ?? prisma.getTenantId(),
          message: OUT_OF_STEP_PICKUP_MESSAGE,
          lock: true,
          whileStatus: order.status, // must equal the `from` of the compare-and-set status write below
        });
      const row = await writeStatusIfUnchanged(tx, order.id, order.status, data);
      await stampDeliveredInFull(tx, order.id, "entry");
      // Row 587 (SA-833): the lines the office recorded as partly delivered are completed, audited, and named in the response.
      const officeCompletedLines = await completeOfficeEvidencedLines(tx, order.id, {
        tenantId: order.tenantId ?? prisma.getTenantId(),
        userId: user?.sub ?? null,
        impersonatedBy: user?.impersonatedBy ?? null,
      });
      const tenantId = order.tenantId ?? prisma.getTenantId();
      await noteUnbilled(tx, { orderId: order.id, tenantId, userId: user?.sub }); // W-2904
      // Row 590 (SA-978 §1): the lines that keep the driver's figure are named too (read only, never completed from here).
      const routeHeld = await routeHeldLines(tx, order.id);
      return officeCompletedLines.length || routeHeld.length
        ? {
            ...row,
            ...(officeCompletedLines.length ? { officeCompletedLines } : {}),
            ...(routeHeld.length ? { routeHeldLines: routeHeld } : {}),
          }
        : row;
    });
  }
  return prisma.tenantTransaction(async (tx) => {
    await guardDeliveredDemotion(tx, order, to, prisma.getTenantId(), user);
    const row = await writeStatusIfUnchanged(tx, order.id, order.status, data);
    if (to === OrderStatus.PARTIALLY_DELIVERED)
      await recordPartialDeliveryInTx(tx, order.id, deliveries);
    // #3219 S1 (lead ruling): after ANY delivery, "Unmark shipped" never makes the order cancellable
    // again (the rest is still with the carrier): it records a reopen. Read in this transaction; a failed
    // read fails the change (closed), it is never guessed.
    const delivered =
      source === SHIP_STATE_UNMARKED &&
      (await tx.orderItem.findFirst({
        where: { orderId: order.id, deliveredQty: { gt: 0 } },
        select: { id: true },
      })) != null;
    await appendOrderRevisionInTx(
      tx,
      prisma.getTenantId(),
      order.id,
      user,
      { subtotal: Number(order.subtotal), tax: Number(order.tax), total: Number(order.total) },
      delivered ? SHIP_STATE_REOPENED : source,
      reason,
    );
    return row;
  });
}

/** The source of the LAST ship-state marker on the order, or null when there is none. */
export async function lastShipStateSource(
  prisma: Pick<PrismaService, "forTenant">,
  orderId: string,
): Promise<string | null> {
  const row = await prisma.forTenant().orderRevision.findFirst({
    where: { orderId, source: { in: SHIP_STATE_SOURCES } },
    orderBy: { revisionNumber: "desc" },
    select: { source: true },
  });
  return row?.source ?? null;
}
