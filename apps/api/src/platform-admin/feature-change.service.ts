import { createHash } from "node:crypto";
import { BadRequestException, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { FeatureOverrideKind, Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeatureOverrideService, FeatureOverrideEffect } from "../billing/feature-override.service";
import { FeaturePreviewService } from "../billing/feature-preview.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { closedByItsEndDate, isLiveOverride } from "../billing/feature-override-rule";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { ADMIN_AUDIT_ENTITY, AdminAuditAction } from "./audit-actions.constant";
import { ApplyFeatureChangesDto, FeatureChangeDto } from "./dto/feature-changes.dto";
import { OverrideChanges, refuse } from "./feature-change.override";

/** What one key's live override looked like, as data (R53): enough to put it back exactly. */
export interface OverrideSnapshot {
  id: string;
  effect: FeatureOverrideEffect;
  kind: FeatureOverrideKind;
  reason: string;
  expiresAt: string | null;
}

/** One change inside a saved set. `type` leaves room for another kind later (a comp add-on). */
export interface FeatureChangeRecord {
  type: "override";
  key: string;
  /** The key's live override before the save, or null (the plan and add-ons decide). */
  before: OverrideSnapshot | null;
  /** The key's live override after the save, or null. */
  after: OverrideSnapshot | null;
  createdIds: string[];
  revokedIds: string[];
  /** The rows this change revoked, as they were: undo re-creates them from this. */
  revoked: OverrideSnapshot[];
}

/** The whole saved set, stored as the audit row's meta (R53: before, after, actor, ids). */
export interface FeatureChangeSetMeta {
  changeSetId: string;
  reason: string;
  actor: string;
  hashBefore: string;
  hashAfter: string;
  /** What undo compares with (SA-1133): the state without any "is this row still live" flag. */
  undoHashAfter?: string;
  changes: FeatureChangeRecord[];
  undoOf?: string;
  /** An earlier override undo did not put back because its end date had passed. */
  skippedExpired?: SkippedExpired[];
}

export interface SkippedExpired {
  key: string;
  id: string;
  expiresAt: string | null;
}

export interface FeatureChangePreviewRow {
  type: "override";
  key: string;
  action: FeatureChangeDto["action"];
  before: OverrideSnapshot | null;
  after: Pick<OverrideSnapshot, "effect" | "kind" | "expiresAt"> | null;
  unchanged: boolean;
}

const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);

const STALE_MESSAGE = "Changed by someone else. Nothing was saved. Reload and review again.";
const EXPIRED_MESSAGE =
  "An exception reached its end date since you opened this page. Nothing was saved. Reload and review again.";

/**
 * WP11 (SA-1106 C2, R27 R28 R32 R48 R53): the review-then-save write path for a business's feature overrides.
 *
 * One saved set is ONE database transaction: the tenant row is locked, `expected` is compared with the inputs hash
 * read inside the transaction (compare-and-set, so two saves at the same hash cannot both pass), every change goes
 * through `FeatureOverrideService.create` / `.revoke` (no second writer of the table's rules), and the audit row
 * is written in the same transaction with `tx.auditLog.create` (AuditService.log swallows errors, a failed audit
 * write must fail the set). Any failure rolls everything back. The cache is invalidated only after the commit.
 *
 * Second caller of `FeatureOverrideService.create`, named in `feature-override-single-caller.spec.ts`: the set is
 * validated whole first (key, overridable, requires counted across the set, future end date, reason, cap).
 */
@Injectable()
export class FeatureChangeService {
  private readonly override: OverrideChanges;

  constructor(
    private readonly prisma: PrismaService,
    private readonly overrides: FeatureOverrideService,
    private readonly authority: EntitlementAuthority,
    // W-1954 A1c: last and optional (the specs that build this by position stay valid; the module always provides both).
    // Without the catalog every grant counts as one the plan lacks; without the preview a DENY is not checked for a charge.
    @Optional() private readonly planCatalog?: PlanCatalogService,
    @Optional() private readonly previewer?: FeaturePreviewService,
  ) {
    this.override = new OverrideChanges(
      prisma,
      overrides,
      authority,
      planCatalog,
      previewer,
      (tenantId, db) => this.readInputs(tenantId, db),
    );
  }

