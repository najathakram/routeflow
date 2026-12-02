import type { AuditArea, AuditRef, AuditSnapshot, AuditVia } from "@routeflow/types";
import {
  AUDIT_EVENT_REGISTRY,
  AUDIT_VIA_VALUES,
  type AuditEventRule,
} from "./audit-event-registry";

/**
 * W-1504 PR-7a (R12): how one stored `AuditLog` row becomes the fields of a History line. A v1 row (`meta.v === 1` on
 * its registered `(entityType, action)`, written by `writeAuditEvent`) is returned as stored. Any other row is a
 * "Changed" line with no values (its registry label when the action is registered): a row of unknown shape is never
 * trusted. PR-7b maps the pre-v1 actions' known meta keys through one adapter each.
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
  if (!rule) return CHANGED;
  if (m?.v !== 1) return { ...CHANGED, label: rule.label, area: rule.area };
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

/** The stored actions the Activity feed reads: every registry row's (one area's when asked). */
export function auditReadableActions(area?: AuditArea): string[] {
  return [...new Set(RULES.filter((r) => !area || r.area === area).map((r) => r.action))].sort();
}
