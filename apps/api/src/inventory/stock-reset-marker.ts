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
import type { Prisma } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { StockResetScope, StockResetTarget } from "@routeflow/types";
import { writeAuditEvent, type AuditTx } from "../audit/audit-event";
import { auditActorOf } from "../audit/request-actor";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { effectiveUnitCost } from "./effective-unit-cost";

/** The audit action written with the session create; its presence is what makes a session a reset. */
export const STOCK_RESET_STARTED_ACTION = "stock-count.reset.started" as const;

/** The audit action written with the commit's CAS (SA-794 CH2); the preview reads the latest one. */
export const STOCK_RESET_COMMITTED_ACTION = "stock-count.reset.committed" as const;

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

/** The slice of a tenant transaction `writeResetCommitted` reads the movements and costs through. */
export type ResetCommittedTx = AuditTx & {
  stockMovement: { findMany(args: any): Promise<any[]> };
  product: { findMany(args: any): Promise<any[]> };
};

const num = (v: Prisma.Decimal | number | string | null | undefined) => Number(v ?? 0);

/**
 * R5: the `stock-count.reset.committed` row, written by the commit's CAS transaction (`tx`), never after it. Its figures
 * come from the movements the reset wrote (by reference: quantity, stockAfter, avgCostAfter), priced with
 * `effectiveUnitCost` and rounded with `roundMoney`; a movement with no known cost is counted, never priced at 0.
 * Throws on any failure, so the CAS in the same transaction rolls back with it.
 */
export async function writeResetCommitted(
  tx: ResetCommittedTx,
  args: {
    tenantId: string;
    sessionId: string;
    reference: string;
    user: { sub: string; role?: string | null; impersonatedBy?: string | null };
    marker: ResetMarker;
    skipped: number;
  },
): Promise<void> {
  const moves = await tx.stockMovement.findMany({
    where: { tenantId: args.tenantId, reference: args.reference, type: "ADJUSTMENT" },
    select: { productId: true, quantity: true, stockAfter: true, avgCostAfter: true },
  });
  const products = moves.length
    ? await tx.product.findMany({
        where: { id: { in: moves.map((m) => m.productId) } },
        select: { id: true, costingMethod: true, standardCost: true },
      })
    : [];
  const byId = new Map(products.map((p) => [p.id, p]));
  let added = 0;
  let removed = 0;
  let before = 0;
  let after = 0;
  let missingCostCount = 0;
  for (const m of moves) {
    const q = num(m.quantity);
    if (q > 0) added += q;
    else removed -= q;
    const p = byId.get(m.productId);
    const cost = p ? effectiveUnitCost({ ...p, averageCost: m.avgCostAfter }) : null;
    if (cost == null) {
      missingCostCount++;
      continue;
    }
    after += num(m.stockAfter) * cost;
    before += (num(m.stockAfter) - q) * cost;
  }
  await writeAuditEvent(tx, {
    tenantId: args.tenantId,
    action: "stock-count.reset.committed",
    entity: { type: STOCK_RESET_ENTITY_TYPE, id: args.sessionId },
    actor: auditActorOf(args.user),
    before: { valueBefore: roundMoney(before) },
    after: {
      scope: args.marker.scope,
      target: args.marker.target,
      includeInactive: args.marker.includeInactive,
      changed: moves.length,
      unitsAdded: Math.round(added * 1000) / 1000,
      unitsRemoved: Math.round(removed * 1000) / 1000,
      valueAfter: roundMoney(after),
      missingCostCount,
      skipped: args.skipped,
    },
    reason: args.marker.reason,
    refs: [{ type: STOCK_RESET_ENTITY_TYPE, id: args.sessionId }],
  });
}

/** The 409 for a reset with this request id that is still running (a double click, a second tab). */
export function resetInProgress(sessionId: string): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.RESET_IN_PROGRESS,
    message: "This reset is still running. Wait a moment and check the result.",
    sessionId,
  });
}

/** The 409 for a request id that does not name this exact reset. `nothingChanged`: no stock moved under that id. */
export function resetRequestIdTaken(nothingChanged: boolean): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.RESET_REQUEST_ID_TAKEN,
    message: "This reset request id was already used. Start the reset again.",
    nothingChanged,
  });
}

/**
 * The ONE writer of the marker row (pinned in `stock-reset-marker.spec.ts`). It runs in the SAME transaction as the
 * session create (`InventoryService.createResetSession`, the engine's one StockCountSession creator), so a reset session
 * never exists unmarked and a marker never exists without its session.
 */
export async function writeResetStarted(
  tx: AuditTx,
  args: {
    sessionId: string;
    tenantId: string;
    user: { sub: string; role?: string | null; impersonatedBy?: string | null };
    scope: StockResetScope;
    target: StockResetTarget;
    includeInactive: boolean;
    reason: string;
    bodyHash: string;
  },
): Promise<void> {
  await writeAuditEvent(tx, {
    tenantId: args.tenantId,
    action: STOCK_RESET_STARTED_ACTION,
    entity: { type: STOCK_RESET_ENTITY_TYPE, id: args.sessionId },
    actor: auditActorOf(args.user),
    before: null,
    after: {
      scope: args.scope,
      target: args.target,
      includeInactive: args.includeInactive,
      bodyHash: args.bodyHash,
    },
    reason: args.reason,
    refs: [{ type: STOCK_RESET_ENTITY_TYPE, id: args.sessionId }],
  });
}
