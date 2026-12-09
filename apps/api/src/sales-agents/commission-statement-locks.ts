import type { Prisma } from "@prisma/client";

/**
 * W-1888: row-lock one commission statement for the rest of the caller's transaction. Every writer of
 * an EXISTING statement (approve, void, record payout) takes this as its FIRST query, before it reads the
 * statement or its payouts, so every guard value (status, already paid, accrual state) is read under the
 * lock; without it two payouts both read the same "already paid" and both commit (2400 paid on a 1200
 * statement) and `paidAmount` is a lost update (L-301).
 *
 * Lock order on the statements path: CommissionStatement first, then accruals, expense, payout. This is
 * NOT part of ROW_LOCK_ORDER (common/db-locks.ts): no commission path touches those tables in the same
 * transaction. The tenant predicate is required on the raw statement (the tenant extension does not
 * rewrite raw SQL), and a missing tenant fails closed: `"tenantId" = NULL` matches nothing, which would
 * lock nothing. A row count of 0 is not an error here: the tenant-scoped read that follows 404s.
 */
export async function lockCommissionStatement(
  tx: Prisma.TransactionClient,
  tenantId: string | null,
  id: string,
): Promise<void> {
  if (!tenantId) {
    throw new Error("lockCommissionStatement needs a tenant: refusing to lock nothing");
  }
  await tx.$executeRaw`SELECT id FROM "CommissionStatement" WHERE id = ${id} AND "tenantId" = ${tenantId} FOR UPDATE`;
}
