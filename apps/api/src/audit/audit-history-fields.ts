import type { AuditArea, AuditRef, AuditSnapshot, AuditVia } from "@routeflow/types";
import {
  AUDIT_EVENT_REGISTRY,
  AUDIT_VIA_VALUES,
  type AuditEventRule,
} from "./audit-event-registry";
import { LEGACY_AUDIT_ADAPTERS, legacyAdapterFor } from "./audit-legacy-adapters";

/**
 * W-1504 PR-7a (R12): how one stored `AuditLog` row becomes the fields of a History line. A v1 row (`meta.v === 1` on
 * its registered `(entityType, action)`, written by `writeAuditEvent`) is returned as stored. Any other row is a
 * "Changed" line with no values (its registry label when the action is registered): a row of unknown shape is never
 * trusted, unless PR-7b's adapter for its stored `(entityType, action)` maps the meta keys its writer is known to store.
 */
export type StoredAuditRow = {
  id: string;
  createdAt: Date;
  userId: string | null;
  impersonatedBy: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  meta: unknown;
};

export type HistoryFields = {
  label: string;
  area: AuditArea | null;
  via: AuditVia | null;
  before: AuditSnapshot | null;
  after: AuditSnapshot | null;
  reason: string | null;
  refs: AuditRef[];
  legacy: boolean;
};

/** The request interceptor's rows (`POST /api/v1/...`): request logs, never History. */
export const INTERCEPTOR_VERBS = ["POST ", "PUT ", "PATCH ", "DELETE "] as const;
export const isInterceptorAction = (action: string): boolean =>
  INTERCEPTOR_VERBS.some((v) => action.startsWith(v));

type Meta = Record<string, unknown>;
const obj = (v: unknown): Meta | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Meta) : null;
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const refOf = (v: unknown): AuditRef[] => {
  const o = obj(v);
  const type = text(o?.type);
  const id = text(o?.id);
  if (!type || !id) return [];
  const label = text(o?.label);
  return [label ? { type, id, label } : { type, id }];
};

/** Registry rows by their STORED `(entityType, action)` pair (unique: `auditRegistryProblems`). */
const RULES = Object.values(AUDIT_EVENT_REGISTRY as Record<string, AuditEventRule>);
const BY_STORED = new Map(RULES.map((r) => [`${r.entityType}\u0000${r.action}`, r]));
const VIA = new Set<string>(AUDIT_VIA_VALUES);

const CHANGED: HistoryFields = {
  label: "Changed",
  area: null,
  via: null,
  before: null,
  after: null,
  reason: null,
  refs: [],
  legacy: true,
};

export function toHistoryFields(row: StoredAuditRow): HistoryFields {
  const rule = BY_STORED.get(`${row.entityType}\u0000${row.action}`);
  const m = obj(row.meta);
  if (!rule || m?.v !== 1) {
    const adapter = legacyAdapterFor(row.action, row.entityType);
    const base = rule ? { ...CHANGED, label: rule.label, area: rule.area } : CHANGED;
    if (!adapter) return base;
    const mapped = adapter.map(m ?? {});
    return {
      ...base,
      label: mapped.label ?? rule?.label ?? adapter.label,
      area: rule?.area ?? adapter.area,
      before: mapped.before ?? null,
      after: mapped.after ?? null,
      reason: mapped.reason ?? null,
      refs: mapped.refs ?? [],
    };
  }
  return {
    label: rule.label,
    area: rule.area,
    via: typeof m.via === "string" && VIA.has(m.via) ? (m.via as AuditVia) : null,
    before: obj(m.before),
    after: obj(m.after),
    reason: text(m.reason),
    refs: Array.isArray(m.refs) ? m.refs.flatMap(refOf) : [],
    legacy: false,
  };
}

/** The stored actions the Activity feed reads: every registry row's and every legacy adapter's (one area's when asked). */
export function auditReadableActions(area?: AuditArea): string[] {
  const legacy = Object.entries(LEGACY_AUDIT_ADAPTERS)
    .filter(([, a]) => !area || a.area === area)
    .map(([action]) => action);
  const registered = RULES.filter((r) => !area || r.area === area).map((r) => r.action);
  return [...new Set([...registered, ...legacy])].sort();
}
