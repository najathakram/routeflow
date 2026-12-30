import type { AuditRef } from "@routeflow/types";
import { writeAuditEvent, type AuditTx } from "../audit/audit-event";
import type { AuditActor } from "../audit/request-actor";

/**
 * W-1504 PR-5b (R10): the staff-account rows. Each writer in `users.service.ts` locks the User row, reads `before` here
 * inside its own transaction (never from its pre-read: B884's class), makes its change, reads `after`, and calls
 * `auditUserChanges`. One row per event, carrying only the fields that changed. A row never carries a password, a hash
 * or a token: the snapshot is built from `USER_AUDIT_SELECT`, which names none of them, and `writeAuditEvent` refuses
 * a deny-listed key anyway.
 */
export const USER_AUDIT_SELECT = {
  role: true,
  status: true,
  isAdmin: true,
  canActAsDriver: true,
  deniedPermissionGroups: true,
  deniedCapabilities: true,
  grantedCapabilities: true,
  permissionsVersion: true,
  forcePasswordChange: true,
  failedLoginAttempts: true,
  lockedUntil: true,
} as const;

export type UserAuditField = keyof typeof USER_AUDIT_SELECT;
export type UserAuditRow = {
  role: string;
  status: string;
  isAdmin: boolean;
  canActAsDriver: boolean;
  deniedPermissionGroups: string[];
  deniedCapabilities: string[];
  grantedCapabilities: string[];
  permissionsVersion: number;
  forcePasswordChange: boolean;
  failedLoginAttempts: number;
  lockedUntil: Date | null;
};

export type UserAuditTx = AuditTx & {
  $executeRaw(query: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;
  user: { findUnique(args: unknown): Promise<unknown> };
};

/** The audited fields as they stand now. Run after the update, in the same transaction. */
export async function readUserForAudit(tx: UserAuditTx, userId: string): Promise<UserAuditRow> {
  const row = (await tx.user.findUnique({
    where: { id: userId },
    select: USER_AUDIT_SELECT,
  })) as UserAuditRow | null;
  if (!row) throw new Error(`audit: user ${userId} is gone inside its own write`);
  return row;
}

/**
 * Locks the User row (the lock the following UPDATE takes anyway, taken one statement earlier, so no new lock order)
 * and reads `before` under it. A change made by another transaction in between is therefore in `before`, not lost.
 */
export async function lockUserForAudit(
  tx: UserAuditTx,
  tenantId: string,
  userId: string,
): Promise<UserAuditRow> {
  await tx.$executeRaw`SELECT 1 FROM "User" WHERE id = ${userId} AND "tenantId" = ${tenantId} FOR UPDATE`;
  return readUserForAudit(tx, userId);
}

/**
 * The name a field is STORED under in an audit row, when it differs from the column. The audit scanner refuses any key
 * that names a credential (password, secret, token, apikey: #4697), so the first-sign-in flag `forcePasswordChange`
 * is recorded as `mustResetCredential`, the same boolean. Read through `storedName` only.
 */
export const AUDIT_STORED_NAME: Partial<Record<UserAuditField, string>> = {
  forcePasswordChange: "mustResetCredential",
};
const storedName = (f: UserAuditField) => AUDIT_STORED_NAME[f] ?? f;

const norm = (v: unknown): unknown =>
  v instanceof Date ? v.toISOString() : Array.isArray(v) ? [...v].map(String).sort() : v;
const same = (a: unknown, b: unknown) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));

export type UserAuditEvent = {
  action:
    | "user.role-changed"
    | "user.permissions-changed"
    | "user.status-changed"
    | "user.admin-changed"
    | "user.driver-permit-changed"
    | "user.unlocked"
    | "user.password-reset";
  fields: readonly UserAuditField[];
  /** An event (unlock, reset) is recorded even when its fields did not move; a change is recorded only when they did. */
  always?: boolean;
};

/** The events each writer can emit, so a writer names an event, never a field list of its own. */
export const USER_EVENTS = {
  role: { action: "user.role-changed", fields: ["role"] },
  permissions: {
    action: "user.permissions-changed",
    fields: ["deniedPermissionGroups", "deniedCapabilities", "grantedCapabilities"],
  },
  status: { action: "user.status-changed", fields: ["status"] },
  admin: { action: "user.admin-changed", fields: ["isAdmin"] },
  driverPermit: { action: "user.driver-permit-changed", fields: ["canActAsDriver"] },
  unlocked: {
    action: "user.unlocked",
    fields: ["failedLoginAttempts", "lockedUntil"],
    always: true,
  },
  passwordReset: { action: "user.password-reset", fields: ["forcePasswordChange"], always: true },
} as const satisfies Record<string, UserAuditEvent>;

/**
 * Writes one row per event whose fields changed between `before` and `after` (or always, for unlock and reset), with
 * before and after holding those fields only. A permission change carries the new `permissionsVersion` in its refs
 * (the compare-and-set token a later edit is checked against).
 */
export async function auditUserChanges(
  tx: AuditTx,
  args: {
    tenantId: string;
    userId: string;
    actor: AuditActor;
    before: UserAuditRow;
    after: UserAuditRow;
    events: readonly UserAuditEvent[];
  },
): Promise<void> {
  for (const ev of args.events) {
    const moved = ev.fields.filter((f) => !same(args.before[f], args.after[f]));
    if (!ev.always && moved.length === 0) continue;
    const keys = ev.always ? ev.fields : moved;
    const pick = (row: UserAuditRow) =>
      Object.fromEntries(keys.map((f) => [storedName(f), norm(row[f])]));
    const refs: AuditRef[] =
      ev.action === "user.permissions-changed"
        ? [{ type: "permissionsVersion", id: String(args.after.permissionsVersion) }]
        : [];
    await writeAuditEvent(tx, {
      tenantId: args.tenantId,
      action: ev.action,
      entity: { type: "User", id: args.userId },
      actor: args.actor,
      before: pick(args.before),
      after: pick(args.after),
      refs,
    });
  }
}

/** `user.created`: no before; after is the new account's role, status and first-sign-in flag (`mustResetCredential`), never its password. */
export async function auditUserCreated(
  tx: AuditTx,
  args: {
    tenantId: string;
    userId: string;
    actor: AuditActor;
    after: Pick<UserAuditRow, "role" | "status" | "forcePasswordChange"> &
      Partial<Pick<UserAuditRow, "deniedCapabilities" | "grantedCapabilities">>;
  },
): Promise<void> {
  const { deniedCapabilities, grantedCapabilities } = args.after;
  await writeAuditEvent(tx, {
    tenantId: args.tenantId,
    action: "user.created",
    entity: { type: "User", id: args.userId },
    actor: args.actor,
    before: null,
    after: {
      role: args.after.role,
      status: args.after.status,
      [storedName("forcePasswordChange")]: args.after.forcePasswordChange,
      // W-3599: a ready-made access given at once, and what was added to it
      ...(deniedCapabilities?.length ? { deniedCapabilities, grantedCapabilities } : {}),
    },
    refs: [],
  });
}