  /**
   * One read of everything the two hashes and undo look at: the plan, the plan version, the add-on rows and EVERY
   * override row of the business (revoked ones too, with when). Read on `db` so a transaction sees its own writes
   * and the locked state.
   */
  private async readInputs(tenantId: string, db: Prisma.TransactionClient | PrismaService) {
    const [tenant, addonRows, rows, modeRows] = await Promise.all([
      db.tenant.findUnique({
        where: { id: tenantId },
        select: { plan: true, planVersionId: true },
      }),
      db.tenantAddon.findMany({
        where: { tenantId },
        select: { addonKey: true, sku: true, quantity: true, active: true, isComp: true },
        orderBy: { addonKey: "asc" },
      }),
      db.tenantFeatureOverride.findMany({
        where: { tenantId },
        select: {
          id: true,
          featureKey: true,
          effect: true,
          kind: true,
          expiresAt: true,
          revokedAt: true,
        },
        orderBy: [{ featureKey: "asc" }, { id: "asc" }],
      }),
      // W-1954 A1: the saved config modes ride the hash, so a mode saved by someone else after a preview refuses
      // this save (compare-and-set), the same as an override change does.
      db.tenantFeatureConfig.findMany({
        where: { tenantId },
        select: { featureKey: true, mode: true, settings: true },
        orderBy: { featureKey: "asc" },
      }),
    ]);
    return {
      plan: tenant?.plan ?? null,
      version: tenant?.planVersionId ?? null,
      addonRows,
      rows,
      modeRows,
    };
  }

