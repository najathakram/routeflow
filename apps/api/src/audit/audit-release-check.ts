import { AUDIT_EVENT_REGISTRY, type AuditEventRule } from "./audit-event-registry";

/**
 * W-1504 T25 (the success signal): after each `live` registry action has been run once on a `qa-audit-<run>` business,
 * every one of them has at least one v1 envelope row there. The count is one read-only grouped query
 * (`AUDIT_RELEASE_COUNT_SQL`); this file turns its rows into the report. `scripts/audit-release-check.ts` runs it.
 */
export const AUDIT_RELEASE_COUNT_SQL = `SELECT "entityType", "action", COUNT(*)::int AS "count"
  FROM "AuditLog"
  WHERE "tenantId" = $1 AND "meta"->>'v' = '1'
  GROUP BY "entityType", "action"`;

export type ReleaseCountRow = { entityType: string; action: string; count: number };
export type ReleaseLine = { id: string; entityType: string; action: string; count: number };

/** One line per `live` registry row, in registry order; `missing` lists the ids with no envelope row. */
export function auditReleaseReport(rows: readonly ReleaseCountRow[]): {
  lines: ReleaseLine[];
  missing: string[];
} {
  const counts = new Map(rows.map((r) => [`${r.entityType}\u0000${r.action}`, r.count]));
  const lines = Object.entries(AUDIT_EVENT_REGISTRY as Record<string, AuditEventRule>)
    .filter(([, r]) => r.status === "live")
    .map(([id, r]) => ({
      id,
      entityType: r.entityType,
      action: r.action,
      count: counts.get(`${r.entityType}\u0000${r.action}`) ?? 0,
    }));
  return { lines, missing: lines.filter((l) => l.count === 0).map((l) => l.id) };
}
