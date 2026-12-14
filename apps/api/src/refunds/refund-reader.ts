/**
 * SA-1552 PR1: the ONE reader of `CustomerRefund` (the writer reads its own rows under its locks). Money-out readers
 * (refund history, cash flow, the day-close fold) move here in PR2; net sales, tax and stock never import it. Every read
 * is scoped by `tenantId`, a required parameter with no default.
 */

/** A refund row of this tenant, or null (another tenant's id reads as missing). */
export async function readRefundById(db: any, tenantId: string, id: string): Promise<any> {
  return db.customerRefund.findFirst({ where: { id, tenantId } });
}

/** The row a retry's key claimed (a replay), or null. */
export async function readRefundByKey(
  db: any,
  tenantId: string,
  idempotencyKey: string,
): Promise<any> {
  return db.customerRefund.findFirst({ where: { tenantId, idempotencyKey } });
}

/**
 * The PAID refunds drawn from these advances, as ids in id order. Only PAID rows moved money: a REQUESTED row reserves
 * nothing. The kept-credit set reader lists them so a receipt's undo sees every spend of its credit (W-1899).
 */
export async function paidRefundIdsOfAdvances(
  db: any,
  tenantId: string,
  advanceIds: ReadonlyArray<string>,
): Promise<string[]> {
  if (advanceIds.length === 0) return [];
  return (await paidRefundsOfAdvances(db, tenantId, advanceIds)).map((r) => r.id);
}

/** The same rows with the advance each drew from and how much: the frozen-credit figure subtracts them (W-2034). */
export async function paidRefundsOfAdvances(
  db: any,
  tenantId: string,
  advanceIds: ReadonlyArray<string>,
): Promise<Array<{ id: string; advancePaymentId: string; amount: unknown }>> {
  return db.customerRefund.findMany({
    where: { tenantId, advancePaymentId: { in: [...advanceIds] }, status: "PAID" },
    select: { id: true, advancePaymentId: true, amount: true },
    orderBy: { id: "asc" },
  });
}
