/**
 * Shared bounded-delete loop for the retention crons: `findIds` returns at most one batch of ids (a `take`), `deleteIds`
 * deletes exactly those, repeat until a select comes back empty. Returns the number of rows deleted.
 * The caller owns the `where` (and the `tenantId` on every statement); this only owns the loop.
 */
export async function deleteInBatches(
  findIds: () => Promise<Array<{ id: string }>>,
  deleteIds: (ids: string[]) => Promise<{ count: number }>,
): Promise<number> {
  let total = 0;
  for (;;) {
    const rows = await findIds();
    if (rows.length === 0) return total;
    const res = await deleteIds(rows.map((r) => r.id));
    total += res.count;
  }
}

/**
 * Cron loop over every tenant (no ambient tenant): runs `fn` for each id and sums the counts; a failure for one
 * tenant goes to `onError` and never stops the others.
 */
export async function forEachTenantSafely(
  tenants: Array<{ id: string }>,
  fn: (tenantId: string) => Promise<number>,
  onError: (err: unknown) => void,
): Promise<number> {
  let total = 0;
  for (const { id } of tenants) {
    try {
      total += await fn(id);
    } catch (err) {
      onError(err);
    }
  }
  return total;
}
