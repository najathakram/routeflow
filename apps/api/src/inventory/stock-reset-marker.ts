/**
 * Row 562 S2b (decision 2026-12-10, C1 / R2): the MARKER of a stock reset. A reset is a pre-filled count session, and
 * the count engine must tell it from a person's own count without a migration. The honest field is the AuditLog row
 * `stock-count.reset.started` (entityType "stock-count", entityId = the session id), written in the SAME transaction
 * as the session create (`createResetSession`), so no reset session exists without it and it never appears later.
 *
 * A marked session is locked: the amend, a line edit, a line remove, a discard and the routed commit all answer
 * 409 RESET_COUNT_LOCKED through `refuseIfResetSession`. Only the reset service finishes or discards one, through the
 * unrouted engine entry `commitResetSession` and `discardUnfinishedSeed`.
 */
import { ConflictException } from "@nestjs/common";
import type { StockResetScope, StockResetTarget } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";

/** The audit action written with the session create; its presence is what makes a session a reset. */
export const STOCK_RESET_STARTED_ACTION = "stock-count.reset.started";

/** The audit action written with the commit's CAS (SA-794 CH2); the preview reads the latest one. */
export const STOCK_RESET_COMMITTED_ACTION = "stock-count.reset.committed";

/** The stored `AuditLog.entityType` of both rows. */
export const STOCK_RESET_ENTITY_TYPE = "stock-count";

/** What the engine and the reset service read back from the marker row (every field but the id may be absent). */
export interface ResetMarker {
  sessionId: string;
  scope: StockResetScope | null;
  target: StockResetTarget | null;
  includeInactive: boolean;
  reason: string | null;
  /** sha256 of the canonical request body (scope, target, includeInactive, reason, previewToken). */
  bodyHash: string | null;
}

/** The slice of a tenant-scoped client the marker read needs: `forTenant()` or a tenant transaction. */
export interface MarkerDb {
  auditLog: { findFirst(args: any): Promise<any> };
}

/** Reads the marker of `sessionId`, or null for a session that is not a reset. Tenant-scoped on the (entityType, entityId) index. */
export async function readResetMarker(
  db: MarkerDb,
  tenantId: string | null | undefined,
  sessionId: string,
): Promise<ResetMarker | null> {
  const row = await db.auditLog.findFirst({
    where: {
      ...(tenantId ? { tenantId } : {}),
      entityType: STOCK_RESET_ENTITY_TYPE,
      entityId: sessionId,
      action: STOCK_RESET_STARTED_ACTION,
    },
    select: { meta: true },
  });
  if (!row) return null;
  const meta = (row.meta ?? {}) as { after?: Record<string, any> | null; reason?: unknown };
  const after = meta.after ?? {};
  return {
    sessionId,
    scope: after.scope ?? null,
    target: after.target ?? null,
    includeInactive: after.includeInactive === true,
    reason: typeof meta.reason === "string" ? meta.reason : null,
    bodyHash: typeof after.bodyHash === "string" ? after.bodyHash : null,
  };
}

/** The 409 every locked door answers for a marked session. Nothing was written. */
export function resetCountLocked(): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.RESET_COUNT_LOCKED,
    message: "This count is part of a stock reset, so it can't be changed here.",
  });
}

/** The one helper every door of the count engine calls: a marked session is refused with 409 RESET_COUNT_LOCKED. */
export async function refuseIfResetSession(
  db: MarkerDb,
  tenantId: string | null | undefined,
  sessionId: string,
): Promise<void> {
  if (await readResetMarker(db, tenantId, sessionId)) throw resetCountLocked();
}
