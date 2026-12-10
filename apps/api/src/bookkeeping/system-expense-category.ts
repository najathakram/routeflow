/**
 * W-1894: resolve a system ExpenseCategory for a tenant. ExpenseCategory is unique on (tenantId, name)
 * AND (tenantId, code), so a business's own category with the system name (under another code) must be
 * reused, not re-inserted. Order: by code, else by exact name, else one non-aborting
 * INSERT ... ON CONFLICT DO NOTHING (a caught P2002 would leave a transaction aborted), then re-read.
 * Tenant scoping comes from the client passed in (the tx, or `prisma.forTenant()`).
 */
export async function resolveSystemExpenseCategoryInTx(
  tx: any,
  { code, name }: { code: string; name: string },
) {
  const byCode = await tx.expenseCategory.findFirst({ where: { code } });
  if (byCode) return byCode;
  const byName = await tx.expenseCategory.findFirst({ where: { name } });
  if (byName) return byName;
  await tx.expenseCategory.createMany({
    data: [{ name, code, isCustom: false }],
    skipDuplicates: true,
  });
  return (
    (await tx.expenseCategory.findFirst({ where: { code } })) ??
    (await tx.expenseCategory.findFirst({ where: { name } })) ??
    null
  );
}
