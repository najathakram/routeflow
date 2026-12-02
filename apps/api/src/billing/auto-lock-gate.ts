import type { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * SA-775 (row 381): the rollout pause on AUTOMATIC tenant locks.
 *
 * One switch (`platform.autoLocksPaused`, `AutoLockSwitchService`), one gate (`autoLockAllowed`), one skip
 * record (`recordAutoLockSkip`). Every code path that moves a tenant to READ_ONLY / SUSPENDED / CANCELLED on
 * its own (a cron, a webhook, a tenant's own trial cancel) asks the gate BEFORE it writes; a super admin's
 * manual lock never does. `auto-lock-writers.pin.spec.ts` fails the build for a writer that is not classed.
 */

/** Why a lock was about to be written; also the suffix of the durable skip claim (`AUTO_LOCK_PAUSED:<kind>`). */
export const AUTO_LOCK_KINDS = [
  "trial_expired",
  "subscription_cancelled",
  "overdue_suspended", // legacy: no writer emits it since SA-934 §3, kept so old skip records still read
  "stripe_cancelled",
  "payment_overdue",
  "trial_cancelled",
] as const;
export type AutoLockKind = (typeof AUTO_LOCK_KINDS)[number];

/** `PlatformConfig.key` of the switch. Missing = PAUSED. */
export const AUTO_LOCKS_PAUSED_KEY = "platform.autoLocksPaused";
/**
 * AUTOPAY-1 PR-D (SA amendment 6): `PlatformConfig.key` of the kinds the pause no longer holds, each with the instant
 * its release takes effect - a JSON object `{"payment_overdue":"<ISO>"}`. Missing = none.
 */
export const AUTO_LOCK_RELEASED_KINDS_KEY = "platform.autoLockReleasedKinds";
/** `BillingNotificationLog.milestone` prefix of a skip claim. */
export const AUTO_LOCK_SKIP_MILESTONE_PREFIX = "AUTO_LOCK_PAUSED:";
/** `AuditLog.action` written once per newly claimed skip. */
export const AUTO_LOCK_SKIP_AUDIT_ACTION = "tenant.auto-lock-skipped";
export const AUTO_LOCK_SKIP_REASON = "paused by rollout switch";

/** The only tenant classes that keep locking while the switch is paused (QA can still exercise the locks). */
const UNPROTECTED_CLASSES: ReadonlySet<string> = new Set(["TEST", "DEMO", "INTERNAL"]);

/**
 * Does the rollout pause hold this tenant's automatic locks? True for PRODUCTION, a missing class and any unknown
 * value (fail closed); false only for an explicit TEST / DEMO / INTERNAL. The ONE definition: `autoLockAllowed`
 * and the dunning "final notice is stale after an unpause" rule (row 412) both ask it.
 */
export function autoLockClassProtected(cls: string | null | undefined): boolean {
  return !(cls != null && UNPROTECTED_CLASSES.has(cls));
}

/** What a writer needs from the switch (the service implements it; a spec can pass a stub). */
export interface AutoLockSwitch {
  isPaused(): Promise<boolean>;
  /**
   * Row 412: the instant of the switch's LAST flip to unpaused, or null while it is paused. A dunning final notice
   * sent before this instant was sent while the pause could still hold the lock, so it no longer counts. Absent on
   * a bare stub = no boundary known = no notice is stale (the pre-412 behaviour).
   */
  unpausedSince?(): Promise<Date | null>;
  /**
   * AUTOPAY-1 PR-D (amendment 6): each released kind with its release instant, for every class. A kind whose instant
   * is after `now` is not released yet. Absent on a bare stub, or a read that throws, = nothing released.
   */
  releases?(): Promise<ReadonlyMap<string, Date>>;
}

/** The kind of a skip claim row, or null when `milestone` is not one of ours. */
export function autoLockKindOfMilestone(milestone: string): AutoLockKind | null {
  if (!milestone.startsWith(AUTO_LOCK_SKIP_MILESTONE_PREFIX)) return null;
  const kind = milestone.slice(AUTO_LOCK_SKIP_MILESTONE_PREFIX.length);
  return (AUTO_LOCK_KINDS as readonly string[]).includes(kind) ? (kind as AutoLockKind) : null;
}

/**
 * May this AUTOMATIC lock be written? `false` while the switch is paused unless the class is explicitly TEST, DEMO or INTERNAL
 * (so PRODUCTION, a missing class and any unknown value are held; QA keeps locking). `switch` is undefined only
 * for a service built bare in a unit spec; `billing.module-wiring.spec.ts` pins that production injects it.
 * The switch read is cached (<= 30 s) and fails CLOSED (paused) on a read error. AUTOPAY-1 PR-D: a `kind` released
 * at or before `now` locks while paused too. That release read is UNCACHED and runs on the service's own
 * `this.prisma` connection, not the caller's transaction (one extra primary-key read, paused + protected only).
 */
export async function autoLockAllowed(
  autoLocks: AutoLockSwitch | null | undefined,
  tenant: { id: string; class: string | null | undefined },
  kind: AutoLockKind,
  now: Date = new Date(),
): Promise<boolean> {
  if (!autoLocks) return true;
  // Fail closed (SA-775 S2): while paused ONLY an explicitly non-production class may lock. PRODUCTION, a missing or
  // null class and any unknown value are PROTECTED, so a row the code cannot classify is never the one that locks.
  if (!(await autoLocks.isPaused())) return true;
  if (!autoLockClassProtected(tenant.class)) return true;
  return (await autoLockReleasedAt(autoLocks, kind, now)) !== null;
}

/**
 * AUTOPAY-1 PR-D (amendment 6): since when may this automatic lock be written? For a PROTECTED tenant the EARLIER of
 * U (the switch's last unpause, while unpaused) and R (the kind's release instant, when R <= now); neither = null,
 * the lock is held. Invariant (pinned): for a protected tenant `autoLockAllowed === (lockAllowedSince !== null)`.
 * An unprotected tenant or no switch has no boundary: null, and callers judge it by `autoLockClassProtected` first.
 * A dunning final notice sent before this boundary was sent while the lock was held, so it no longer counts.
 */
export async function lockAllowedSince(
  autoLocks: AutoLockSwitch | null | undefined,
  tenant: { class: string | null | undefined },
  kind: AutoLockKind,
  now: Date,
): Promise<Date | null> {
  if (!autoLocks || !autoLockClassProtected(tenant.class)) return null;
  const u = autoLocks.unpausedSince ? await autoLocks.unpausedSince() : null;
  const r = await autoLockReleasedAt(autoLocks, kind, now);
  if (u && r) return u.getTime() <= r.getTime() ? u : r;
  return u ?? r;
}

/** AUTOPAY-1 PR-D: the instant `kind` was released, when at or before `now`. A missing reader or a read error releases nothing. */
async function autoLockReleasedAt(
  autoLocks: AutoLockSwitch,
  kind: AutoLockKind,
  now: Date,
): Promise<Date | null> {
  try {
    const at = (await autoLocks.releases?.())?.get(kind);
    return at && at.getTime() <= now.getTime() ? at : null;
  } catch {
    return null;
  }
}

export interface AutoLockSkip {
  tenantId: string;
  kind: AutoLockKind;
  /** The case: trialEndsAt ISO / periodEnd ISO / Stripe sub id / dunning invoice id. */
  key: string;
  /** What the skipped lock would have written, for the audit trail. */
  wouldHaveSet: Record<string, unknown>;
  /** The user whose own click was held (only the tenant-admin trial cancel). */
  actorId?: string | null;
}

type SkipClient = PrismaService | Prisma.TransactionClient;
type SkipLogger = { warn: (message: string) => void };

/**
 * Nothing is silent: record ONE durable claim per `(tenantId, kind, key)` - a `BillingNotificationLog` row with
 * milestone `AUTO_LOCK_PAUSED:<kind>` - and, only when the claim is NEW, one `tenant.auto-lock-skipped` audit
 * row. `createMany({ skipDuplicates })` is `ON CONFLICT DO NOTHING`, so the hourly cron meeting the same case
 * again claims nothing and writes nothing (and, unlike a caught unique violation, cannot abort an open
 * transaction). Returns true when THIS call recorded the skip. Never throws: the lock is already skipped, and
 * a failing record must not stop the rest of a sweep (it is retried by the next pass).
 */
export async function recordAutoLockSkip(
  client: SkipClient,
  skip: AutoLockSkip,
  logger?: SkipLogger,
): Promise<boolean> {
  const write = async (tx: Prisma.TransactionClient): Promise<boolean> => {
    const claim = await tx.billingNotificationLog.createMany({
      data: [
        {
          tenantId: skip.tenantId,
          milestone: `${AUTO_LOCK_SKIP_MILESTONE_PREFIX}${skip.kind}`,
          key: skip.key,
        },
      ],
      skipDuplicates: true,
    });
    if (claim.count !== 1) return false;
    await tx.auditLog.create({
      data: {
        tenantId: skip.tenantId,
        userId: skip.actorId ?? null,
        action: AUTO_LOCK_SKIP_AUDIT_ACTION,
        entityType: "Tenant",
        entityId: skip.tenantId,
        meta: {
          kind: skip.kind,
          wouldHaveSet: skip.wouldHaveSet,
          reason: AUTO_LOCK_SKIP_REASON,
          key: skip.key,
        } as Prisma.InputJsonObject,
      },
    });
    return true;
  };
  try {
    return "$transaction" in client
      ? await (client as PrismaService).$transaction((tx) => write(tx))
      : await write(client as Prisma.TransactionClient);
  } catch (err) {
    logger?.warn(
      `billing.autoLock.skip_record_failed tenant=${skip.tenantId} kind=${skip.kind}: ${(err as Error)?.message}`,
    );
    return false;
  }
}
