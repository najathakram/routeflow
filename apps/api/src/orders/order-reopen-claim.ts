import { ConflictException } from "@nestjs/common";
import { OrderStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { reopenTarget } from "./offline/reopen-target";
import { assertCreditKeyCurrent } from "./credit-sites";

/**
 * W-3626: what the restore of a voided sale adds to `reopenOrder`. Called before the order's own questions, to ask its
 * own, with the `lines` to judge when the void recorded which come back; `before` runs first in the transaction (its
 * locks, and those lines again), `after` last. All of it commits or none.
 */
export type AskRestore = () => Promise<{
  lines?: string[];
  before(tx: any): Promise<{ id: { in: string[] } } | undefined>;
  after(tx: any): Promise<void>;
}>;

/**
 * B695: the reopen's claim, the first statements of its stock tx. Lock the Order row FOR UPDATE (the house
 * order's domain row, exactly as the cancel does in order-cancel-tx.ts, BEFORE any Product lock the re-booking
 * takes), then compare-and-set CANCELLED -> `target` on the locked row. Only the caller whose update counts a
 * row goes on to re-read the cancelled lines and re-book their stock; a second concurrent reopen waits on the
 * lock, finds the order already reopened, and gets the coded 409 the cancel and edit paths give a lost race.
 * Without the claim both callers read the same CANCELLED lines and each booked them (stock short by the lines'
 * quantity, a second UNCANCEL movement).
 *
 * SA-1134 R-1: `target` is PENDING, or DRAFT for an order holding an open gate flag (`reopenTarget`). It was read
 * before the restriction check, outside this lock, so it is read again here under it: a target that moved since
 * (a flag resolved, so a DRAFT target would now be wrong the other way round) is the same 409, never a claim.
 */
export async function claimReopenInTx(
  tx: any,
  id: string,
  target: OrderStatus,
  user: JwtPayload | undefined,
  /** W-1963 C4: the customer the reopen's credit lock was taken for (reads nothing when no lock was taken). */
  creditCustomerId?: string,
): Promise<void> {
  await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`;
  const changed = () =>
    new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: "The order changed while it was being reopened — review it and try again.",
    });
  if ((await reopenTarget(tx, id)) !== target) throw changed();
  if (creditCustomerId) await assertCreditKeyCurrent(tx, id, creditCustomerId);
  const claimed = await tx.order.updateMany({
    where: { id, status: OrderStatus.CANCELLED },
    data: { status: target },
  });
  if (claimed.count === 0) throw changed();
  // SA-1136 W-2: the reopen is recorded in the same tx, so the newest cancelled-or-reopened row always describes the
  // current cancel episode (or says that the episode was not recorded). The loser above wrote nothing.
  const { tenantId } = await tx.order.findUnique({ where: { id }, select: { tenantId: true } });
  await tx.auditLog.create({
    data: {
      tenantId,
      userId: user?.sub ?? null,
      impersonatedBy: user?.impersonatedBy ?? null,
      action: AUDIT_ACTIONS.ORDER_REOPENED,
      entityType: "Order",
      entityId: id,
      meta: { toStatus: target },
    },
  });
}
