import { BadRequestException } from "@nestjs/common";
import { UserRole } from "@prisma/client";

/** W-1913 PR-B (S4): what a driver or an admin reads when a stop whose order was moved to another customer is touched. */
export const STOP_MOVED_MESSAGE =
  "This order was moved to another customer after it was delivered, so this stop can't be changed.";

/**
 * The stop's own moves: the customer it was delivered to (the EARLIEST move's `before`) and the LATEST move. Null when it
 * never moved, or is back with that customer (Undo): such a stop counts as never moved.
 */
async function stopMoves(
  db: { auditLog: { findFirst(args: unknown): Promise<any> } },
  stopId: string,
): Promise<{ customerId: string | null; last: any } | null> {
  const where = { entityType: "route-stop", entityId: stopId, action: "route-stop.customer-moved" };
  const select = { createdAt: true, userId: true, meta: true };
  const last = await db.auditLog.findFirst({ where, orderBy: { createdAt: "desc" }, select });
  if (!last) return null;
  const first = await db.auditLog.findFirst({ where, orderBy: { createdAt: "asc" }, select });
  const customerId: string | null = first?.meta?.before?.customerId ?? null;
  return customerId && customerId === last.meta?.after?.customerId ? null : { customerId, last };
}

/**
 * Refuses a stop that carries the `route-stop.customer-moved` audit row (written in the move transaction). Called by
 * the three stop writers (reopenStop, completeStop, completeWithPayment) inside their transaction, after the stop's
 * orders are locked: the move holds the same order locks, so a move and a writer never interleave (L-301, L-406).
 */
export async function assertStopNotMoved(
  tx: { auditLog: { findFirst(args: unknown): Promise<any> } },
  stopId: string,
): Promise<void> {
  if (await stopMoves(tx, stopId)) throw new BadRequestException(STOP_MOVED_MESSAGE);
}

/** W-1913 PR-B S3 (owner note): who a moved stop came from, when, by whom and why. Read from the move's audit row. */
export interface MovedFrom {
  customerId: string | null;
  customerName: string | null;
  movedAt: Date;
  movedBy: string | null;
  reason: string | null;
}

const MOVED_FROM_ROLES: string[] = [UserRole.TENANT_ADMIN, UserRole.SUPER_ADMIN, UserRole.OPERATOR];

export async function readMovedFrom(
  db: {
    auditLog: { findFirst(args: unknown): Promise<any> };
    customer: { findFirst(args: unknown): Promise<any> };
    user: { findFirst(args: unknown): Promise<any> };
  },
  stopId: string,
  role: string,
): Promise<MovedFrom | null> {
  // Office roles only: a driver reads the stop's POD but not who it moved from or why.
  if (!MOVED_FROM_ROLES.includes(role)) return null;
  const moves = await stopMoves(db, stopId);
  if (!moves) return null;
  const { customerId, last: row } = moves;
  const meta = (row.meta ?? {}) as { before?: { customerId?: string }; reason?: string | null };
  const [customer, user] = await Promise.all([
    customerId
      ? db.customer.findFirst({ where: { id: customerId }, select: { businessName: true } })
      : null,
    row.userId
      ? db.user.findFirst({ where: { id: row.userId }, select: { username: true } })
      : null,
  ]);
  return {
    customerId,
    customerName: customer?.businessName ?? null,
    movedAt: row.createdAt,
    movedBy: user?.username ?? null,
    reason: meta.reason ?? null,
  };
}
