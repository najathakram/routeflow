import { BadRequestException } from "@nestjs/common";
import type { AuditRef, AuditSnapshot, AuditVia } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  AUDIT_EVENT_REGISTRY,
  AUDIT_REASON_MAX,
  AUDIT_SECRET_KEYS,
  AUDIT_VIA_VALUES,
  type AuditEventId,
} from "./audit-event-registry";

/**
 * W-1504 PR-1 (R1, R2): the one writer of the v1 audit envelope. A money, permission or settings writer calls it with
 * its own transaction client, after the row lock it already takes and with `before` read inside that transaction. It
 * writes exactly one `AuditLog` row and is awaited: a refusal or a failed insert throws, so the writer's change rolls
 * back with it (a failed statement aborts a Postgres transaction anyway, so catching here would only hide that).
 *
 * Area helpers (`invoice-audit.ts`, SA-1549's coming `auditPaymentEvent`, ...) build their area's snapshot and call
 * this; nothing else writes the envelope. The request interceptor's never-throw rows are unchanged.
 */
export type AuditTx = {
  auditLog: { create(args: { data: Record<string, unknown> }): Promise<unknown> };
};

export type AuditEvent = {
  /** Explicit, never inferred: the tenant tx proxy stamps the same id, a raw client relies on this one. */
  tenantId: string;
  /** A registry id (`invoice.voided`); the stored action and entity type come from its row. */
  action: AuditEventId;
  entity: { type: string; id: string };
  /**
   * Required with no default, so the compiler finds every writer. A system writer passes
   * `{ userId: null, impersonatedBy: null, via: "SYSTEM" }`; a support session passes the platform user in
   * `impersonatedBy`.
   */
  actor: { userId: string | null; impersonatedBy: string | null; via: AuditVia };
  /** Ids, states and rounded figures only (never names); null when the record did not exist before or after. */
  before: AuditSnapshot | null;
  after: AuditSnapshot | null;
  reason?: string | null;
  refs: AuditRef[];
  /** An adopted row's old meta keys, kept so replays and the reader still find them. */
  extra?: Record<string, unknown>;
};

const SECRET = new Set(AUDIT_SECRET_KEYS.map((k) => k.toLowerCase()));
const VIA = new Set<string>(AUDIT_VIA_VALUES);

/** The first deny-listed key anywhere in a snapshot (objects and arrays, any depth, any letter case). */
function secretKeyIn(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const v of value) {
      const hit = secretKeyIn(v);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (SECRET.has(k.toLowerCase())) return k;
      const hit = secretKeyIn(v);
      if (hit) return hit;
    }
  }
  return null;
}

export async function writeAuditEvent(tx: AuditTx, ev: AuditEvent): Promise<void> {
  // L-202: no fail-open. Anything the row cannot record honestly is refused before the insert.
  const rule = Object.prototype.hasOwnProperty.call(AUDIT_EVENT_REGISTRY, ev.action)
    ? AUDIT_EVENT_REGISTRY[ev.action]
    : undefined;
  if (!rule) throw new Error(`audit: unregistered action ${String(ev.action)}`);
  if (rule.status !== "live")
    throw new Error(
      `audit: ${ev.action} is reserved for its owning lane; flip it live with its writer`,
    );
  if (rule.entityType !== ev.entity.type)
    throw new Error(`audit: ${ev.action} is for ${rule.entityType}, not ${ev.entity.type}`);
  if (!ev.tenantId || !ev.entity.id) throw new Error("audit: tenantId and entity id are required");
  if (!VIA.has(ev.actor.via))
    throw new Error(`audit: via ${String(ev.actor.via)} is not an AUDIT_VIA value`);

  const reason = ev.reason?.trim() ? ev.reason.trim().slice(0, AUDIT_REASON_MAX) : null;
  if (rule.reason === "required" && !reason)
    throw new BadRequestException({
      code: API_ERROR_CODES.AUDIT_REASON_REQUIRED,
      message: "Add a reason for this change.",
    });

  const secret = secretKeyIn(ev.before) ?? secretKeyIn(ev.after);
  if (secret) throw new Error(`audit: ${ev.action} snapshot holds the secret key "${secret}"`);

  await tx.auditLog.create({
    data: {
      tenantId: ev.tenantId,
      userId: ev.actor.userId,
      impersonatedBy: ev.actor.impersonatedBy,
      action: rule.action,
      entityType: rule.entityType,
      entityId: ev.entity.id,
      meta: {
        v: 1,
        via: ev.actor.via,
        before: ev.before,
        after: ev.after,
        reason,
        refs: ev.refs,
        ...(ev.extra ? { extra: ev.extra } : {}),
      },
    },
  });
}