  /**
   * The hash `expected` is compared with (preview to save). It moves whenever a plan, a plan version, an add-on row or
   * an override row (id, effect, kind, end date, whether it is still live) or a saved config mode (key, mode,
   * settings) changes.
   */
  async inputsHash(
    tenantId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string> {
    return this.hashOf(await this.readInputs(tenantId, db), Date.now());
  }

  /**
   * The hash of one read. `asLive` names override rows to count as still live and still open: the 409 cause search uses
   * it to rebuild the hash a page read BEFORE a row's end date passed. Empty = the hash `inputsHash` returns.
   */
  private hashOf(
    {
      plan,
      version,
      addonRows,
      rows,
      modeRows,
    }: Awaited<ReturnType<FeatureChangeService["readInputs"]>>,
    now: number,
    asLive: ReadonlySet<string> = new Set(),
  ): string {
    return digest({
      plan,
      version,
      addonRows,
      modeRows,
      overrideRows: rows
        .filter((r) => r.revokedAt == null || asLive.has(r.id))
        .map(({ revokedAt: _revokedAt, ...r }) => ({
          ...r,
          live: asLive.has(r.id) || r.expiresAt == null || r.expiresAt.getTime() > now,
        })),
    });
  }

  /**
   * W-1954 A1c: why a stale `expected` no longer matches. If some override rows whose end date has passed (still open, or
   * closed by the expiry job at its date), counted as still live, rebuild `expected`, then time did it: `EXPIRED`, naming
   * those keys. Otherwise someone saved: `CHANGED`. Reads one snapshot, writes nothing.
   */
  private async staleError(
    tenantId: string,
    expected: string,
    db: Prisma.TransactionClient | PrismaService,
  ) {
    const inputs = await this.readInputs(tenantId, db);
    const now = Date.now();
    const ended = inputs.rows.filter(
      (r) => !isLiveOverride(r, now) && (r.revokedAt == null || closedByItsEndDate(r)),
    );
    // A page read at time T saw exactly the rows whose end date was after T as live, so what flipped since is a SUFFIX of
    // the ended rows in end-date order (a late close by the expiry job keeps its end date, so it is the same suffix).
    // Try each suffix, newest first, with no cap: old ended rows are never part of the answer.
    const byEnd = [...ended].sort((x, y) => x.expiresAt!.getTime() - y.expiresAt!.getTime());
    for (let i = byEnd.length - 1; i >= 0; i--) {
      if (i > 0 && byEnd[i - 1].expiresAt!.getTime() === byEnd[i].expiresAt!.getTime()) continue;
      const flipped = byEnd.slice(i);
      if (this.hashOf(inputs, now, new Set(flipped.map((r) => r.id))) === expected) {
        const expiredKeys = [...new Set(flipped.map((r) => r.featureKey))].sort();
        return refuse(API_ERROR_CODES.FEATURE_INPUTS_CHANGED, EXPIRED_MESSAGE, {
          cause: "EXPIRED",
          expiredKeys,
        });
      }
    }
    return refuse(API_ERROR_CODES.FEATURE_INPUTS_CHANGED, STALE_MESSAGE, { cause: "CHANGED" });
  }

  /**
   * SA-1133: the hash undo compares with. The same inputs (plan, version, add-ons) plus every override row that is not
   * revoked or that was closed by its own end date (`closedByItsEndDate`), with id, key, effect, kind and end date and
   * NO "is it live now" flag. A row reaching its end date, or the expiry job closing it, never moves it; any other write
   * (a save, a manual revoke, an add-on or plan change) does.
   */
  private undoDigest(inputs: Awaited<ReturnType<FeatureChangeService["readInputs"]>>): string {
    return digest({
      plan: inputs.plan,
      version: inputs.version,
      addonRows: inputs.addonRows,
      overrideRows: inputs.rows
        .filter((r) => r.revokedAt == null || closedByItsEndDate(r))
        .map(({ revokedAt: _revokedAt, ...r }) => r),
    });
  }

  async undoHash(
    tenantId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<string> {
    return this.undoDigest(await this.readInputs(tenantId, db));
  }

  /** What the save would do, per key, with the current hash. Writes nothing. */
  async preview(tenantId: string, dto: ApplyFeatureChangesDto) {
    await this.assertTenant(tenantId);
    await this.override.validate(tenantId, dto);
    const rows: FeatureChangePreviewRow[] = [];
    for (const c of dto.changes) rows.push(await this.override.previewRow(tenantId, dto, c));
    const inputsHash = await this.inputsHash(tenantId);
    return {
      inputsHash,
      stale: inputsHash !== dto.expected,
      changes: rows,
      ...(await this.override.confirmFor(tenantId, dto, rows)),
    };
  }

  /**
   * W-1954 A1: the compare-and-set for the saves that do not go through `apply` (a mode PUT, a profile apply).
   * No `expected` = no check, so today's callers are unchanged. Present and stale = 409 FEATURE_INPUTS_CHANGED.
   * The hash is read just before the write (the mode write is its own audited path, so this is not one transaction).
   */
  async assertFresh(tenantId: string, expected?: string): Promise<void> {
    if (expected == null) return;
    if ((await this.inputsHash(tenantId)) !== expected)
      throw await this.staleError(tenantId, expected, this.prisma);
  }

  /** Save the set. All or nothing. Returns the audit id (the change set's id) and the new hash. */
  async apply(tenantId: string, actorId: string, dto: ApplyFeatureChangesDto) {
    await this.assertTenant(tenantId);
    await this.override.validate(tenantId, dto);

    const result = await this.prisma.$transaction(
      async (tx) => {
        await this.lockTenant(tx, tenantId);
        const hashBefore = await this.inputsHash(tenantId, tx);
        if (hashBefore !== dto.expected) {
          throw await this.staleError(tenantId, dto.expected, tx);
        }
        const records: FeatureChangeRecord[] = [];
        for (const c of dto.changes) {
          const record = await this.override.applyOne(tx, tenantId, actorId, dto, c);
          if (record) records.push(record);
        }
        if (records.length === 0) {
          throw new BadRequestException("Nothing to change: every key is already set that way.");
        }
        const hashAfter = await this.inputsHash(tenantId, tx);
        const undoHashAfter = await this.undoHash(tenantId, tx);
        const changeSetId = await this.writeAudit(tx, tenantId, actorId, {
          action: AdminAuditAction.FEATURE_CHANGE_SET_APPLIED,
          meta: {
            reason: dto.reason,
            actor: actorId,
            hashBefore,
            hashAfter,
            undoHashAfter,
            changes: records,
          },
        });
        return { changeSetId, hashAfter, changes: records };
      },
      { timeout: 20_000 },
    );
    this.afterCommit(tenantId);
    return result;
  }

  /** Put one saved set back, if nothing has changed since it was saved. Once. */
  async undo(tenantId: string, actorId: string, auditId: string, reason: string) {
    const set = await this.prisma.auditLog.findFirst({
      where: {
        id: auditId,
        tenantId,
        action: AdminAuditAction.FEATURE_CHANGE_SET_APPLIED,
        entityType: ADMIN_AUDIT_ENTITY,
      },
    });
    if (!set) throw new NotFoundException("No saved change set with that id for this business.");
    const meta = set.meta as unknown as FeatureChangeSetMeta | null;
    if (!meta || !Array.isArray(meta.changes) || typeof meta.undoHashAfter !== "string") {
      throw refuse(
        API_ERROR_CODES.FEATURE_CHANGE_NOT_UNDOABLE,
        "This save was recorded before undo existed, so it can't be undone here.",
      );
    }

    const result = await this.prisma.$transaction(
      async (tx) => {
        await this.lockTenant(tx, tenantId);
        const already = await tx.auditLog.findFirst({
          where: {
            tenantId,
            action: AdminAuditAction.FEATURE_CHANGE_SET_UNDONE,
            entityType: ADMIN_AUDIT_ENTITY,
            meta: { path: ["undoOf"], equals: auditId },
          },
          select: { id: true },
        });
        if (already) {
          throw refuse(
            API_ERROR_CODES.FEATURE_CHANGE_NOT_UNDOABLE,
            "This save was already undone.",
          );
        }
        const inputs = await this.readInputs(tenantId, tx);
        const hashBefore = this.undoDigest(inputs);
        if (hashBefore !== meta.undoHashAfter) {
          throw refuse(
            API_ERROR_CODES.FEATURE_CHANGE_NOT_UNDOABLE,
            "Something changed after this save, so it can't be undone without undoing newer work.",
          );
        }
        const records: FeatureChangeRecord[] = [];
        const skippedExpired: SkippedExpired[] = [];
        for (const c of meta.changes) {
          records.push(
            await this.override.undoOne(tx, tenantId, actorId, c, inputs, skippedExpired),
          );
        }
        const hashAfter = await this.inputsHash(tenantId, tx);
        const changeSetId = await this.writeAudit(tx, tenantId, actorId, {
          action: AdminAuditAction.FEATURE_CHANGE_SET_UNDONE,
          meta: {
            reason,
            actor: actorId,
            hashBefore,
            hashAfter,
            changes: records,
            undoOf: auditId,
            skippedExpired,
          },
        });
        return { changeSetId, hashAfter, undoOf: auditId, changes: records, skippedExpired };
      },
      { timeout: 20_000 },
    );
    this.afterCommit(tenantId);
    return result;
  }

  /** The audit row, same fields as `PlatformAdminService.recordAdminAction`, but inside the transaction. */
  async writeAudit(
    tx: Prisma.TransactionClient,
    tenantId: string,
    actorId: string,
    entry: { action: string; meta: Record<string, unknown> },
  ): Promise<string> {
    const row = await tx.auditLog.create({
      data: auditRowData(tenantId, actorId, entry.action, entry.meta),
      select: { id: true },
    });
    return row.id;
  }

  /** W-1954 A1: one call, `EntitlementAuthority.invalidate`, clears the resolver, override and EntitlementsService caches. */
  private afterCommit(tenantId: string): void {
    this.authority.invalidate(tenantId);
  }

  private async assertTenant(tenantId: string): Promise<void> {
    const t = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true },
    });
    if (!t) throw new NotFoundException("Business not found.");
  }

  /** Serializes saves for one business: the second waits here, then fails the hash check. */
  private async lockTenant(tx: Prisma.TransactionClient, tenantId: string): Promise<void> {
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;
    if (rows.length === 0) throw new NotFoundException("Business not found.");
  }
}

/**
 * The fields of an admin audit row. `PlatformAdminService.recordAdminAction` writes the same shape through
 * `AuditService.log`; `feature-change.audit-shape.spec.ts` pins the two together so they cannot drift.
 */
export function auditRowData(
  tenantId: string,
  actorId: string | null,
  action: string,
  meta: Record<string, unknown>,
) {
  return {
    tenantId,
    userId: actorId,
    action,
    entityType: ADMIN_AUDIT_ENTITY,
    entityId: tenantId,
    meta: { platformAdmin: true, ...meta } as Prisma.InputJsonValue,
  };
}
