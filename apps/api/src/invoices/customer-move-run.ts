import type { OrderStatus } from "@prisma/client";
import { isTerminalOrderStatus } from "../common/terminal-order-statuses";
import {
  claimStopStatusChange,
  lockRunStopsForTerminalStatus,
} from "../routes/delivery-lines.util";
import { NON_ROUTABLE_ORDER_STATUSES } from "../routes/routes.constants";

/** W-3620 PR 2: an undelivered order on a driver's run changes customer. A finished stop is `moveStop`'s, not this file's. */

/** The stop statuses an order may leave: nothing was handed over there. */
export const NOT_STARTED = new Set(["PENDING", "SKIPPED"]);
export const EMPTIED_BY_MOVE_SKIP_REASON = "Order moved to another customer";

/** Where the order was, kept on the move's History row so an exact Undo can put it back. */
export type RunPlace = { runId: string; stopId: string | null; status: string };

/** Orders by id, then the run's stops by id: the house order (SA-706f). Call it before any other row lock. */
export async function lockMoveRun(
  tx: any,
  orderId: string,
  stopId: string | null,
  runId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM "Order" WHERE id = ${orderId} OR "routeRunStopId" = ${stopId} ORDER BY id FOR UPDATE`;
  await lockRunStopsForTerminalStatus(tx, runId);
}

/**
 * Under `lockMoveRun`: the order goes to the new customer's waiting stop on the run, else off the run. The stop it leaves
 * is skipped when that empties it, except on an Undo: there it was waiting, empty, before the move.
 */
export async function moveOnRun(
  tx: any,
  order: {
    id: string;
    status: string;
    fulfillPath?: string;
    routeRunId: string | null;
    routeRunStopId: string | null;
    stop?: { status: string; orderCount: number } | null;
  },
  customerId: string,
  runId: string,
  back: RunPlace | null,
): Promise<{ needsStop: boolean; left: RunPlace | null }> {
  const { status, routeRunStopId: stopId, stop } = order;
  const toGo = order.fulfillPath === "ROUTE" && !isTerminalOrderStatus(status);
  const rides = toGo && !NON_ROUTABLE_ORDER_STATUSES.includes(status as OrderStatus); // a draft waits off the run
  const waiting: Array<{ id: string; status: string }> = rides
    ? await tx.routeRunStop.findMany({
        where: {
          routeRunId: runId,
          routeRun: { status: { in: ["SCHEDULED", "IN_PROGRESS"] } },
          customerId,
          OR: [
            { status: "PENDING" },
            ...(back?.stopId
              ? [{ id: back.stopId, status: "SKIPPED", skipReason: EMPTIED_BY_MOVE_SKIP_REASON }]
              : []),
          ],
        },
        orderBy: { stopNumber: "asc" },
        select: { id: true, status: true },
      })
    : [];
  const to = waiting.find((s) => s.id === back?.stopId) ?? waiting[0];
  if (to?.status === "SKIPPED")
    await claimStopStatusChange(tx, to.id, { status: "PENDING", skipReason: null });
  // Out for delivery is only true on a run (as `releaseUndeliveredOrders`); an Undo that puts it back says so again.
  let next = status;
  if (!to && status === "OUT_FOR_DELIVERY") next = "CONFIRMED";
  if (to && status === "CONFIRMED" && back?.status === "OUT_FOR_DELIVERY") next = back.status;
  await tx.order.update({
    where: { id: order.id },
    data: { routeRunId: to ? runId : null, routeRunStopId: to?.id ?? null, status: next },
  });
  if (stopId && stopId !== to?.id && stop?.status === "PENDING" && stop.orderCount === 1 && !back)
    await claimStopStatusChange(tx, stopId, {
      status: "SKIPPED",
      skipReason: EMPTIED_BY_MOVE_SKIP_REASON,
    });
  return {
    needsStop: toGo && !to,
    left: order.routeRunId || stopId ? { runId, stopId, status } : null,
  };
}
