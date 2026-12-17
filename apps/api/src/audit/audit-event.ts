import { BadRequestException } from "@nestjs/common";
import type { AuditRef, AuditSnapshot, AuditVia } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { SECRET_KEYS } from "../system-config/secret-keys";
import {
  AUDIT_EVENT_REGISTRY,
  AUDIT_REASON_MAX,
  AUDIT_SECRET_EXACT_KEYS,
  AUDIT_SECRET_WORDS,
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
 *
 * Caps on what is stored: the meta (before, after, refs, extra) is walked to `AUDIT_META_MAX_DEPTH` levels and
 * `AUDIT_META_MAX_NODES` values, a reason is cut at `AUDIT_REASON_MAX`, and a secret setting keeps no value and an extra of only `{ key, changed }`.
 */
export type AuditTx = {
  auditLog: { create(args: { data: Record<string, unknown> }): Promise<unknown> };
  /** An interactive transaction client omits `$connect`; the global client has it, so it does not compile here. */
  $connect?: never;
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

const VIA = new Set<string>(AUDIT_VIA_VALUES);
const SECRET_EXACT = new Set<string>(AUDIT_SECRET_EXACT_KEYS);

/** The stored meta is walked to at most this depth (below the envelope root); deeper, or a cycle, is refused. */
export const AUDIT_META_MAX_DEPTH = 8;
/** ... and at most this many values in all; more is refused. */
export const AUDIT_META_MAX_NODES = 2000;

/** Lowercased, with `_`, `-` and `.` removed: `Client_Secret`, `client.secret` and `clientSecret` are one name. */
const normalise = (name: string) => name.toLowerCase().replace(/[_.-]/g, "");

function namesCredential(name: string): boolean {
  const n = normalise(name);
  return SECRET_EXACT.has(n) || AUDIT_SECRET_WORDS.some((w) => n.includes(w));
}

/** A `{ key }` object may name a secret setting (that it changed); it may not carry anything beside it. */
const KEY_ONLY = new Set(["key", "changed"]);

/**
 * The one scan of everything the row stores: before, after, extra and refs, at any depth. Throws on a credential-named
 * key, on a `{ key, ... }` object whose key names a credential and still carries a value, and on a meta deeper or larger
 * than the caps (so a cycle or a runaway snapshot is refused, never walked forever).
 */
function scanMeta(action: string, meta: unknown): void {
  let nodes = 0;
  const walk = (value: unknown, depth: number): void => {
    if (++nodes > AUDIT_META_MAX_NODES) throw new Error(`audit: ${action} meta is too large`);
    if (value === null || typeof value !== "object") return;
    if (depth > AUDIT_META_MAX_DEPTH) throw new Error(`audit: ${action} meta is too deep`);
    if (Array.isArray(value)) {
      for (const v of value) walk(v, depth + 1);
      return;
    }
    const entries = Object.entries(value);
    for (const [k, v] of entries) {
      if (namesCredential(k)) throw new Error(`audit: ${action} meta holds the secret key "${k}"`);
      if (
        k === "key" &&
        typeof v === "string" &&
        namesCredential(v) &&
        entries.some(([other]) => !KEY_ONLY.has(other))
      )
        throw new Error(`audit: ${action} meta holds the value of the secret key "${v}"`);
      walk(v, depth + 1);
    }
  };
  walk(meta, 0);
}

/** The settings key a SystemConfig snapshot names (`{ key }`), when it is one of the encrypted secret settings. */
function secretSettingKey(snapshot: AuditSnapshot | null): string | null {
  const key = snapshot?.key;
  return typeof key === "string" && SECRET_KEYS.has(key) ? key : null;
}

/**
 * A secret setting (SystemConfig's `SECRET_KEYS`: the entity id, or a `{ key }` snapshot) records only that it
 * changed: `{ key }` before and `{ key, changed: true }` after, and an `extra` cut to `{ key, changed }`; never a value.
 */
function settingSnapshots(
  entityType: string,
  ev: AuditEvent,
): Pick<AuditEvent, "before" | "after" | "extra"> {
  if (entityType !== "SystemConfig") return { before: ev.before, after: ev.after, extra: ev.extra };
  const key = SECRET_KEYS.has(ev.entity.id)
    ? ev.entity.id
    : (secretSettingKey(ev.before) ?? secretSettingKey(ev.after));
  if (!key) return { before: ev.before, after: ev.after, extra: ev.extra };
  const kept = Object.entries(ev.extra ?? {}).filter(([k]) => KEY_ONLY.has(k));
  return {
    before: { key },
    after: { key, changed: true },
    extra: kept.length ? Object.fromEntries(kept) : undefined,
  };
}

/**
 * The ONE "a reason is required here" check for a staff door (W-1504 Flip): blank or whitespace counts as none. The
 * registry rows stay `optional` so system writers (order cancel, corrections, reissue, the cascade note void) pass
 * with no reason; the doors that require one are pinned by `reason-doors.spec.ts`.
 */
export function assertReasonGiven(reason: string | undefined | null): void {
  if (reason?.trim()) return;
  throw new BadRequestException({
    code: API_ERROR_CODES.AUDIT_REASON_REQUIRED,
    message: "Add a reason for this change.",
  });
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

  const { before, after, extra } = settingSnapshots(rule.entityType, ev);
  const meta = {
    v: 1,
    via: ev.actor.via,
    before,
    after,
    reason,
    refs: ev.refs,
    ...(extra ? { extra } : {}),
  };
  // Nothing reaches the row unscanned: the scan reads the exact object that is stored.
  scanMeta(ev.action, meta);

  await tx.auditLog.create({
    data: {
      tenantId: ev.tenantId,
      userId: ev.actor.userId,
      impersonatedBy: ev.actor.impersonatedBy,
      action: rule.action,
      entityType: rule.entityType,
      entityId: ev.entity.id,
      meta,
    },
  });
}
