import { InvoiceStatus } from "@prisma/client";

/**
 * W-1901 (owner 2026-12-10, "Hide it from the customer"): a DRAFT voided before it was ever issued does not exist
 * for the buyer, exactly like the DRAFT itself (#2142 N1). THE one predicate, read by the buyer list and detail.
 *
 * Hidden only when ALL hold: status VOID, sentAt null, viewedAt null, and the latest `invoice.voided` audit row
 * (written in the void's own transaction, invoice-void-tx.ts) says it was a DRAFT before the void. Columns alone are
 * not enough: imported and opening invoices are created non-DRAFT with sentAt null and ARE shown to buyers
 * (import.service.ts, legacy-import/post/opening-poster.ts). A void with no audit row (before W-1504 PR-2) stays
 * visible, which is today's behaviour: the failure direction is "shown".
 *
 * AuditLog has no FK to Invoice, so this is two reads, both bounded: the VOID candidates of one customer (or one
 * id), then their audit rows by entityId (AuditLog is indexed on [tenantId] and [entityType, entityId]).
 */
type VisibilityDb = {
  invoice: { findMany(args: any): PromiseLike<any[]> };
  auditLog: { findMany(args: any): PromiseLike<any[]> };
};

export async function neverIssuedVoidIds(
  db: VisibilityDb,
  scope: { customerId: string } | { id: string },
): Promise<Set<string>> {
  const candidates = await db.invoice.findMany({
    where: { ...scope, status: InvoiceStatus.VOID, sentAt: null, viewedAt: null },
    select: { id: true },
  });
  if (candidates.length === 0) return new Set();
  const rows = await db.auditLog.findMany({
    where: {
      action: "invoice.voided",
      entityType: "invoice",
      entityId: { in: candidates.map((c) => c.id) },
    },
    select: { entityId: true, meta: true },
    orderBy: { createdAt: "desc" },
  });
  const latest = new Map<string, string | undefined>();
  for (const r of rows) {
    if (!latest.has(r.entityId)) latest.set(r.entityId, r.meta?.before?.status);
  }
  return new Set(
    [...latest].filter(([, before]) => before === InvoiceStatus.DRAFT).map(([id]) => id),
  );
}
