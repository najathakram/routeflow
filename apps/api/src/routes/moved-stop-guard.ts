import { BadRequestException } from "@nestjs/common";
import { UserRole } from "@prisma/client";

/** W-1913 PR-B (S4): what a driver or an admin reads when a stop whose order was moved to another customer is touched. */
export const STOP_MOVED_MESSAGE =
  "This order was moved to another customer after it was delivered, so this stop can't be changed.";

/**
 * Refuses a stop that carries the `route-stop.customer-moved` audit row (written in the move transaction). Called by
 * the three stop writers (reopenStop, completeStop, completeWithPayment) inside their transaction, after the stop's
 * orders are locked: the move holds the same order locks, so a move and a writer never interleave (L-301, L-406).
 * W-3620: a finished stop that kept its customer while one of its orders was moved has no such row; that order's invoice
 * has its own. Another customer's order alone proves nothing: a re-delivery can ride any stop.
 */
export async function assertStopNotMoved(
  tx: {
    auditLog: { findFirst(args: unknown): Promise<unknown> };
    routeRunStop: { findUnique(args: unknown): Promise<any> };
  },
  stopId: string,
): Promise<void> {
  const moved = await tx.auditLog.findFirst({
    where: { entityType: "route-stop", entityId: stopId, action: "route-stop.customer-moved" },
    select: { id: true },
  });
  const stop = await tx.routeRunStop.findUnique({
    where: { id: stopId, status: "COMPLETED", customerId: { not: null } },
    select: {
      customerId: true,
      orders: { select: { customerId: true, invoices: { select: { id: true } } } },
    },
  });
  const theirs: string[] = (stop?.orders ?? [])
    .filter((o: any) => o.customerId !== stop.customerId)
    .flatMap((o: any) => o.invoices.map((i: { id: string }) => i.id));
  const left =
    theirs.length > 0 &&
    (await tx.auditLog.findFirst({
      where: {
        entityType: "invoice",
        entityId: { in: theirs },
        action: "invoice.customer-changed",
      },
      select: { id: true },
    }));
  if (moved || left) throw new BadRequestException(STOP_MOVED_MESSAGE);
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
  // The stop is a delivery record: "from" is the customer it was delivered to (the EARLIEST move's `before`); when,
  // by whom and why are the LATEST move's. A stop that is back with its original customer reads as never moved.
  const where = { entityType: "route-stop", entityId: stopId, action: "route-stop.customer-moved" };
  const row = await db.auditLog.findFirst({
    where,
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, userId: true, meta: true },
  });
  if (!row) return null;
  const first = await db.auditLog.findFirst({
    where,
    orderBy: { createdAt: "asc" },
    select: { meta: true },
  });
  type M = {
    before?: { customerId?: string };
    after?: { customerId?: string };
    reason?: string | null;
  };
  const customerId = (first?.meta as M | null)?.before?.customerId ?? null;
  if (customerId && customerId === (row.meta as M | null)?.after?.customerId) return null;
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
