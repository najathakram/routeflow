import { ADMIN_AUDIT_ENTITY, AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { validateBillingStart } from "./catchup-markers";

/**
 * AUTOPAY-1 PR-N1: who RouteFlow prompts for a card by email (also read by PR-I, so a business never gets a card
 * prompt and a bank-transfer invoice together).
 * - Tier A, live: the business's LATEST billing-start marker (the owner's typed-back act) is valid and was written on
 *   or after PAYMENT_NOTICE_OWNER_START_SINCE. Interim: removed at H2, when Tier B is on.
 * - Tier B, dark: every other business, only while PlatformConfig `billing.paymentNotices` reads the literal "on".
 */
export const PAYMENT_NOTICE_OWNER_START_SINCE = new Date("2026-11-30T00:00:00Z");
export const PAYMENT_NOTICES_FLAG_KEY = "billing.paymentNotices";

/** Only the literal "on" (trimmed, any case); a missing row, any other value or a read error is OFF. */
export async function paymentNoticesOn(prisma: any): Promise<boolean> {
  try {
    const rows: { value: string }[] = await prisma.$queryRaw`
      SELECT value FROM "PlatformConfig" WHERE key = ${PAYMENT_NOTICES_FLAG_KEY} LIMIT 1
    `;
    return rows[0]?.value?.trim().toLowerCase() === "on";
  } catch {
    return false;
  }
}

/** Tier A: tenants whose latest billing-start marker is valid and was written on or after `since`. */
export async function ownerStartedTenants(
  prisma: any,
  since: Date = PAYMENT_NOTICE_OWNER_START_SINCE,
): Promise<Set<string>> {
  const rows: { tenantId: string; createdAt: Date; meta: Record<string, unknown> | null }[] =
    await prisma.auditLog.findMany({
      where: {
        entityType: ADMIN_AUDIT_ENTITY,
        action: AdminAuditAction.TENANT_BILLING_START_OVERRIDE,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { tenantId: true, createdAt: true, meta: true },
    });
  const latest = new Map(rows.map((r) => [r.tenantId, r]));
  const out = new Set<string>();
  for (const [tenantId, r] of latest) {
    const raw = r.meta?.billingStart;
    const start = typeof raw === "string" ? new Date(raw) : null;
    if (r.createdAt >= since && validateBillingStart(start && !isNaN(+start) ? start : null).ok) {
      out.add(tenantId);
    }
  }
  return out;
}
