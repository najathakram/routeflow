/**
 * W-1949: reading a customer move back from its audit row (`invoice.customer-changed`, written by `InvoiceCustomerMove`
 * with `before.customerId`, `after.customerId`, and `extra.paidBy` / `extra.undoOf` on a PAID move). Read only: nothing
 * here writes, and the writer is not touched. Ids come from the row; names come from the customers' rows.
 */
export const CUSTOMER_MOVE_ACTION = "invoice.customer-changed";

export type MoveMeta = { fromId: string; toId: string; paidByNew: boolean; undo: boolean };

/** The ids and answers a stored move row holds, or null for a row of unknown shape. */
export function readMoveMeta(meta: unknown): MoveMeta | null {
  const m = meta as {
    before?: { customerId?: unknown };
    after?: { customerId?: unknown };
    extra?: { paidBy?: unknown; undoOf?: unknown };
  } | null;
  const fromId = m?.before?.customerId;
  const toId = m?.after?.customerId;
  if (typeof fromId !== "string" || typeof toId !== "string") return null;
  return {
    fromId,
    toId,
    paidByNew: m?.extra?.paidBy === "NEW_CUSTOMER",
    undo: typeof m?.extra?.undoOf === "string",
  };
}

/** A tenant client or the global one: only these two models are read, and every where carries `tenantId`. */
type Db = { auditLog: any; customer: any };

/** `{ id -> businessName }` for these customers: one read, tenant-scoped. */
export async function customerNames(
  db: Db,
  tenantId: string,
  ids: string[],
): Promise<Map<string, string>> {
  const want = [...new Set(ids)];
  if (!want.length) return new Map();
  const rows: Array<{ id: string; businessName: string }> = await db.customer.findMany({
    where: { tenantId, id: { in: want } },
    select: { id: true, businessName: true },
  });
  return new Map(rows.map((c) => [c.id, c.businessName]));
}

/**
 * For one page of invoices: the customer each was last moved in from. ONE audit read for the page's ids (newest first, so
 * the first row per invoice is its latest move) and ONE name read, both with `tenantId` in the where. An invoice shows a
 * label only when its latest move is the one that put it with its current customer, and is not an Undo (an Undo returns
 * it to where it started, and A's screens get nothing new). A from-customer whose name cannot be read shows no label.
 */
export async function movedFromByInvoice(
  db: Db,
  tenantId: string,
  rows: Array<{ id: string; customerId: string }>,
): Promise<Map<string, { customerId: string; businessName: string }>> {
  const out = new Map<string, { customerId: string; businessName: string }>();
  if (!rows.length) return out;
  const audit: Array<{ entityId: string | null; meta: unknown }> = await db.auditLog.findMany({
    where: {
      tenantId,
      entityType: "invoice",
      action: CUSTOMER_MOVE_ACTION,
      entityId: { in: rows.map((r) => r.id) },
    },
    orderBy: { createdAt: "desc" },
    select: { entityId: true, meta: true },
  });
  const customerOf = new Map(rows.map((r) => [r.id, r.customerId]));
  const latest = new Map<string, MoveMeta>();
  for (const a of audit) {
    if (!a.entityId || latest.has(a.entityId)) continue;
    const m = readMoveMeta(a.meta);
    if (m) latest.set(a.entityId, m);
  }
  const shown = [...latest].filter(([id, m]) => !m.undo && m.toId === customerOf.get(id));
  const names = await customerNames(
    db,
    tenantId,
    shown.map(([, m]) => m.fromId),
  );
  for (const [id, m] of shown) {
    const businessName = names.get(m.fromId);
    if (businessName) out.set(id, { customerId: m.fromId, businessName });
  }
  return out;
}
