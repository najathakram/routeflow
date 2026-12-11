/**
 * W-1949: reading a customer move back from its audit row (`invoice.customer-changed`, written by `InvoiceCustomerMove`
 * with `before.customerId`, `after.customerId`, and `extra.paidBy` / `extra.undoOf` on a PAID move). Read only: nothing
 * here writes, and the writer is not touched. Ids come from the row; names come from the customers' rows.
 */
import { INVOICE_REVISED_ACTION } from "./invoice-detail-read";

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

export type MovedFrom = { customerId: string; businessName: string };

/**
 * The invoices list's ONE audit read for a page (it replaces the list's `revisedAtByInvoice` groupBy, so `findAll` keeps its
 * pinned call count). The same filter as `revisedAtByInvoice` (`entityType`, `entityId in`, the action), with the move
 * action added when `withMoves`; `distinct` on (entityId, action) under `createdAt desc` returns the LATEST row of each,
 * so the page costs one row per invoice per action. `revisedAt` is the latest `invoice.revised` row's `createdAt`, exactly
 * the groupBy's max; a move row is never a revision. `tenantId` goes in the where when known (the tenant client adds it too).
 *
 * The name read runs only when a shown move exists (0 extra calls otherwise) and is ONE read for the whole page.
 * An invoice shows a label only when its latest move put it with its current customer and is not an Undo (an Undo
 * returns it to where it started, and A's screens get nothing new). A from-customer with no readable name shows none.
 */
export async function listAuditFacts(
  db: Db,
  tenantId: string | null,
  rows: Array<{ id: string; customerId: string }>,
  withMoves: boolean,
): Promise<{ revisedAt: Map<string, Date>; movedFrom: Map<string, MovedFrom> }> {
  const revisedAt = new Map<string, Date>();
  const movedFrom = new Map<string, MovedFrom>();
  if (!rows.length) return { revisedAt, movedFrom };
  const moves = withMoves && !!tenantId;
  const audit: Array<{ entityId: string | null; action: string; createdAt: Date; meta: unknown }> =
    await db.auditLog.findMany({
      where: {
        ...(tenantId ? { tenantId } : {}),
        entityType: "invoice",
        action: {
          in: moves ? [INVOICE_REVISED_ACTION, CUSTOMER_MOVE_ACTION] : [INVOICE_REVISED_ACTION],
        },
        entityId: { in: rows.map((r) => r.id) },
      },
      orderBy: { createdAt: "desc" },
      distinct: ["entityId", "action"],
      select: { entityId: true, action: true, createdAt: true, meta: true },
    });
  const customerOf = new Map(rows.map((r) => [r.id, r.customerId]));
  const shown: Array<[string, MoveMeta]> = [];
  for (const a of audit) {
    if (!a.entityId) continue;
    if (a.action === INVOICE_REVISED_ACTION) {
      if (!revisedAt.has(a.entityId)) revisedAt.set(a.entityId, a.createdAt);
    } else if (a.action === CUSTOMER_MOVE_ACTION) {
      const m = readMoveMeta(a.meta);
      if (m && !m.undo && m.toId === customerOf.get(a.entityId)) shown.push([a.entityId, m]);
    }
  }
  if (!shown.length) return { revisedAt, movedFrom };
  const names = await customerNames(
    db,
    tenantId as string,
    shown.map(([, m]) => m.fromId),
  );
  for (const [id, m] of shown) {
    const businessName = names.get(m.fromId);
    if (businessName) movedFrom.set(id, { customerId: m.fromId, businessName });
  }
  return { revisedAt, movedFrom };
}
