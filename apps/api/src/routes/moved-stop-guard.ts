import { BadRequestException } from "@nestjs/common";

/** W-1913 PR-B (S4): what a driver or an admin reads when a stop whose order was moved to another customer is touched. */
export const STOP_MOVED_MESSAGE =
  "This order was moved to another customer after it was delivered, so this stop can't be changed.";

/**
 * Refuses a stop that carries the `route-stop.customer-moved` audit row (written in the move transaction). Called by
 * the three stop writers (reopenStop, completeStop, completeWithPayment) inside their transaction, after the stop's
 * orders are locked: the move holds the same order locks, so a move and a writer never interleave (L-301, L-406).
 */
export async function assertStopNotMoved(
  tx: { auditLog: { findFirst(args: unknown): Promise<unknown> } },
  stopId: string,
): Promise<void> {
  const moved = await tx.auditLog.findFirst({
    where: { entityType: "route-stop", entityId: stopId, action: "route-stop.customer-moved" },
    select: { id: true },
  });
  if (moved) throw new BadRequestException(STOP_MOVED_MESSAGE);
}
